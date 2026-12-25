// Separate control and data planes. No workspace credential is accepted by MCP.
import express from "express";
import { createServer, request } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, lstat, readdir, unlink, open, link, realpath, readFile, writeFile, utimes } from "node:fs/promises";
import { constants } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { isAbsolute, dirname, join, relative, sep, extname, basename } from "node:path";
import { mediaLimitFor, mediaValidatorFor, normalizeMedia } from "./workspace-media.mjs";
import { enforceQuotas, quotaStats, canonicaliseInsideRoot } from "./workspace.mjs";
import { allowsWorkspaceAction } from "./operation-policies.mjs";
import { parseUploadName, validateUploadName, UPLOAD_NAME_HEADER } from "./workspace-upload-name.mjs";
import { createWorkspacePairing } from "./workspace-pairing.mjs";
import { MANIFEST_SUFFIX } from "./workspace-upload-manifest.mjs";

export const TRANSFER_PATH = "/_cli2mcp/transfer/v1";
const INBOX = "gateway-uploads";
const TEXT_TYPES = new Set(["txt", "md", "csv", "tsv", "yaml", "yml", "json"]);
const MAX_TEXT_BYTES = 1024 ** 3;
// The size limit that applies to one media type inside a workspace: the
// workspace's own per-type limit when it declared one, otherwise the built-in
// default for the types the Gateway can validate, otherwise the workspace's
// own `max_file_bytes`.
const limitFor = (inbox, kind) => mediaLimitFor(kind, inbox.rules?.get(kind)?.maxBytes ?? null, inbox.maxFileBytes);
const transferLimit = (inbox, kind) => {
  const configured = inbox.rules?.get(kind)?.maxBytes ?? null;
  if (Number.isFinite(configured) && configured > 0) return Math.min(configured, inbox.maxFileBytes);
  if (TEXT_TYPES.has(kind)) return Math.min(inbox.maxFileBytes, MAX_TEXT_BYTES);
  return limitFor(inbox, kind);
};
const sha256 = data => createHash("sha256").update(data).digest("hex");
const TICKET_TTL = 5 * 60 * 1000;
const TICKET_LIMIT = 256;
const TTL = 24 * 60 * 60 * 1000;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const UPLOAD_ID = new RegExp("^" + UUID + "$");
const TEMP = new RegExp("^\\." + UUID + "\\.tmp$");
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The accepted media types are declared per workspace, so the staging file
// name pattern is built per workspace too. The Gateway keeps no global list
// of formats: a workspace may accept a type the Gateway has never seen.
const uploadPatternFor = (types) => new RegExp("^" + UUID + "--(" + UUID + ")\\.("
  + [...types].map(escapeRe).join("|") + ")$");
const metaPatternFor = (types) => new RegExp("^" + UUID + "--(" + UUID + ")\\." + "("
  + [...types].map(escapeRe).join("|") + ")" + escapeRe(MANIFEST_SUFFIX) + "$");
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

// The upload manifest that accompanies a staged file. It carries what the
// bytes cannot: the file id, the upload date and the original file name the
// client sent. A workspace that consumes the staged file (for example an
// IMA inbox) needs those to map the temporary file onto its original name
// with its original bytes.
async function readUploadMeta(path) {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch { return null; }
}

