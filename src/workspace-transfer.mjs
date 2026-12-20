// Separate control and data planes. No workspace credential is accepted by MCP.
import express from "express";
import { createServer, request } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, lstat, readdir, unlink, open, link, realpath } from "node:fs/promises";
import { isAbsolute, dirname, join, relative, sep } from "node:path";
import { quotaStats } from "./workspace.mjs";
import { createWorkspacePairing } from "./workspace-pairing.mjs";

export const TRANSFER_PATH = "/_cli2mcp/transfer/v1";
const INBOX = "gateway-uploads";
const MAX_FILE = 8 * 1024 * 1024;
const TTL = 24 * 60 * 60 * 1000;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const UPLOAD = new RegExp("^" + UUID + "--" + UUID + "(?:\\.[a-z0-9]{1,12})?$");
const TEMP = new RegExp("^\\." + UUID + "\\.tmp$");
const sameOrWithin = (root, child) => {
  const r = relative(root, child);
  return r === "" || (r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r));
};
const privateOwner = (info) => info.uid === process.getuid?.() && (info.mode & 0o077) === 0;

async function inboxFor(runtime) {
  const directory = join(runtime.root, INBOX);
  try { await mkdir(directory, { mode: 0o700 }); }
  catch (e) { if (e.code !== "EEXIST") throw e; }
  const info = await lstat(directory);
  if (!info.isDirectory() || !privateOwner(info) || await realpath(directory) !== directory) {
    throw new Error("transfer inbox must be a private directory inside the workspace");
  }
  return { ...runtime, directory, dev: info.dev, ino: info.ino, busy: false,
    uploadTTL: runtime.ttlSeconds > 0 ? Math.min(TTL, runtime.ttlSeconds * 1000) : TTL };
}

async function inventory(inbox, { prune = true } = {}) {
  const current = await lstat(inbox.directory);
  if (!current.isDirectory() || !privateOwner(current) || current.dev !== inbox.dev ||
      current.ino !== inbox.ino || await realpath(inbox.directory) !== inbox.directory) {
    throw new Error("transfer inbox has changed");
  }
  const rows = [];
  for (const name of await readdir(inbox.directory)) {
    if (!UPLOAD.test(name) && !TEMP.test(name)) continue;
    const path = join(inbox.directory, name);
    const info = await lstat(path);
    if (!info.isFile() || !privateOwner(info)) continue;
    const expiresAt = info.mtimeMs + inbox.uploadTTL;
    if (expiresAt <= Date.now()) {
      if (prune) await unlink(path);
      continue;
    }
    if (UPLOAD.test(name)) rows.push({ name, bytes: info.size, expiresAt });
  }
  return rows;
}

function error(res, status, code) { res.status(status).json({ error: code }); }
function token(req) { return /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1]; }

