import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { MEDIA_LIMITS } from "./workspace-media.mjs";
import { callTransferAdmin, TRANSFER_PATH } from "./workspace-transfer.mjs";

const HELP = `Usage:
  cli2mcp-gateway client pair <gateway-url>
  cli2mcp-gateway client list
  cli2mcp-gateway client workspace ls <workspace> [gateway-uploads]
  cli2mcp-gateway client workspace ls <workspace> --upload-id <upload-id>
  cli2mcp-gateway client workspace push <workspace> <local-file>`;
const SERVER_HELP = `Usage:
  cli2mcp-gateway server serve [--config-file FILE] [--http|--stdio]
  cli2mcp-gateway server pair --workspace <workspace>
  cli2mcp-gateway server upload-ticket --workspace <workspace> --type <png|wav|mp4>
  cli2mcp-gateway server revoke <client-id>
  cli2mcp-gateway server box up|list|logs|start|stop|restart
  cli2mcp-gateway server config check|list
  cli2mcp-gateway server daemon start|stop|restart|status|autostart

For CLI services in dual or triple tool mode, the MCP _run tool accepts a
Gateway-only responseMode argument; use structured for JSON, text for plain
output, mcp for a known native envelope, or auto for the service default.
It is not a CLI flag and is never forwarded to the wrapped command.
See the _run tool description and input schema for details. The wrapped CLI's own --help
describes only its commandPath/args. Do not automatically retry uncertain writes.`;
const messages = {
  invalid_code: "invalid or expired pairing code; ask the gateway operator for a fresh code",
  pairing_required: "pairing expired or revoked; run client pair again",
  workspace_not_authorized: "this client is not paired to that workspace",
  invalid_upload_id: "enter a valid upload ID",
  media_not_allowed: "file type is not allowed for this workspace",
  invalid_wav: "export as an uncompressed PCM WAV (mono/stereo, up to 120 seconds)",
  invalid_mp4: "export as a Fast Start MP4 (H.264 or HEVC, optional AAC, up to 30 seconds)",
  media_unavailable: "gateway MP4 validation is unavailable; contact the operator",
  upload_integrity: "upload bytes or checksum did not match; no file was accepted",
  upload_already_exists: "an upload with this ID already exists; check client workspace ls",
  storage_integrity: "gateway could not verify the stored bytes; no file was accepted",
  invalid_png: "file is not a valid PNG",
  unsupported_png: "export as a non-interlaced, single-frame PNG",
  png_dimensions: "PNG exceeds the decoded image limits",
  file_too_large: "file exceeds the server upload limit",
  upload_busy: "gateway is busy; retry after checking client workspace ls",
  inbox_quota: "gateway upload inbox is full",
  workspace_quota: "workspace does not have room for this upload",
  workspace_quota_unavailable: "gateway could not check workspace capacity; contact the operator",
};
const json = value => console.log(JSON.stringify(value, null, 2));

function endpoint(raw) {
  let url;
  try { url = new URL(raw); }
  catch { throw new Error("enter a gateway HTTPS address"); }
  if (!(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && url.pathname !== "/mcp")) {
    throw new Error("use the gateway HTTPS origin (HTTP is only supported for a loopback test)");
  }
  return url.origin;
}

async function statePath() {
  const root = process.env.CLI2MCP_CLIENT_HOME || join(homedir(), ".cli2mcp-client");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || (process.platform !== "win32" &&
      ((info.mode & 0o077) || info.uid !== process.getuid()))) {
    throw new Error("client state directory must be private (0700)");
  }
  return join(root, "pairing.json");
}

async function readState() {
  const path = await statePath();
  let state;
  try {
    const info = await lstat(path);
    if (!info.isFile() || (process.platform !== "win32" &&
        ((info.mode & 0o077) || info.uid !== process.getuid()))) {
      throw new Error("client pairing file must be private (0600)");
    }
    state = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") throw new Error("not paired; run client pair <gateway-url>");
    throw err;
  }
  if (!Number.isFinite(state.expiresAt) || state.expiresAt <= Date.now() || !/^[A-Za-z0-9_-]{43}$/.test(state.token ?? "")) {
    throw new Error("pairing invalid or expired; run client pair again");
  }
  state.url = endpoint(state.url);
  return state;
}

async function persist(state) {
  const path = await statePath();
  const tmp = path + "." + randomUUID();
  await writeFile(tmp, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600 });
  try { await rename(tmp, path); }
  finally { await unlink(tmp).catch(() => {}); }
}

async function call(url, route, { token, method = "GET", contentType, body, manifest } = {}) {
  const headers = { Accept: "application/json", ...manifest };
  if (token) headers.Authorization = "Bearer " + token;
  if (contentType) headers["Content-Type"] = contentType;
  const res = await fetch(url + TRANSFER_PATH + route, {
    method, headers, body, redirect: "error", signal: AbortSignal.timeout(45_000),
  }).catch(err => {
    const reason = err.cause?.code || err.name;
    throw new Error("cannot reach workspace transfer (" + reason + ")" +
      (route.endsWith("/files") && method === "POST" ? "; check workspace ls before retrying" : ""));
  });
  if (res.status === 404 || res.status === 405 || !res.headers.get("content-type")?.includes("application/json")) {
    await res.body?.cancel();
    throw new Error("this gateway does not support workspace transfer, or it is disabled");
  }
  const value = await res.json();
  if (!res.ok) throw new Error(messages[value.error] || value.error || "gateway returned HTTP " + res.status);
  return value;
}