async function inventory(inbox, { pruneExpired = false, includePending = false } = {}) {
  const current = await lstat(inbox.directory);
  if (!current.isDirectory() || !privateOwner(current) || current.dev !== inbox.dev ||
      current.ino !== inbox.ino || await realpath(inbox.directory) !== inbox.directory) {
    throw new Error("transfer inbox has changed");
  }
  const now = Date.now();
  const files = new Map();   // staged file name -> {fileId, mediaType, bytes, mtimeMs}
  const manifests = new Map(); // file id -> manifest file name
  const temps = new Map();   // in-flight staging file name -> {bytes, mtimeMs}
  for (const name of await readdir(inbox.directory)) {
    const metaMatch = inbox.metaPattern.exec(name);
    const match = metaMatch ? null : inbox.uploadPattern.exec(name);
    if (!match && !metaMatch && !TEMP.test(name)) continue;
    const path = join(inbox.directory, name);
    let info;
    try { info = await lstat(path); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (!info.isFile() || !privateOwner(info)) continue;
    if (metaMatch) { manifests.set(metaMatch[2], name); continue; }
    if (match) { files.set(name, { fileId: match[1], mediaType: match[2], bytes: info.size, mtimeMs: info.mtimeMs }); continue; }
    if (TEMP.test(name)) temps.set(name, { bytes: info.size, mtimeMs: info.mtimeMs });
  }
  // A staged file expires with its age; its manifest goes with it, even when
  // the manifest itself is younger.
  const expired = new Set();
  for (const [name, file] of files) {
    if (file.mtimeMs + inbox.uploadTTL > now) continue;
    expired.add(name);
    const manifestName = manifests.get(file.fileId);
    if (manifestName) { expired.add(manifestName); manifests.delete(file.fileId); }
  }
  // An in-flight staging file that never became a staged file is stale too.
  for (const [name, temp] of temps) {
    if (temp.mtimeMs + inbox.uploadTTL <= now) expired.add(name);
  }
  if (pruneExpired) {
    for (const name of expired) {
      try { await unlink(join(inbox.directory, name)); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  const rows = [];
  for (const [name, file] of files) {
    if (expired.has(name)) {
      if (pruneExpired || !includePending) continue;
    }
    rows.push({
      name,
      fileId: file.fileId,
      mediaType: file.mediaType,
      bytes: file.bytes,
      expiresAt: file.mtimeMs + inbox.uploadTTL,
    });
  }
  // In-flight staging files count towards the inbox quota while they exist.
  if (includePending) {
    for (const [name, temp] of temps) {
      if (expired.has(name)) continue;
      rows.push({ name, fileId: undefined, mediaType: undefined, bytes: temp.bytes, expiresAt: temp.mtimeMs + inbox.uploadTTL });
    }
  }
  for (const row of rows) {
    if (!row.fileId) continue;
    const metaName = manifests.get(row.fileId);
    if (!metaName) continue;
    row.meta = await readUploadMeta(join(inbox.directory, metaName));
  }
  return rows;
}

// Generic text counts against the shared Workspace quota, not the legacy
// media-only inbox cap. Unknown staging files remain conservatively charged
// to the media cap until the existing maintenance sweep removes them.
function mediaInboxOverQuota(inbox, files, additionalBytes, additionalFiles = 1) {
  const media = files.filter(row => !TEXT_TYPES.has(row.mediaType));
  return media.length + additionalFiles > Math.min(512, inbox.maxFiles) ||
    media.reduce((sum, row) => sum + row.bytes, 0) + additionalBytes > Math.min(128 * 1024 * 1024, inbox.maxTotalBytes);
}

function error(res, status, code) { res.status(status).json({ error: code }); }
function token(req) { return /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1]; }

export async function configureWorkspaceTransfer(app, runtimes, { workspaceNames, socketPath, mediaFormats, currentPolicy, publicEndpoint, peerOrigins }) {
  const pairable = new Set((workspaceNames ?? "").split(",").map(x => x.trim()).filter(Boolean));
  const uploadable = new Set(Object.keys(runtimes).filter(name => runtimes[name]?.allowUpload));
  const transferable = new Set(Object.keys(runtimes).filter(name => runtimes[name]?.allowTransfer && currentPolicy));
  const names = new Set([...pairable, ...uploadable, ...transferable]);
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
    // The box's own declaration is the single source of truth for the media
    // types this workspace accepts. The deprecated CLI2MCP_TRANSFER_MEDIA
    // allowlist is consulted only for boxes that declare none, so a type is
    // never registered twice.
    const accepted = Array.isArray(runtime.uploadTypes) && runtime.uploadTypes.length
      ? runtime.uploadTypes
      : (Object.hasOwn(requested, name) ? requested[name] : ["png"]);
    if (!Array.isArray(accepted) || !accepted.length ||
        accepted.some(kind => typeof kind !== "string" || !/^[a-z0-9][a-z0-9_+-]{0,23}$/.test(kind))) {
      throw new Error("invalid transfer media types for workspace: " + name);
    }
    const transferTypes = runtime.transferTypes ?? accepted;
    const rules = runtime.mediaTypes instanceof Map ? runtime.mediaTypes : new Map();
    const inbox = { ...await inboxFor(runtime), accepted: new Set(accepted), transferAccepted: new Set(transferTypes), rules };
    // The staging file name pattern follows the workspace's own type list.
    inbox.uploadPattern = uploadPatternFor(inbox.accepted);
    inbox.metaPattern = metaPatternFor(inbox.accepted);
    selected.set(name, inbox);
  }
  if (!selected.size) throw new Error("no transfer workspace selected");
  // Backstop for the raw body parser. The authoritative limit is the
  // per-type one, enforced by the route handler before the body is read;
  // this only keeps an oversized body from being buffered at all.
  const rawLimit = Math.max(1, ...[...selected.values()].map((inbox) =>
    Math.max(inbox.maxFileBytes, ...[...inbox.accepted].map((kind) => limitFor(inbox, kind)))));
  const pairing = createWorkspacePairing();
  const tickets = new Map();
  // Same-process direct transfer, phase one of #42. Both grants are scoped
  // to their independently authenticated Workspace; an import ticket is not
  // an upload ticket and cannot be redeemed through the HTTP upload route.
  // The only cross-instance egress targets are exact operator-configured
  // Gateway origins. A path, redirect, or arbitrary agent URL is never accepted.
  function canonicalOrigin(value) {
    if (typeof value !== "string" || value.length > 512) throw new Error("invalid Gateway origin");
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) {
      throw new Error("Gateway peer must be a HTTPS origin or explicit loopback HTTP origin");
    }
    return url.origin;
  }
  const peers = new Set();
  if (peerOrigins && transferable.size) {
    const configured = JSON.parse(peerOrigins);
    if (!Array.isArray(configured) || configured.length > 64) throw new Error("invalid transfer peer origins");
    for (const origin of configured) peers.add(canonicalOrigin(origin));
  }
  const selfOrigin = peers.size ? canonicalOrigin(publicEndpoint) : null;
  function peer(value) {
    const origin = canonicalOrigin(value);
    if (!peers.has(origin) || origin === selfOrigin) throw new Error("Gateway peer origin not allowed");
    return origin;
  }
  const exports = new Map();
  const transfers = new Map();
  const RECEIPT_TTL = 24 * 60 * 60 * 1000;
  const RECEIPT_LIMIT = 4096;
  let preparing = 0, copying = 0;
  const requireGrant = (principal, workspace, action) => {
    const live = currentPolicy?.(principal?.sha256);
    if (!live || live.sessionKey !== principal.sessionKey ||
        !allowsWorkspaceAction(live, workspace, action)) {
      throw new Error("workspace transfer authorization revoked or missing");
    }
  };
  const identity = policy => ({ sha256: policy.sha256, sessionKey: policy.sessionKey, name: policy.name });
  const samePrincipal = (left, right) => left.sha256 === right.sha256 && left.sessionKey === right.sessionKey;
  const expires = () => Date.now() + TICKET_TTL;
  function pruneTransfers() {
    const now = Date.now();
    for (const [id, row] of transfers) {
      if (row.state !== "running" && (row.receiptExpiresAt ?? row.expiresAt) <= now) transfers.delete(id);
    }
    for (const [id, row] of exports) if (row.expiresAt <= now && !row.busy) exports.delete(id);
    const terminal = [...transfers].filter(([,row]) => row.receiptExpiresAt !== undefined);
    while (terminal.length >= RECEIPT_LIMIT) transfers.delete(terminal.shift()[0]);
  }
  const exact = (args, keys) => {
    if (Object.keys(args).some(k => !["subcommand", ...keys].includes(k)) ||
        keys.some(k => typeof args[k] !== "string" || !args[k] || args[k].length > 4096)) {
      throw new Error("invalid workspace transfer arguments");
    }
  };
  async function withSource(runtime, path, kind, fn) {
    if (isAbsolute(path) || path.split(/[\\/]+/).some(x => x.startsWith("."))) {
      throw new Error("transfer requires a non-hidden workspace-relative artifact path");
    }
    // Never follow symlinks for an export, even on workspaces which allow reads
    // through an internal link. Recheck path and inode after opening.
    const strict = { ...runtime, followSymlinks: false, allowHidden: false };
    const root = await lstat(runtime.root);
    if (!root.isDirectory() || root.dev !== runtime.rootIdentity.dev ||
        root.ino !== runtime.rootIdentity.ino || await realpath(runtime.root) !== runtime.root) {
      throw new Error("transfer workspace root changed");
    }
    const pathAbs = canonicaliseInsideRoot(path, strict);
    const before = await lstat(pathAbs);
    const limit = transferLimit(runtime, kind);
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > limit) {
      throw new Error("transfer source is not a permitted regular file or exceeds limit");
    }
    const fd = await open(pathAbs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await fd.stat();
      const same = info => info.dev === opened.dev && info.ino === opened.ino &&
        info.size === opened.size && info.mtimeMs === opened.mtimeMs && info.ctimeMs === opened.ctimeMs;
      if (!opened.isFile() || !same(before) || canonicaliseInsideRoot(path, strict) !== pathAbs) {
        throw new Error("transfer source changed");
      }
      if (process.platform === "linux" && await realpath("/proc/self/fd/" + fd.fd) !== pathAbs) {
        throw new Error("transfer source descriptor escaped workspace");
      }
      const verify = async () => {
        if (!same(await fd.stat()) || canonicaliseInsideRoot(path, strict) !== pathAbs ||
            !same(await lstat(pathAbs))) throw new Error("transfer source changed");
      };
      return await fn(fd, opened.size, verify);
    } finally { await fd.close(); }
  }
  async function sourceBytes(runtime, path, kind) {
    return withSource(runtime, path, kind, async (fd, size, verify) => {
      const data = Buffer.alloc(size);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
        if (!bytesRead) throw new Error("transfer source changed");
        offset += bytesRead;
      }
      await verify();
      return data;
    });
  }
  async function sourceManifest(fd, size) {
    const digest = createHash("sha256");
    const chunk = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await fd.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
      if (!bytesRead) throw new Error("transfer source changed");
      digest.update(chunk.subarray(0, bytesRead)); offset += bytesRead;
    }
    return { bytes: size, sha256: digest.digest("hex") };
  }
  async function checkQuota(inbox, bytes, generic = false, staged = false) {
    const files = await inventory(inbox, { includePending: true });
    const usage = await quotaStats(inbox);
    if (usage.permissionErrors.length || usage.files + (staged ? 0 : 1) > inbox.maxFiles ||
        usage.totalBytes + (staged ? 0 : bytes) > inbox.maxTotalBytes ||
        (!generic && mediaInboxOverQuota(inbox, files, staged ? 0 : bytes, staged ? 0 : 1))) {
      throw new Error("destination workspace quota exceeded or unavailable");
    }
  }
  async function publishTransfer(inbox, row, transferId, raw, sourceName, check) {
    const source = row.source;
    const id = randomUUID(), owner = randomUUID();
    const name = owner + "--" + id + "." + source.kind;
    const temp = join(inbox.directory, "." + id + ".tmp");
    const limit = limitFor(inbox, source.kind);
    if (raw.length !== source.bytes || sha256(raw) !== source.sha256) throw new Error("transfer source changed");
    const normalized = await normalizeMedia(source.kind, raw, limit, mediaValidatorFor(source.kind, inbox.rules?.get(source.kind)?.validate ?? null));
    if (normalized.length > limit) throw new Error("destination file too large");
    await checkQuota(inbox, normalized.length);
    let staged = false;
    try {
      const fd = await open(temp, "wx", 0o600); staged = true;
      try { await fd.writeFile(normalized); await fd.sync(); } finally { await fd.close(); }
      const digest = sha256(normalized);
      if (sha256(await readFile(temp)) !== digest) throw new Error("transfer staging integrity failed");
      await checkQuota(inbox, 0, false, true);
      await check();
      const receipt = { transferId, sourceWorkspace: source.workspace, workspace: row.destination,
        ...(row.remote ? { sourceGateway: row.origin } : {}),
        fileId: id, path: INBOX + "/" + name, mediaType: source.kind, bytes: normalized.length,
        sha256: digest, sourceBytes: raw.length, sourceSha256: source.sha256,
        originalFilename: validateUploadName(sourceName, source.kind) ? sourceName : undefined,
        completedAt: Date.now() };
      await link(temp, join(inbox.directory, name));
      row.receipt = receipt; row.state = "complete"; row.receiptExpiresAt = Date.now() + RECEIPT_TTL;
      console.error(JSON.stringify({ event: "workspace_transfer", ...receipt, path: undefined, originalFilename: undefined,
        sourcePrincipal: source.actor?.name, destinationPrincipal: row.actor.name, status: "complete" }));
      return receipt;
    } finally { if (staged) await unlink(temp).catch(() => {}); }
  }
  // Generic text artifacts are opt-in per Workspace. We validate UTF-8
  // and reject binary/control bytes incrementally, copy exact bytes, and never
  // interpret or execute the content. JSON/YAML syntax is the consumer's job.
  async function publishTextTransfer(inbox, row, transferId, chunks, sourceName, check) {
    const source = row.source;
    if (!TEXT_TYPES.has(source.kind) || source.bytes > transferLimit(inbox, source.kind)) throw new Error("invalid text artifact");
    await checkQuota(inbox, source.bytes, true);
    const id = randomUUID(), owner = randomUUID();
    const name = owner + "--" + id + "." + source.kind;
    const temp = join(inbox.directory, "." + id + ".tmp");
    let staged = false;
    try {
      const fd = await open(temp, "wx", 0o600); staged = true;
      const digest = createHash("sha256");
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const validate = str => {
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(str)) throw new Error("binary/control bytes are not allowed in text artifacts");
      };
      let received = 0;
      try {
        for await (const piece of chunks) {
          const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength); received += chunk.length;
          if (received > source.bytes) throw new Error("transfer size mismatch");
          validate(decoder.decode(chunk, { stream:true }));
          digest.update(chunk); await fd.writeFile(chunk);
        }
        validate(decoder.decode());
        if (received !== source.bytes || digest.digest("hex") !== source.sha256) throw new Error("transfer integrity mismatch");
        await fd.sync();
      } finally { await fd.close(); }
      // Check the actual staged bytes and configured quota, including the
      // staging file itself (do not double-count it).
      const stagedFile = await open(temp, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let stagedIdentity;
      try {
        const st = await stagedFile.stat(); stagedIdentity = st;
        const manifest = await sourceManifest(stagedFile, st.size);
        if (!st.isFile() || manifest.bytes !== received || manifest.sha256 !== source.sha256) throw new Error("staging integrity failed");
      } finally { await stagedFile.close(); }
      await checkQuota(inbox, 0, true, true);
      await check();
      const after = await lstat(temp);
      if (!after.isFile() || after.dev !== stagedIdentity.dev || after.ino !== stagedIdentity.ino || after.size !== stagedIdentity.size || after.mtimeMs !== stagedIdentity.mtimeMs || after.ctimeMs !== stagedIdentity.ctimeMs) throw new Error("transfer staging changed");
      const receipt = { transferId, sourceWorkspace: source.workspace, workspace: row.destination,
        ...(row.remote ? {sourceGateway:row.origin}:{}), fileId:id, path:INBOX+"/"+name, mediaType:source.kind,
        bytes:received, sha256:source.sha256, sourceBytes:received, sourceSha256:source.sha256,
        originalFilename: validateUploadName(sourceName,source.kind)?sourceName:undefined, completedAt:Date.now() };
      await link(temp,join(inbox.directory,name));
      row.receipt=receipt;row.state="complete";row.receiptExpiresAt=Date.now()+RECEIPT_TTL;
      console.error(JSON.stringify({event:"workspace_transfer",...receipt,path:undefined,originalFilename:undefined,
        sourcePrincipal:source.actor?.name,destinationPrincipal:row.actor.name,status:"complete"}));
      return receipt;
    } finally { if (staged) await unlink(temp).catch(()=>{}); }
  }
  async function receiveRemote(workspace, actor, args) {
    exact(args, ["exportId", "sourceOrigin", "exportTicket"]);
    if (!UPLOAD_ID.test(args.exportId) || !/^export_[A-Za-z0-9_-]{43}$/.test(args.exportTicket)) throw new Error("invalid export reference");
    const origin = peer(args.sourceOrigin);
    const id = args.exportId; // known before the request, including lost-ack cases
    if (exports.has(id)) throw new Error("conflicting export reference");
    const existing = transfers.get(id);
    if (existing) {
      if (!existing.remote || existing.origin !== origin || existing.destination !== workspace ||
          !samePrincipal(existing.actor, actor) || existing.ticketHash !== sha256(args.exportTicket)) throw new Error("transfer not found");
      // Never initiate a second network copy. The authorized status operation
      // remains usable even after the source ticket has been consumed.
      return { transferId: id, status: existing.state, ...(existing.receipt ? { receipt: existing.receipt } : {}) };
    }
    const inbox = selected.get(workspace);
    if (inbox.busy || copying + preparing >= 4 || [...transfers.values()].filter(r => !r.receiptExpiresAt).length >= TICKET_LIMIT) {
      throw new Error("workspace busy");
    }
    // This private import proof is generated only after authenticating the
    // destination principal. It never crosses the agent/MCP response boundary.
    const importProof = "import_" + randomBytes(32).toString("base64url");
    const row = { remote: true, origin, destination: workspace, actor, proofHash: sha256(importProof), proofState: "pending",
      ticketHash: sha256(args.exportTicket), state: "running", expiresAt: expires(), source: {} };
    transfers.set(id, row); inbox.busy = true; copying++;
    const temp = join(inbox.directory, "." + randomUUID() + ".tmp");
    let staged = false, response;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TICKET_TTL);
    try {
      response = await fetch(origin + TRANSFER_PATH + "/export/" + id, {
        headers: { Authorization: "Bearer " + args.exportTicket, "X-Transfer-Destination": selfOrigin, "X-Transfer-Import-Proof": importProof, "Accept-Encoding": "identity" },
        redirect: "error", signal: abort.signal,
      });
      if (response.status !== 200 || response.headers.get("content-encoding") ||
          response.headers.get("content-type") !== "application/octet-stream" || !response.body) throw new Error("remote export request failed");
      const kind = response.headers.get("x-transfer-media-type");
      const bytes = Number(response.headers.get("content-length"));
      const hash = response.headers.get("x-transfer-sha256");
      const sourceWorkspace = response.headers.get("x-transfer-workspace");
      if (!inbox.transferAccepted.has(kind) || !Number.isSafeInteger(bytes) || bytes < 1 ||
          bytes > transferLimit(inbox, kind) || !/^[a-f0-9]{64}$/.test(hash ?? "") ||
          !/^[a-zA-Z0-9_-]{1,64}$/.test(sourceWorkspace ?? "")) throw new Error("remote export metadata invalid or disallowed");
      // The source must first have called our authenticated backchannel.
      // A peer merely returning bytes cannot bypass destination approval.
      if (row.proofState !== "accepted" || row.source.workspace !== sourceWorkspace || row.source.kind !== kind ||
          row.source.bytes !== bytes || row.source.sha256 !== hash) throw new Error("remote export differs from jointly authorized manifest");
      if (TEXT_TYPES.has(kind)) {
        async function* authorizedChunks() {
          let lastCheck=0;
          for await (const chunk of response.body) {
            if(Date.now()-lastCheck>=250) { requireGrant(actor,workspace,"transfer_import"); lastCheck=Date.now(); }
            yield chunk;
          }
        }
        return await publishTextTransfer(inbox,row,id,authorizedChunks(),undefined,() => {
          requireGrant(actor,workspace,"transfer_import");
          if(row.expiresAt<=Date.now()) throw new Error("transfer authorization expired");
        });
      }
      await checkQuota(inbox, bytes);
      const fd = await open(temp, "wx", 0o600); staged = true;
      let received = 0;
      const digest = createHash("sha256");
      try {
        for await (const piece of response.body) {
          const chunk = Buffer.from(piece);
          received += chunk.length;
          if (received > bytes) throw new Error("remote export size mismatch");
          requireGrant(actor, workspace, "transfer_import");
          digest.update(chunk); await fd.writeFile(chunk);
        }
        if (received !== bytes || digest.digest("hex") !== hash) throw new Error("remote export integrity mismatch");
        await fd.sync();
      } finally { await fd.close(); }
      const raw = await readFile(temp);
      await unlink(temp); staged = false;
      return await publishTransfer(inbox, row, id, raw, undefined, () => {
        requireGrant(actor, workspace, "transfer_import");
        if (row.expiresAt <= Date.now()) throw new Error("transfer authorization expired");
      });
    } catch (err) {
      row.state = "failed"; row.receiptExpiresAt = Date.now() + RECEIPT_TTL;
      console.error(JSON.stringify({ event: "workspace_transfer", transferId: id, sourceGateway: origin,
        destinationWorkspace: workspace, destinationPrincipal: actor.name, status: "failed" }));
      throw new Error("remote workspace transfer failed (authorization, network, integrity, quota or media validation)");
    } finally {
      clearTimeout(timer); abort.abort(); if (staged) await unlink(temp).catch(() => {});
      inbox.busy = false; copying--;
    }
  }
  async function callWorkspaceTransfer(workspace, policy, args) {
    if (!transferable.has(workspace)) throw new Error("workspace transfer not enabled");
    requireGrant(policy, workspace, args.subcommand);
    const actor = identity(policy);
    pruneTransfers();
    if (args.subcommand === "transfer_export") {
      const remote = args.destinationOrigin !== undefined;
      exact(args, remote ? ["path", "destinationOrigin"] : ["path"]);
      const destinationOrigin = remote ? peer(args.destinationOrigin) : null;
      if (remote) requireGrant(actor, workspace, "transfer");
      if (exports.size + preparing >= TICKET_LIMIT || preparing + copying >= 4) throw new Error("too many pending transfer exports");
      const runtime = selected.get(workspace);
      const kind = extname(args.path).slice(1).toLowerCase();
      if (!runtime.transferAccepted.has(kind)) throw new Error("source media type not allowed");
      preparing++;
      let manifest;
      try { manifest = await withSource(runtime, args.path, kind, async (fd,size,verify) => {
        const result = await sourceManifest(fd,size); await verify(); return result;
      }); }
      finally { preparing--; }
      requireGrant(actor, workspace, "transfer_export");
      const exportId = randomUUID();
      const row = { workspace, actor, path: args.path, kind, ...manifest, expiresAt: expires(), busy: false };
      const exportTicket = remote ? "export_" + randomBytes(32).toString("base64url") : null;
      if (remote) { row.remote = true; row.destinationOrigin = destinationOrigin; row.exportTicketHash = sha256(exportTicket); }
      exports.set(exportId, row);
      return { exportId, mediaType: kind, bytes: row.bytes, sha256: row.sha256, expiresAt: row.expiresAt, ...(remote ? { sourceOrigin: selfOrigin, exportTicket } : {}) };
    }
    if (args.subcommand === "transfer_import") {
      if (args.sourceOrigin !== undefined || args.exportTicket !== undefined) return receiveRemote(workspace, actor, args);
      exact(args, ["exportId"]);
      const source = exports.get(args.exportId);
      if (!source || source.remote || source.expiresAt <= Date.now() || source.workspace === workspace) throw new Error("invalid or expired export");
      requireGrant(source.actor, source.workspace, "transfer_export");
      const inbox = selected.get(workspace);
      if (!inbox.transferAccepted.has(source.kind) || source.bytes > transferLimit(inbox, source.kind)) {
        throw new Error("destination media type or size not allowed");
      }
      if ([...transfers.values()].filter(row => !row.receiptExpiresAt).length >= TICKET_LIMIT) throw new Error("too many pending transfers");
      const transferId = randomUUID(), ticket = "transfer_" + randomBytes(32).toString("base64url");
      const row = { exportId: args.exportId, source, destination: workspace, actor,
        ticketHash: sha256(ticket), expiresAt: Math.min(expires(), source.expiresAt), state: "pending" };
      transfers.set(transferId, row);
      return { transferId, ticket, expiresAt: row.expiresAt, destination: workspace };
    }
    if (args.subcommand === "transfer_status") {
      exact(args, ["transferId"]);
      const row = transfers.get(args.transferId);
      if (!row || !((!row.remote && row.source.workspace === workspace && samePrincipal(row.source.actor, actor)) ||
          (row.destination === workspace && samePrincipal(row.actor, actor)))) throw new Error("transfer not found");
      return { transferId: args.transferId, status: row.state, ...(row.receipt ? { receipt: row.receipt } : {}) };
    }
    if (args.subcommand !== "transfer") throw new Error("invalid transfer operation");
    exact(args, ["exportId", "transferId", "ticket"]);
    const row = transfers.get(args.transferId);
    if (!row || row.remote || row.state !== "pending" || row.exportId !== args.exportId ||
        row.source.workspace !== workspace || !samePrincipal(row.source.actor, actor) ||
        row.ticketHash !== sha256(args.ticket) || row.expiresAt <= Date.now()) throw new Error("invalid or consumed transfer ticket");
    const source = row.source;
    requireGrant(source.actor, workspace, "transfer_export");
    requireGrant(row.actor, row.destination, "transfer_import");
    const inbox = selected.get(row.destination);
    if (inbox.busy || source.busy || copying + preparing >= 4) throw new Error("workspace busy");
    // Consume before any async operation, preventing concurrent redemption.
    row.state = "running"; inbox.busy = true; source.busy = true; copying++;
    try {
      const recheck = () => {
        requireGrant(source.actor, workspace, "transfer_export");
        requireGrant(source.actor, workspace, "transfer");
        requireGrant(row.actor, row.destination, "transfer_import");
        if (row.expiresAt <= Date.now()) throw new Error("transfer authorization expired");
      };
      if (TEXT_TYPES.has(source.kind)) {
        return await withSource(selected.get(workspace), source.path, source.kind, async (fd,size,verify) => {
          if (size !== source.bytes) throw new Error("transfer source changed");
          async function* chunks() {
            let offset=0;
            while(offset<size) {
              const chunk=Buffer.alloc(Math.min(64*1024,size-offset));
              const {bytesRead}=await fd.read(chunk,0,chunk.length,offset);
              if(!bytesRead) throw new Error("transfer source changed");
              offset+=bytesRead; yield chunk.subarray(0,bytesRead);
            }
          }
          return publishTextTransfer(inbox,row,args.transferId,chunks(),basename(source.path),async()=>{await verify();recheck();});
        });
      }
      const raw = await sourceBytes(selected.get(workspace), source.path, source.kind);
      return await publishTransfer(inbox,row,args.transferId,raw,basename(source.path),recheck);
    } catch (error) {
      row.state = "failed"; row.receiptExpiresAt = Date.now() + RECEIPT_TTL;
      console.error(JSON.stringify({ event: "workspace_transfer", transferId: args.transferId,
        sourceWorkspace: workspace, destinationWorkspace: row.destination, sourcePrincipal: source.actor.name,
        destinationPrincipal: row.actor.name, status: "failed" }));
      // Don't disclose internal filesystem paths or validator details.
      throw new Error("workspace transfer failed (source, authorization, quota or media validation)");
    } finally {
      inbox.busy = false; source.busy = false; copying--;
    }
  }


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
    const maxBytes = limitFor(inbox, type);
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
  // Destination backchannel: A can release bytes only after B confirms
  // a live import grant bound to this export and its exact manifest. A stolen
  // source bearer and a spoofed destination header do not mint this proof.
  router.post("/import/authorize", express.json({ limit: "2kb", strict: true }), async (req, res) => {
    const body = req.body, proof = token(req);
    const keys = ["exportId", "sourceOrigin", "sourceWorkspace", "mediaType", "bytes", "sha256"];
    if (!body || Array.isArray(body) || Object.keys(body).length !== keys.length ||
        keys.some(k => !Object.hasOwn(body, k)) || !UPLOAD_ID.test(body.exportId ?? "") ||
        !/^import_[A-Za-z0-9_-]{43}$/.test(proof ?? "")) return error(res, 401, "import_not_authorized");
    const row = transfers.get(body.exportId);
    if (!row?.remote || row.state !== "running" || row.proofState !== "pending" ||
        row.expiresAt <= Date.now() || row.proofHash !== sha256(proof) || row.origin !== body.sourceOrigin) {
      return error(res, 401, "import_not_authorized");
    }
    const { sourceWorkspace, mediaType: kind, bytes, sha256: hash } = body;
    const inbox = selected.get(row.destination);
    if (!inbox?.transferAccepted.has(kind) || !Number.isSafeInteger(bytes) || bytes < 1 ||
        bytes > transferLimit(inbox, kind) || !/^[a-f0-9]{64}$/.test(hash ?? "") ||
        typeof sourceWorkspace !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(sourceWorkspace)) {
      return error(res, 403, "import_manifest_not_allowed");
    }
    row.proofState = "checking";
    try {
      requireGrant(row.actor,row.destination,"transfer_import");
      await checkQuota(inbox,bytes,TEXT_TYPES.has(kind));
      requireGrant(row.actor,row.destination,"transfer_import");
      if (row.state !== "running" || row.expiresAt <= Date.now()) throw new Error("import expired");
      row.source = { workspace: sourceWorkspace, kind, bytes, sha256: hash };
      row.proofState = "accepted";
      // Proof is one-use and never returned to an agent nor written to logs.
      delete row.proofHash;
      return res.status(204).end();
    } catch {
      row.proofState = "denied";
      delete row.proofHash;
      return error(res, 403, "import_not_authorized");
    }
  });
  router.get("/export/:id", async (req, res) => {
    if (req.method !== "GET") return error(res, 405, "method_not_allowed");
    const row = exports.get(req.params.id), secret = token(req), proof = req.get("X-Transfer-Import-Proof");
    if (!row?.remote || row.used || row.busy || row.expiresAt <= Date.now() ||
        !/^export_[A-Za-z0-9_-]{43}$/.test(secret ?? "") || row.exportTicketHash !== sha256(secret) ||
        req.get("X-Transfer-Destination") !== row.destinationOrigin ||
        !/^import_[A-Za-z0-9_-]{43}$/.test(proof ?? "")) return error(res, 401, "export_not_authorized");
    if (copying + preparing >= 4) return error(res, 429, "transfer_busy");
    try { requireGrant(row.actor, row.workspace, "transfer_export"); requireGrant(row.actor, row.workspace, "transfer"); }
    catch { return error(res, 401, "export_not_authorized"); }
    row.busy = true; copying++;
    try {
      await withSource(selected.get(row.workspace), row.path, row.kind, async (fd, size, verify) => {
        const manifest = await sourceManifest(fd, size);
        await verify();
        if (manifest.bytes !== row.bytes || manifest.sha256 !== row.sha256) throw new Error("export changed");
        requireGrant(row.actor,row.workspace,"transfer_export"); requireGrant(row.actor,row.workspace,"transfer");
        if (row.expiresAt <= Date.now()) throw new Error("export expired");
        const approval = await fetch(row.destinationOrigin + TRANSFER_PATH + "/import/authorize", {
          method: "POST",
          headers: { Authorization: "Bearer " + proof, "Content-Type": "application/json" },
          body: JSON.stringify({ exportId:req.params.id, sourceOrigin:selfOrigin, sourceWorkspace:row.workspace,
            mediaType:row.kind, bytes:row.bytes, sha256:row.sha256 }),
          redirect: "error", signal: AbortSignal.timeout(5_000),
        });
        if (approval.status !== 204) { await approval.body?.cancel(); throw new Error("destination import approval not verified"); }
        requireGrant(row.actor,row.workspace,"transfer_export"); requireGrant(row.actor,row.workspace,"transfer");
        if (row.expiresAt <= Date.now()) throw new Error("export expired");
        // Only now is there evidence of both grants. Consume synchronously
        // before sending any bytes; rejection of a forged proof doesn't burn
        // the legitimate export capability.
        row.used = true;
        res.set({ "Content-Type":"application/octet-stream", "Content-Length":String(size),
          "X-Transfer-Media-Type":row.kind, "X-Transfer-Sha256":row.sha256, "X-Transfer-Workspace":row.workspace });
        // Descriptor-based bounded chunks, not whole-file/base64 transport.
        async function* chunks() {
          let offset = 0, lastCheck=0;
          while (offset < size) {
            if (row.expiresAt <= Date.now()) throw new Error("export expired");
            if(Date.now()-lastCheck>=250 || offset===0) { requireGrant(row.actor,row.workspace,"transfer_export"); requireGrant(row.actor,row.workspace,"transfer"); lastCheck=Date.now(); }
            const chunk = Buffer.alloc(Math.min(64 * 1024, size-offset));
            const {bytesRead} = await fd.read(chunk,0,chunk.length,offset);
            if (!bytesRead) throw new Error("export changed");
            offset += bytesRead;
            yield chunk.subarray(0,bytesRead);
          }
        }
        await pipeline(Readable.from(chunks()),res);
      });
      console.error(JSON.stringify({ event:"workspace_export", exportId:req.params.id, workspace:row.workspace,
        destinationGateway:row.destinationOrigin, principal:row.actor.name, bytes:row.bytes, sha256:row.sha256, status:"complete" }));
    } catch {
      if (res.headersSent) res.destroy(); else error(res, 409, "export_failed");
    } finally { row.busy = false; copying--; }
  });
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
    const limits = Object.fromEntries([...inbox.accepted].map(kind => [kind, limitFor(inbox, kind)]));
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
    const limit = limitFor(req.inbox, ext);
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
  }, reserveBuffer, express.raw({ limit: rawLimit, inflate: false, type: "application/octet-stream" }), storeUpload);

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
      try { media = await normalizeMedia(kind, req.body, limit, mediaValidatorFor(kind, inbox.rules?.get(kind)?.validate ?? null)); }
      catch (err) {
        if (["png_dimensions", "file_too_large"].includes(err.code)) return error(res, 413, err.code);
        if (["invalid_png", "unsupported_png", "invalid_wav", "invalid_mp4", "invalid_pdf"].includes(err.code)) return error(res, 415, err.code);
        if (err.code === "media_unavailable") return error(res, 503, err.code);
        throw err;
      }
      if (media.length > limit) return error(res, 413, "file_too_large");
      if (mediaInboxOverQuota(inbox, files, media.length)) {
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
      // The manifest carries what the bytes cannot: the file id, the upload
      // date and the original file name the client sent. A workspace that
      // consumes the staged file maps it onto that original name — with the
      // original bytes — so the manifest has to survive the transfer.
      const manifestPath = join(inbox.directory, name + MANIFEST_SUFFIX);
      await writeFile(manifestPath, JSON.stringify({
        fileId: id,
        owner: req.uploadOwner,
        mediaType: kind,
        bytes: media.length,
        sha256: outputHash,
        originalFilename: manifest.originalFilename ?? null,
        uploadedAt: new Date().toISOString(),
      }) + "\n", { mode: 0o600, flag: "wx" });
      let published = false;
      try {
        await link(tmp, join(inbox.directory, name)); // atomic publication; never overwrite
        published = true;
      } catch (error) {
        await unlink(manifestPath).catch(() => {});
        throw error;
      }
      // Finish normal staging cleanup before telling MCP callers the file is ready.
      try { await unlink(tmp); staged = false; } catch { /* finally retries cleanup */ }
      const publishedStat = await lstat(join(inbox.directory, name));
      // The manifest ages with the staged file, so both expire together.
      await utimes(manifestPath, publishedStat.atime, publishedStat.mtime);
      res.status(201).json({
        workspace: req.transferWorkspace, fileId: id, path: INBOX + "/" + name,
        mediaType: kind, bytes: media.length, sha256: outputHash,
        sourceBytes: req.body.length, sourceSha256: sourceHash,
        originalFilename: manifest.originalFilename,
        uploadedAt: publishedStat.mtime.toISOString(),
        expiresAt: publishedStat.mtimeMs + inbox.uploadTTL,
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
  // A manifest whose staged file is gone — the workspace sweep removed the
  // file — is stale bookkeeping and goes with it.
  async function removeOrphanManifests(inbox) {
    let names = [];
    try { names = await readdir(inbox.directory); } catch { return; }
    const staged = new Set(names.filter(name => inbox.uploadPattern.test(name)));
    for (const name of names) {
      if (!inbox.metaPattern.test(name)) continue;
      if (staged.has(name.slice(0, -MANIFEST_SUFFIX.length))) continue;
      try { await unlink(join(inbox.directory, name)); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  const maintainWorkspace = async (runtime) => {
    const inbox = byRoot.get(runtime.root);
    if (!inbox) return enforceQuotas(runtime);
    pruneTransfers();
    if (inbox.busy) return;
    inbox.busy = true;
    try {
      await inventory(inbox, { pruneExpired: true });
      await enforceQuotas(runtime);
      await removeOrphanManifests(inbox);
    } finally {
      inbox.busy = false;
    }
  };
  return { issueUploadTicket, callWorkspaceTransfer, maintainWorkspace, close: async () => {
    tickets.clear(); exports.clear(); transfers.clear();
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
