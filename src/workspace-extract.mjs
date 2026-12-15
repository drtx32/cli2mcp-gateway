import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const EXTRACT_MARKER = ".cli2mcp-extract-marker";
const STAGE_PREFIX = ".cli2mcp-extract-stage-";
const active = new Set();
// Absolute paths of staging directories that belong to an extraction running
// right now. Quota accounting may exempt ONLY these exact directories; every
// other `.cli2mcp-extract-stage-*` entry is ordinary workspace content and
// must be counted (or evicted) like anything else. Without this distinction a
// downstream CLI could hide arbitrary data behind a stage-shaped name.
const activeStagePaths = new Set();
const helper = fileURLToPath(new URL("./workspace-extract.py", import.meta.url));

export function isExtractInternal(name) {
  const lower = name.toLowerCase();
  return lower === EXTRACT_MARKER || lower.startsWith(STAGE_PREFIX);
}

export function isExtractMarker(name) {
  return name.toLowerCase() === EXTRACT_MARKER;
}

export function isExtractStageName(name) {
  return name.toLowerCase().startsWith(STAGE_PREFIX);
}

/** True only for the exact staging directory of an in-flight extraction. */
export function isActiveExtractStage(absPath) {
  return activeStagePaths.has(absPath);
}

// Registering the exact absolute staging path is what makes a live extraction
// exempt from quota accounting. extractArchive owns this lifecycle; tests use
// the same functions so they exercise the production path, not a mock.
export function activateExtractStage(absPath) {
  activeStagePaths.add(absPath);
}

export function deactivateExtractStage(absPath) {
  activeStagePaths.delete(absPath);
}

export async function extractArchive(runtime, args, getBudget) {
  if (!runtime.allowExtract) throw new Error("workspace: extract is disabled");
  if (process.platform !== "linux") throw new Error("workspace: extract requires Linux");
  if (typeof args.path !== "string" || typeof args.destination !== "string") {
    throw new Error("workspace: extract requires relative path and destination");
  }
  if (active.has(runtime.root)) throw new Error("workspace: another extraction is in progress");
  const stage = STAGE_PREFIX + randomUUID().replaceAll("-", "");
  const stagePath = join(runtime.root, stage);
  active.add(runtime.root);
  activateExtractStage(stagePath);
  try {
    const usage = await getBudget();
    const maxFiles = runtime.maxFiles - usage.files;
    const maxBytes = runtime.maxTotalBytes - usage.totalBytes;
    if (maxFiles <= 0 || maxBytes <= 0) throw new Error("workspace: no extraction quota remains");
    const config = {
      root: runtime.root, hidden: runtime.allowHidden,
      path: args.path, destination: args.destination, stage,
      maxFiles, maxBytes, maxFile: runtime.maxFileBytes,
      maxEntries: Math.min(runtime.maxFiles, 10_000),
    };
    return await new Promise((resolve, reject) => {
      const child = execFile("python3", ["-I", helper], {
        encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 16_384,
        env: { PATH: process.env.PATH || "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
      }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr.trim() || "workspace: extraction helper unavailable, interrupted, or timed out"));
          return;
        }
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error("workspace: invalid extraction helper response")); }
      });
      child.stdin.on("error", () => {}); // exec callback handles failed spawn.
      child.stdin.end(JSON.stringify(config));
    });
  } finally {
    try { await rm(stagePath, { recursive: true, force: true }); }
    finally {
      deactivateExtractStage(stagePath);
      active.delete(runtime.root);
    }
  }
}

// Linux directory handles allow cleanup to use the same pinned ancestors for
// marker checks and deletion; symlinks cannot redirect a cleanup walk.
const dirnameFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fdPath = (fd, name = "") => join("/proc/self/fd", String(fd.fd), name);

/** Prune only expired, empty extraction directories, never arbitrary parents. */
export async function pruneExtractedDirectories(root, paths, cutoff) {
  if (!paths.length || process.platform !== "linux") return;
  for (const path of paths.reverse()) {
    const parts = relative(root, path).split(sep);
    if (parts.some(part => !part || part === "..")) continue;
    let parent, directory;
    try {
      parent = await open(root, dirnameFlags);
      for (const component of parts.slice(0, -1)) {
        const next = await open(fdPath(parent, component), dirnameFlags);
        await parent.close();
        parent = next;
      }
      const target = fdPath(parent, basename(path));
      directory = await open(target, dirnameFlags);
      const dir = await directory.stat({ bigint: true });
      const marker = fdPath(directory, EXTRACT_MARKER);
      const descriptor = await open(marker, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      let valid;
      try {
        const st = await descriptor.stat();
        valid = st.isFile() && st.size < 128 && st.mtimeMs < cutoff &&
          await descriptor.readFile("utf8") === `${dir.dev}:${dir.ino}`;
      } finally { await descriptor.close(); }
      if (!valid) continue;
      const listing = await readdir(fdPath(directory));
      if (listing.length !== 1 || listing[0] !== EXTRACT_MARKER) continue;
      const current = await lstat(target, { bigint: true });
      if (current.dev !== dir.dev || current.ino !== dir.ino) continue;
      await unlink(marker);
      await rmdir(target);
    } catch (err) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ELOOP", "ENOTDIR"].includes(err?.code)) {
        // A permission failure must not be reported as successful cleanup.
        throw err;
      }
    } finally {
      await directory?.close();
      await parent?.close();
    }
  }
}