async function readUpload(path, limit) {
  if (!(await lstat(path)).isFile()) throw new Error("choose a regular local file");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit || stat.size === 0) throw new Error("upload must be a regular file from 1 byte to " + limit + " bytes");
    const data = Buffer.alloc(stat.size);
    let position = 0;
    while (position < data.length) {
      const chunk = await file.read(data, position, data.length - position, position);
      if (!chunk.bytesRead) throw new Error("local file changed during upload preparation");
      position += chunk.bytesRead;
    }
    const after = await file.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error("local file changed during upload preparation");
    return data;
  } finally { await file.close(); }
}

export async function runTransferCli(command, args) {
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(command === "server" ? SERVER_HELP : HELP);
    return;
  }
  const [action, a, b, c] = args;
  if (command === "server") {
    const socket = process.env.CLI2MCP_TRANSFER_SOCKET;
    if (action === "pair" && a === "--workspace" && b && args.length === 3) {
      json(await callTransferAdmin(socket, "/pair", { workspace: b }));
      return;
    }
    if (action === "upload-ticket" && args.length === 5) {
      const pairs = [[a, b], [c, args[4]]];
      const opts = new Map(pairs);
      if (opts.size === 2 && opts.get("--workspace") && opts.get("--type")) {
        json(await callTransferAdmin(socket, "/upload-ticket", {
          workspace: opts.get("--workspace"), type: opts.get("--type"),
        }));
        return;
      }
    }
    if (action === "revoke" && a && args.length === 2) {
      json(await callTransferAdmin(socket, "/revoke", { clientId: a }));
      return;
    }
    throw new Error(SERVER_HELP);
  }
  if (action === "pair" && a && args.length === 2) {
    const url = endpoint(a);
    await statePath();
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
    let code;
    try { code = (await rl.question("Pairing code: ")).trim(); }
    finally { rl.close(); }
    if (!/^\d{8}$/.test(code)) throw new Error("enter the eight-digit pairing code");
    const value = await call(url, "/pair", { method: "POST", contentType: "application/json", body: JSON.stringify({ code }) });
    const { workspace, clientId, token, expiresAt } = value;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspace ?? "") || !/^[0-9a-f-]{36}$/.test(clientId ?? "") ||
        !/^[A-Za-z0-9_-]{43}$/.test(token ?? "") || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error("unrecognized gateway pairing response");
    }
    await persist({ url, workspace, clientId, token, expiresAt });
    json({ workspace, clientId, expiresAt });
    return;
  }
  if (action === "list" && args.length === 1) {
    const { url, token } = await readState();
    json(await call(url, "/workspaces", { token }));
    return;
  }
  if (action === "workspace" && b && ["ls", "push"].includes(a) && args.length <= 5) {
    const { url, token, workspace } = await readState();
    if (workspace !== b) throw new Error("this client is not paired to that workspace");
    const route = "/workspaces/" + encodeURIComponent(b) + "/files";
    if (a === "ls" && args.length <= 4 && (!c || c === "gateway-uploads")) {
      json(await call(url, route, { token }));
      return;
    }
    if (a === "ls" && args.length === 5 && c === "--upload-id") {
      const uploadId = args[4];
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uploadId)) throw new Error(messages.invalid_upload_id);
      json(await call(url, route + "?uploadId=" + encodeURIComponent(uploadId), { token }));
      return;
    }
    if (a === "push" && args.length === 4 && c) {
      const kind = extname(c).toLowerCase().slice(1);
      if (!Object.hasOwn(MEDIA_LIMITS, kind)) throw new Error(messages.media_not_allowed);
      const { limits } = await call(url, "/workspaces", { token });
      if (!limits || !Object.hasOwn(limits, kind) || !Number.isSafeInteger(limits[kind]) || limits[kind] < 1) {
        throw new Error(messages.media_not_allowed);
      }
      const body = await readUpload(c, Math.min(MEDIA_LIMITS[kind], limits[kind]));
      const id = randomUUID();
      const digest = createHash("sha256").update(body).digest("hex");
      let result;
      try {
        result = await call(url, route + "?ext=." + kind, {
          token, method: "POST", contentType: "application/octet-stream", body,
          manifest: { "X-Upload-Id": id, "X-Upload-Bytes": String(body.length), "X-Upload-Sha256": digest },
        });
      } catch (err) {
        throw new Error(err.message + " (upload ID: " + id + ")");
      }
      if (result.fileId !== id || result.mediaType !== kind || result.sourceBytes !== body.length || result.sourceSha256 !== digest ||
          !/^[0-9a-f]{64}$/.test(result.sha256 ?? "")) {
        throw new Error("gateway did not confirm the expected upload; check client workspace ls " + b + " --upload-id " + id);
      }
      json(result);
      return;
    }
  }
  throw new Error(HELP);
}