export async function configureWorkspaceTransfer(app, runtimes, { workspaceNames, socketPath }) {
  if (!workspaceNames?.trim()) return null;
  if (!isAbsolute(socketPath ?? "")) throw new Error("transfer requires an absolute CLI2MCP_TRANSFER_SOCKET path");
  const socketDir = await lstat(dirname(socketPath));
  if (!socketDir.isDirectory() || !privateOwner(socketDir)) throw new Error("transfer socket parent must be private (0700)");
  const selected = new Map();
  for (const name of new Set(workspaceNames.split(",").map(x => x.trim()).filter(Boolean))) {
    const runtime = Object.hasOwn(runtimes, name) && runtimes[name];
    if (!runtime || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error("invalid transfer workspace: " + name);
    for (const [otherName, other] of Object.entries(runtimes)) {
      if (other && otherName !== name && (sameOrWithin(other.root, runtime.root) || sameOrWithin(runtime.root, other.root))) {
        throw new Error("transfer requires non-overlapping workspace roots");
      }
    }
    selected.set(name, await inboxFor(runtime));
  }
  if (!selected.size) throw new Error("no transfer workspace selected");
  const pairing = createWorkspacePairing();

  const admin = express.Router();
  admin.use(express.json({ limit: "1kb" }));
  admin.post("/pair", (req, res) => {
    if (!selected.has(req.body?.workspace)) return error(res, 404, "workspace_not_enabled");
    try { res.json(pairing.issue(req.body.workspace)); }
    catch { error(res, 429, "pairing_limit"); }
  });
  admin.post("/revoke", (req, res) => {
    if (typeof req.body?.clientId !== "string" || !pairing.revoke(req.body.clientId)) return error(res, 404, "client_not_found");
    res.json({ revoked: true });
  });
  const adminApp = express();
  adminApp.use(admin);
  const adminServer = createServer({ requestTimeout: 10_000 }, adminApp);
  await new Promise((resolve, reject) => {
    adminServer.once("error", reject);
    adminServer.listen(socketPath, resolve);
  });

  const router = express.Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.post("/pair", express.json({ limit: "1kb" }), (req, res) => {
    const result = pairing.exchange(req.body?.code);
    if (result.error) return error(res, result.error === "invalid_code" ? 401 : 429, result.error);
    res.json(result);
  });
  router.use((req, res, next) => {
    req.transferClient = pairing.authorize(token(req));
    if (!req.transferClient) return error(res, 401, "pairing_required");
    next();
  });
  router.get("/workspaces", (req, res) => res.json({ workspaces: [req.transferClient.workspace] }));
  function scoped(req, res, next) {
    if (req.params.workspace !== req.transferClient.workspace) return error(res, 403, "workspace_not_authorized");
    req.inbox = selected.get(req.params.workspace);
    next();
  }
  router.get("/workspaces/:workspace/files", scoped, async (req, res) => {
    const rows = await inventory(req.inbox, { prune: false });
    res.json({ files: rows.filter(row => row.name.startsWith(req.transferClient.clientId + "--"))
      .slice(0, req.inbox.maxListEntries).map(({ name, ...info }) => ({ path: INBOX + "/" + name, ...info })) });
  });
  let buffering = 0;
  router.post("/workspaces/:workspace/files", scoped, (req, res, next) => {
    if (!req.is("application/octet-stream") || req.headers["content-encoding"]) return error(res, 415, "expected_octet_stream");
    if (buffering >= 4) return error(res, 429, "upload_busy");
    buffering++;
    let counted = true;
    const release = () => { if (counted) { counted = false; buffering--; } };
    res.once("close", release);
    res.once("finish", release);
    next();
  }, express.raw({ limit: MAX_FILE, inflate: false, type: "application/octet-stream" }), async (req, res) => {
    const inbox = req.inbox;
    if (!Buffer.isBuffer(req.body) || !req.body.length) return error(res, 400, "empty_upload");
    if (req.body.length > inbox.maxFileBytes) return error(res, 413, "file_too_large");
    if (inbox.busy) return error(res, 429, "upload_busy");
    inbox.busy = true;
    const id = randomUUID();
    const suffix = /^\.[a-z0-9]{1,12}$/.test(req.query.ext ?? "") ? req.query.ext : "";
    const name = req.transferClient.clientId + "--" + id + suffix;
    const tmp = join(inbox.directory, "." + id + ".tmp");
    let staged = false;
    try {
      const files = await inventory(inbox);
      if (files.length >= Math.min(512, inbox.maxFiles) ||
          files.reduce((total, row) => total + row.bytes, 0) + req.body.length > Math.min(128 * 1024 * 1024, inbox.maxTotalBytes)) {
        return error(res, 413, "inbox_quota");
      }
      const usage = await quotaStats(inbox);
      if (usage.permissionErrors.length) return error(res, 503, "workspace_quota_unavailable");
      if (usage.files >= inbox.maxFiles || usage.totalBytes + req.body.length > inbox.maxTotalBytes) {
        return error(res, 413, "workspace_quota");
      }
      if (!pairing.authorize(token(req), req.params.workspace)) return error(res, 401, "pairing_required");
      const fd = await open(tmp, "wx", 0o600);
      staged = true;
      try { await fd.writeFile(req.body); }
      finally { await fd.close(); }
      if (!pairing.authorize(token(req), req.params.workspace)) return error(res, 401, "pairing_required");
      await link(tmp, join(inbox.directory, name)); // atomic publication; never overwrite
      res.status(201).json({
        workspace: req.params.workspace, fileId: id, path: INBOX + "/" + name,
        bytes: req.body.length, sha256: createHash("sha256").update(req.body).digest("hex"),
        expiresAt: (await lstat(join(inbox.directory, name))).mtimeMs + inbox.uploadTTL,
      });
    } finally {
      if (staged) await unlink(tmp).catch(() => {});
      inbox.busy = false;
    }
  });
  router.use((err, _req, res, _next) => {
    if (err.type === "entity.too.large") return error(res, 413, "file_too_large");
    if (err.status >= 400 && err.status < 500) return error(res, err.status, "invalid_request");
    console.error("[workspace-transfer]", err.code || err.message);
    error(res, 500, "transfer_failed");
  });
  app.use(TRANSFER_PATH, router);

  const sweep = async () => {
    for (const inbox of selected.values()) {
      if (inbox.busy) continue;
      inbox.busy = true;
      try { await inventory(inbox); }
      catch (err) { console.error("[workspace-transfer cleanup]", err.code || err.message); }
      finally { inbox.busy = false; }
    }
  };
  const timer = setInterval(sweep, 60_000).unref();
  return async () => {
    clearInterval(timer);
    await new Promise(resolve => adminServer.close(resolve));
  };
}

export function callTransferAdmin(socketPath, route, payload) {
  if (!isAbsolute(socketPath ?? "")) throw new Error("set CLI2MCP_TRANSFER_SOCKET to the local admin socket path");
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = request({ socketPath, path: route, method: "POST", headers: {
      "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
    } }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        data += chunk;
        if (data.length > 4096) req.destroy(new Error("invalid response from transfer admin"));
      });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const value = JSON.parse(data);
          if (res.statusCode !== 200) reject(new Error(value.error || "transfer admin request failed"));
          else resolve(value);
        } catch { reject(new Error("invalid response from transfer admin")); }
      });
    });
    req.setTimeout(5_000, () => req.destroy(new Error("transfer admin timed out")));
    req.on("error", reject);
    req.end(body);
  });
}
