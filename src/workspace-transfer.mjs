// Separate control and data planes. No workspace credential is accepted by MCP.
import express from "express";
import { createServer, request } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, lstat, readdir, unlink, open, link, realpath, readFile } from "node:fs/promises";
import { isAbsolute, dirname, join, relative, sep } from "node:path";
import { MEDIA_LIMITS, normalizeMedia } from "./workspace-media.mjs";
import { enforceQuotas, quotaStats } from "./workspace.mjs";
import { parseUploadName, UPLOAD_NAME_HEADER } from "./workspace-upload-name.mjs";
import { createWorkspacePairing } from "./workspace-pairing.mjs";

export const TRANSFER_PATH = "/_cli2mcp/transfer/v1";
const INBOX = "gateway-uploads";
const MAX_FILE = Math.max(...Object.values(MEDIA_LIMITS));
const sha256 = data => createHash("sha256").update(data).digest("hex");
const TICKET_TTL = 5 * 60 * 1000;
const TICKET_LIMIT = 256;
const TTL = 24 * 60 * 60 * 1000;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const UPLOAD = new RegExp("^" + UUID + "--(" + UUID + ")\\.(png|wav|mp4)$");
const UPLOAD_ID = new RegExp("^" + UUID + "$");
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

async function inventory(inbox, { pruneExpired = false, includePending = false } = {}) {
  const current = await lstat(inbox.directory);
  if (!current.isDirectory() || !privateOwner(current) || current.dev !== inbox.dev ||
      current.ino !== inbox.ino || await realpath(inbox.directory) !== inbox.directory) {
    throw new Error("transfer inbox has changed");
  }
  const rows = [];
  for (const name of await readdir(inbox.directory)) {
    if (!UPLOAD.test(name) && !TEMP.test(name)) continue;
    const path = join(inbox.directory, name);
    let info;
    try { info = await lstat(path); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (!info.isFile() || !privateOwner(info)) continue;
    const expiresAt = info.mtimeMs + inbox.uploadTTL;
    if (expiresAt <= Date.now()) {
      if (pruneExpired) {
        try { await unlink(path); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      if (pruneExpired || !includePending) continue;
    }
    const match = UPLOAD.exec(name);
    if (match || includePending) rows.push({ name, fileId: match?.[1], mediaType: match?.[2], bytes: info.size, expiresAt });
  }
  return rows;
}

function error(res, status, code) { res.status(status).json({ error: code }); }
function token(req) { return /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1]; }

export async function configureWorkspaceTransfer(app, runtimes, { workspaceNames, socketPath, mediaFormats }) {
  const pairable = new Set((workspaceNames ?? "").split(",").map(x => x.trim()).filter(Boolean));
  const uploadable = new Set(Object.keys(runtimes).filter(name => runtimes[name]?.allowUpload));
  const names = new Set([...pairable, ...uploadable]);
  if (!names.size) return null;
  if (process.getuid?.() === 0) throw new Error("workspace transfer cannot run as root");
  const requested = mediaFormats ? JSON.parse(mediaFormats) : {};
  if (!requested || typeof requested !== "object" || Array.isArray(requested)) throw new Error("invalid transfer media configuration");
  if (Object.keys(requested).some(name => !names.has(name))) throw new Error("media configuration references a workspace not enabled for transfer");
  if (pairable.size && !isAbsolute(socketPath ?? "")) throw new Error("transfer requires an absolute CLI2MCP_TRANSFER_SOCKET path");
  if (pairable.size) {
    const socketDir = await lstat(dirname(socketPath));
    if (!socketDir.isDirectory() || !privateOwner(socketDir)) throw new Error("transfer socket parent must be private (0700)");
  }
  const selected = new Map();
  for (const name of names) {
    const runtime = Object.hasOwn(runtimes, name) && runtimes[name];
    if (!runtime || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error("invalid transfer workspace: " + name);
    for (const [otherName, other] of Object.entries(runtimes)) {
      if (other && otherName !== name && (sameOrWithin(other.root, runtime.root) || sameOrWithin(runtime.root, other.root))) {
        throw new Error("transfer requires non-overlapping workspace roots");
      }
    }
    const accepted = Object.hasOwn(requested, name) ? requested[name] : ["png"];
    if (!Array.isArray(accepted) || !accepted.length || accepted.some(kind => !Object.hasOwn(MEDIA_LIMITS, kind))) {
      throw new Error("invalid transfer media types for workspace: " + name);
    }
    selected.set(name, { ...await inboxFor(runtime), accepted: new Set(accepted) });
  }
  if (!selected.size) throw new Error("no transfer workspace selected");
  const pairing = createWorkspacePairing();
  const tickets = new Map();

  function findTicket(req) {
    const secret = token(req);
    if (!/^upload_[A-Za-z0-9_-]{43}$/.test(secret ?? "")) return;
    const key = sha256(secret);
    const record = tickets.get(key);
    if (!record) return;
    if (record.expiresAt <= Date.now()) {
      tickets.delete(key);
      return;
    }
    return { key, record };
  }

  const admin = express.Router();
  admin.use(express.json({ limit: "1kb" }));
  admin.post("/pair", (req, res) => {
    if (!pairable.has(req.body?.workspace)) return error(res, 404, "workspace_not_enabled");
    try { res.json(pairing.issue(req.body.workspace)); }
    catch { error(res, 429, "pairing_limit"); }
  });
  function issueUploadTicket(workspace, type) {
    const inbox = selected.get(workspace);
    if (!uploadable.has(workspace) || !inbox) throw new Error("workspace upload is not enabled");
    if (!inbox.accepted.has(type)) throw new Error("media type not allowed for workspace");
    const now = Date.now();
    for (const [key, record] of tickets) if (record.expiresAt <= now) tickets.delete(key);
    if (tickets.size >= TICKET_LIMIT) throw new Error("too many pending upload tickets");
    const secret = "upload_" + randomBytes(32).toString("base64url");
    const expiresAt = now + TICKET_TTL;
    const maxBytes = Math.min(MEDIA_LIMITS[type], inbox.maxFileBytes);
    tickets.set(sha256(secret), { workspace, kind: type, expiresAt, maxBytes });
    return { method: "POST", path: TRANSFER_PATH + "/upload", token: secret,
      workspace, mediaType: type, maxBytes, expiresAt };
  }
  admin.post("/revoke", (req, res) => {
    if (typeof req.body?.clientId !== "string" || !pairing.revoke(req.body.clientId)) return error(res, 404, "client_not_found");
    res.json({ revoked: true });
  });
  const adminApp = express();
  adminApp.use(admin);
  const adminServer = pairable.size ? createServer({ requestTimeout: 10_000 }, adminApp) : null;
  if (adminServer) await new Promise((resolve, reject) => {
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
  let buffering = 0;
  const reserveBuffer = (req, res, next) => {
    if (!req.is("application/octet-stream") || req.headers["content-encoding"]) return error(res, 415, "expected_octet_stream");
    if (buffering >= 4) return error(res, 429, "upload_busy");
    if (req.transferTicket) tickets.delete(req.transferTicket.key); // consume synchronously before reading bytes
    buffering++;
    let counted = true;
    const release = () => { if (counted) { counted = false; buffering--; } };
    res.once("close", release);
    res.once("finish", release);
    next();
  };
  router.post("/upload", (req, res, next) => {
    const ticket = findTicket(req);
    if (!ticket) return error(res, 401, "upload_ticket_required");
    const { workspace, kind, maxBytes: limit } = ticket.record;
    const length = req.get("Content-Length");
    const bytes = length == null ? null : Number(length);
    const hash = req.get("X-Upload-Sha256") ?? null;
    if ((bytes != null && (!Number.isSafeInteger(bytes) || bytes < 1)) ||
        (hash != null && !/^[0-9a-f]{64}$/.test(hash))) return error(res, 400, "invalid_upload_metadata");
    if (bytes != null && bytes > limit) return error(res, 413, "file_too_large");
    const originalFilename = parseUploadName(req.get(UPLOAD_NAME_HEADER), kind);
    if (originalFilename === null) return error(res, 400, "invalid_upload_filename");
    req.transferTicket = ticket;
    req.transferWorkspace = workspace;
    req.inbox = selected.get(workspace);
    req.uploadOwner = randomUUID();
    req.upload = { kind, bytes, hash, id: randomUUID(), limit, originalFilename };
    next();
  }, reserveBuffer, (req, res, next) =>
    express.raw({ limit: req.upload.limit, inflate: false, type: "application/octet-stream" })(req, res, next),
  storeUpload);

  router.use((req, res, next) => {
    req.transferClient = pairing.authorize(token(req));
    if (!req.transferClient) return error(res, 401, "pairing_required");
    next();
  });
  router.get("/workspaces", (req, res) => {
    const inbox = selected.get(req.transferClient.workspace);
    const limits = Object.fromEntries([...inbox.accepted].map(kind => [kind, Math.min(MEDIA_LIMITS[kind], inbox.maxFileBytes)]));
    res.json({ workspaces: [req.transferClient.workspace], limits });
  });
  function scoped(req, res, next) {
    if (req.params.workspace !== req.transferClient.workspace) return error(res, 403, "workspace_not_authorized");
    req.inbox = selected.get(req.params.workspace);
    next();
  }
  router.get("/workspaces/:workspace/files", scoped, async (req, res) => {
    const rows = await inventory(req.inbox);
    const own = rows.filter(row => row.name.startsWith(req.transferClient.clientId + "--"));
    const present = ({ name, ...info }) => ({ path: INBOX + "/" + name, ...info });
    const uploadId = req.query.uploadId;
    if (uploadId !== undefined) {
      if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) return error(res, 400, "invalid_upload_id");
      const row = own.find(row => row.fileId === uploadId);
      res.json({ files: row ? [present(row)] : [] });
      return;
    }
    res.json({ files: own.slice(0, req.inbox.maxListEntries).map(present) });
  });
  router.post("/workspaces/:workspace/files", scoped, (req, res, next) => {
    const ext = typeof req.query.ext === "string" ? req.query.ext.slice(1) : "";
    if (req.query.ext !== "." + ext || !req.inbox.accepted.has(ext)) return error(res, 415, "media_not_allowed");
    const bytes = Number(req.get("X-Upload-Bytes"));
    const hash = req.get("X-Upload-Sha256") ?? "";
    const id = req.get("X-Upload-Id") ?? "";
    const limit = Math.min(MEDIA_LIMITS[ext], req.inbox.maxFileBytes);
    if (!Number.isSafeInteger(bytes) || bytes < 1 || !/^[0-9a-f]{64}$/.test(hash) || !UPLOAD_ID.test(id)) {
      return error(res, 400, "upload_manifest_required");
    }
    if (bytes > limit) return error(res, 413, "file_too_large");
    const length = req.get("Content-Length");
    if (length != null && (Number(length) !== bytes)) return error(res, 400, "upload_integrity");
    const originalFilename = parseUploadName(req.get(UPLOAD_NAME_HEADER), ext);
    if (originalFilename === null) return error(res, 400, "invalid_upload_filename");
    req.upload = { kind: ext, bytes, hash, id, limit, originalFilename };
    req.transferWorkspace = req.params.workspace;
    req.uploadOwner = req.transferClient.clientId;
    next();
  }, reserveBuffer, express.raw({ limit: MAX_FILE, inflate: false, type: "application/octet-stream" }), storeUpload);

  function stillAuthorized(req) {
    return req.transferTicket ? req.transferTicket.record.expiresAt > Date.now() :
      pairing.authorize(token(req), req.transferWorkspace);
  }

  async function storeUpload(req, res) {
    const inbox = req.inbox;
    if (!Buffer.isBuffer(req.body) || !req.body.length) return error(res, 400, "empty_upload");
    const manifest = req.upload;
    const sourceHash = sha256(req.body);
    if ((manifest.bytes != null && req.body.length !== manifest.bytes) ||
        (manifest.hash != null && sourceHash !== manifest.hash)) return error(res, 400, "upload_integrity");
    if (res.destroyed) return;
    if (inbox.busy) return error(res, 429, "upload_busy");
    inbox.busy = true;
    const { id, kind, limit } = manifest;
    const name = req.uploadOwner + "--" + id + "." + kind;
    const tmp = join(inbox.directory, "." + id + ".tmp");
    let staged = false;
    try {
      const files = await inventory(inbox, { includePending: true });
      if (files.some(file => file.fileId === id && file.name.startsWith(req.uploadOwner + "--"))) {
        return error(res, 409, "upload_already_exists");
      }
      let media;
      try { media = await normalizeMedia(kind, req.body, limit); }
      catch (err) {
        if (["png_dimensions", "file_too_large"].includes(err.code)) return error(res, 413, err.code);
        if (["invalid_png", "unsupported_png", "invalid_wav", "invalid_mp4"].includes(err.code)) return error(res, 415, err.code);
        if (err.code === "media_unavailable") return error(res, 503, err.code);
        throw err;
      }
      if (media.length > limit) return error(res, 413, "file_too_large");
      if (files.length >= Math.min(512, inbox.maxFiles) ||
          files.reduce((total, row) => total + row.bytes, 0) + media.length > Math.min(128 * 1024 * 1024, inbox.maxTotalBytes)) {
        return error(res, 413, "inbox_quota");
      }
      const usage = await quotaStats(inbox);
      if (usage.permissionErrors.length) return error(res, 503, "workspace_quota_unavailable");
      if (usage.files >= inbox.maxFiles || usage.totalBytes + media.length > inbox.maxTotalBytes) {
        return error(res, 413, "workspace_quota");
      }
      if (!stillAuthorized(req)) return error(res, 401, req.transferTicket ? "upload_ticket_expired" : "pairing_required");
      if (res.destroyed) return;
      const fd = await open(tmp, "wx", 0o600);
      staged = true;
      try { await fd.writeFile(media); await fd.sync(); }
      finally { await fd.close(); }
      const outputHash = sha256(media);
      const stagedBytes = await readFile(tmp);
      if (stagedBytes.length !== media.length || sha256(stagedBytes) !== outputHash) return error(res, 500, "storage_integrity");
      if (res.destroyed) return;
      if (!stillAuthorized(req)) return error(res, 401, req.transferTicket ? "upload_ticket_expired" : "pairing_required");
      await link(tmp, join(inbox.directory, name)); // atomic publication; never overwrite
      // Finish normal staging cleanup before telling MCP callers the file is ready.
      try { await unlink(tmp); staged = false; } catch { /* finally retries cleanup */ }
      res.status(201).json({
        workspace: req.transferWorkspace, fileId: id, path: INBOX + "/" + name,
        mediaType: kind, bytes: media.length, sha256: outputHash,
        sourceBytes: req.body.length, sourceSha256: sourceHash,
        originalFilename: manifest.originalFilename,
        expiresAt: (await lstat(join(inbox.directory, name))).mtimeMs + inbox.uploadTTL,
      });
    } finally {
      if (staged) await unlink(tmp).catch(() => {});
      inbox.busy = false;
    }
  }
  router.use((err, _req, res, _next) => {
    if (err.type === "entity.too.large") return error(res, 413, "file_too_large");
    if (err.status >= 400 && err.status < 500) return error(res, err.status, "invalid_request");
    console.error("[workspace-transfer]", err.code || err.message);
    error(res, 500, "transfer_failed");
  });
  app.use(TRANSFER_PATH, router);

  const byRoot = new Map([...selected.values()].map(inbox => [inbox.root, inbox]));
  // Use the Gateway's periodic scheduler and the same lock as upload writes.
  // Expired files still count toward the physical quota until this sweep runs.
  const maintainWorkspace = async (runtime) => {
    const inbox = byRoot.get(runtime.root);
    if (!inbox) return enforceQuotas(runtime);
    if (inbox.busy) return;
    inbox.busy = true;
    try {
      await inventory(inbox, { pruneExpired: true });
      await enforceQuotas(runtime);
    } finally {
      inbox.busy = false;
    }
  };
  return { issueUploadTicket, maintainWorkspace, close: async () => {
    tickets.clear();
    if (adminServer) await new Promise(resolve => adminServer.close(resolve));
  } };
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
