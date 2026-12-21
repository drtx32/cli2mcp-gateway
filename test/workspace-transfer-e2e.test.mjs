import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { chmod, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { startGateway, withSession, postJson, projectRoot } from "./_aggregate-helpers.mjs";
import { fixturePng, pngChunk } from "../test-fixtures/workspace-png.mjs";
import { canonicalizeWorkspacePng } from "../src/workspace-png.mjs";
import { TRANSFER_PATH } from "../src/workspace-transfer.mjs";

const token = "fixture-mcp-token-only";
const png = fixturePng({ extra: [pngChunk("tEXt", Buffer.from("Comment\0test marker"))] });
const storedPng = canonicalizeWorkspacePng(png);
async function freePort() {
  const listener = createServer();
  await new Promise(done => listener.listen(0, "127.0.0.1", done));
  const { port } = listener.address();
  await new Promise(done => listener.close(done));
  return port;
}
async function fixture(t, enabled, { maxListEntries, allowUpload } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "gw-xfer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  const command = join(dir, "fixture");
  const config = join(dir, "box.yaml");
  const socket = join(dir, "admin.sock");
  const credentials = join(dir, "client");
  const photo = join(dir, "封面.png");
  await writeFile(command, "#!" + process.execPath + "\nconsole.log('Usage: fixture [options]');\n");
  await chmod(command, 0o700);
  await writeFile(photo, png);
  await writeFile(config, `name: fixture
services:
  first:
    adapter: cli
    command: "${command}"
    tool_mode: triple
    workspace: {path: ./first, max_file_bytes: 128, max_files: 3${allowUpload ? ", allow_upload: true" : ""}${maxListEntries ? `, max_list_entries: ${maxListEntries}` : ""}}
  second:
    adapter: cli
    command: "${command}"
    tool_mode: triple
    workspace: {path: ./second}
transport: {type: http, host: 127.0.0.1, port: ${port}, path: /mcp}
auth: {mode: bearer, token: ${token}}
rate_limit: {rps: 100, burst: 100}
`);
  const env = {
    CLI2MCP_TRANSFER_WORKSPACES: enabled ? "first,second" : "",
    CLI2MCP_TRANSFER_SOCKET: socket, CLI2MCP_CLIENT_HOME: credentials,
    RATE_LIMIT_RPS: "100", RATE_LIMIT_BURST: "100",
  };
  const gateway = await startGateway({ boxPath: config, port, env });
  t.after(() => gateway.stop());
  await gateway.waitReady();
  const cli = (...args) => execa(process.execPath, [join(projectRoot, "bin", "cli2mcp-gateway.cjs"), ...args], { env });
  const origin = "http://127.0.0.1:" + port;
  return { dir, port, cli, origin, socket, photo, credentials, env };
}

test("legacy serve is unchanged by default; new client degrades clearly", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, false);
  await assert.rejects(lstat(f.socket), { code: "ENOENT" });
  await assert.rejects(execa(process.execPath, [join(projectRoot, "bin", "cli2mcp-gateway.cjs"),
    "client", "pair", f.origin], { env: f.env, input: "12345678\n" }), /does not support workspace transfer/);
  await withSession(f.port, { token }, async ({ listTools }) => {
    assert.ok((await listTools()).tools.some(tool => tool.name.endsWith("_workspace")));
  });
});

test("installed entry: admin pair, client push, existing MCP consumes the normalized PNG, admin revoke", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, true);
  const existing = join(f.dir, "first", "keep.txt");
  await writeFile(existing, "existing workspace material");
  const { stdout } = await f.cli("server", "pair", "--workspace", "first");
  const { code } = JSON.parse(stdout);
  assert.match(code, /^\d{8}$/);
  const entry = join(projectRoot, "bin", "cli2mcp-gateway.cjs");
  const pair = () => execa(process.execPath, [entry, "client", "pair", f.origin], { env: f.env, input: code + "\n" });
  const { clientId } = JSON.parse((await pair()).stdout);
  await assert.rejects(pair(), /invalid or expired pairing code/);
  assert.deepEqual(JSON.parse((await f.cli("client", "list")).stdout).workspaces, ["first"]);
  const clientStatePath = join(f.credentials, "pairing.json");
  assert.equal((await lstat(clientStatePath)).mode & 0o777, 0o600);
  const state = JSON.parse(await readFile(clientStatePath, "utf8"));
  const hash = body => createHash("sha256").update(body).digest("hex");
  const headers = (body, options = {}) => ({
    Authorization: "Bearer " + (options.token ?? state.token),
    "Content-Type": "application/octet-stream",
    "X-Upload-Id": options.id ?? randomUUID(),
    "X-Upload-Bytes": String(options.bytes ?? body.length),
    "X-Upload-Sha256": options.sha ?? hash(body),
  });
  const filesUrl = f.origin + TRANSFER_PATH + "/workspaces/";
  const postFile = async (workspace, ext, body, options) => {
    const res = await fetch(filesUrl + workspace + "/files?ext=" + ext, { method: "POST", headers: headers(body, options), body });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await postFile("second", ".png", png)).status, 403);
  assert.equal((await postFile("first", ".png", Buffer.alloc(129))).status, 413);
  assert.equal((await postFile("first", ".png", png, { token })).status, 401);
  assert.equal((await postJson(f.port, "/mcp", {}, { token: state.token })).status, 401);
  for (const [ext, body] of [
    [".sh", Buffer.from("text file")],
    [".mp4", Buffer.from("not enabled in first")],
    [".png", Buffer.from("not a PNG")],
    [".png", Buffer.concat([png, Buffer.from("trailing bytes")])],
  ]) assert.equal((await postFile("first", ext, body)).status, 415);
  assert.equal((await postFile("first", ".png", png, { sha: "0".repeat(64) })).body.error, "upload_integrity");
  assert.equal((await postFile("first", ".png", png, { bytes: png.length + 1 })).body.error, "upload_integrity");
  const interrupted = randomUUID();
  await new Promise(resolve => {
    const wire = request(filesUrl + "first/files?ext=.png", {
      method: "POST", headers: { ...headers(png, { id: interrupted }), "Content-Length": png.length },
    });
    wire.on("error", resolve);
    wire.write(png.subarray(0, 12), () => wire.destroy());
  });
  assert.equal(JSON.parse((await f.cli("client", "workspace", "ls", "first")).stdout).files.length, 0);
  const wrongType = join(f.dir, "test.txt");
  await writeFile(wrongType, "visible text");
  await assert.rejects(f.cli("client", "workspace", "push", "first", wrongType), /file type is not allowed/);
  const pushed = JSON.parse((await f.cli("client", "workspace", "push", "first", f.photo)).stdout);
  assert.equal(pushed.originalFilename, "封面.png");
  assert.match(pushed.path, /^gateway-uploads\/.+\.png$/);
  assert.equal(pushed.sourceSha256, createHash("sha256").update(png).digest("hex"));
  assert.equal(pushed.sha256, createHash("sha256").update(storedPng).digest("hex"));
  const stored = join(f.dir, "first", pushed.path);
  assert.deepEqual(await readFile(stored), storedPng);
  assert.equal((await lstat(stored)).mode & 0o777, 0o600);
  const reupload = JSON.parse((await f.cli("client", "workspace", "push", "first", f.photo)).stdout);
  assert.notEqual(pushed.path, reupload.path);
  assert.equal((await postFile("first", ".png", png, { id: pushed.fileId })).status, 409);
  assert.equal(JSON.parse((await f.cli("client", "workspace", "ls", "first")).stdout).files.length, 2);
  await assert.rejects(f.cli("client", "workspace", "push", "first", f.photo), /workspace does not have room/);
  assert.equal(await readFile(existing, "utf8"), "existing workspace material");
  await withSession(f.port, { token }, async ({ listTools, callTool }) => {
    const tools = (await listTools()).tools;
    const tool = tools.find(tool => tool.name.includes("first") && tool.name.endsWith("_workspace"));
    assert.ok(tool, JSON.stringify(tools));
    const got = await callTool(tool.name, { subcommand: "read", path: pushed.path });
    const image = got.result.content.find(part => part.type === "image");
    assert.equal(image?.data, storedPng.toString("base64"), JSON.stringify(got));
  });
  assert.equal(JSON.parse((await f.cli("server", "revoke", clientId)).stdout).revoked, true);
  await assert.rejects(f.cli("client", "list"), /pairing expired or revoked/);
});

test("upload-ID lookup reconciles uploads beyond max_list_entries", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, true, { maxListEntries: 1 });
  const { stdout } = await f.cli("server", "pair", "--workspace", "first");
  const { code } = JSON.parse(stdout);
  const entry = join(projectRoot, "bin", "cli2mcp-gateway.cjs");
  await execa(process.execPath, [entry, "client", "pair", f.origin], { env: f.env, input: code + "\n" });
  const first = JSON.parse((await f.cli("client", "workspace", "push", "first", f.photo)).stdout);
  const second = JSON.parse((await f.cli("client", "workspace", "push", "first", f.photo)).stdout);
  const pushed = [first, second];
  const listing = JSON.parse((await f.cli("client", "workspace", "ls", "first")).stdout);
  assert.equal(listing.files.length, 1);
  const omitted = pushed.find(upload => !listing.files.some(file => file.fileId === upload.fileId));
  assert.ok(omitted, "expected one upload to be omitted by max_list_entries");
  for (const upload of pushed) {
    const found = JSON.parse((await f.cli("client", "workspace", "ls", "first", "--upload-id", upload.fileId)).stdout);
    assert.equal(found.files.length, 1);
    assert.deepEqual(found.files[0], {
      path: upload.path, fileId: upload.fileId, mediaType: upload.mediaType,
      bytes: upload.bytes, expiresAt: upload.expiresAt,
    });
    assert.equal(await readFile(join(f.dir, "first", upload.path)).then(body => createHash("sha256").update(body).digest("hex")), upload.sha256);
  }
  const unknown = JSON.parse((await f.cli("client", "workspace", "ls", "first", "--upload-id", randomUUID())).stdout);
  assert.deepEqual(unknown.files, []);
  await assert.rejects(f.cli("client", "workspace", "ls", "first", "--upload-id", "not-an-id"), /enter a valid upload ID/);
  const state = JSON.parse(await readFile(join(f.credentials, "pairing.json"), "utf8"));
  const filesUrl = f.origin + TRANSFER_PATH + "/workspaces/first/files?uploadId=";
  const invalid = await fetch(filesUrl + "not-an-id", { headers: { Authorization: "Bearer " + state.token } });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "invalid_upload_id" });
  const unauthenticated = await fetch(filesUrl + first.fileId);
  assert.equal(unauthenticated.status, 401);
});

test("one-use workspace tickets accept raw uploads without a paired client", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, false, { allowUpload: true });
  await assert.rejects(lstat(f.socket), { code: "ENOENT" });
  const viaWorkspace = async (fn) => withSession(f.port, { token }, async ({ listTools, callTool }) => {
    const specs = (await listTools()).tools.filter(tool => tool.name.endsWith("_workspace"));
    const first = specs.find(tool => tool.name.includes("first"));
    const second = specs.find(tool => tool.name.includes("second"));
    return fn(first, second, callTool);
  });
  await viaWorkspace(async (first, second, callTool) => {
    assert.ok(first.inputSchema.properties.subcommand.enum.includes("upload"));
    assert.ok(!second.inputSchema.properties.subcommand.enum.includes("upload"));
    const denied = await callTool(second.name, { subcommand: "upload", mediaType: "png" });
    assert.equal(denied.result.isError, true);
    const wrongType = await callTool(first.name, { subcommand: "upload", mediaType: "wav" });
    assert.equal(wrongType.result.isError, true);
    const wrongScope = await callTool(first.name, { subcommand: "upload", mediaType: "png", workspace: "second" });
    assert.equal(wrongScope.result.isError, true);
  });
  const issue = () => viaWorkspace(async (first, _second, callTool) => {
    const reply = await callTool(first.name, { subcommand: "upload", mediaType: "png" });
    assert.ok(!reply.result?.isError, JSON.stringify(reply));
    return JSON.parse(reply.result.content[0].text);
  });
  const send = (ticket, body, extra = {}) => fetch(f.origin + TRANSFER_PATH + "/upload", {
    method: "POST", headers: { Authorization: "Bearer " + ticket, "Content-Type": "application/octet-stream", ...extra }, body,
  });
  const ticket = await issue();
  assert.equal(ticket.path, TRANSFER_PATH + "/upload");
  assert.equal(ticket.url, f.origin + ticket.path);
  assert.equal(ticket.maxBytes, 128);
  assert.ok(ticket.expiresAt > Date.now() && ticket.expiresAt <= Date.now() + 300_000);
  assert.equal((await send(token, png)).status, 401);
  assert.equal((await postJson(f.port, "/mcp", {}, { token: ticket.token })).status, 401);
  assert.equal((await fetch(f.origin + TRANSFER_PATH + "/workspaces", {
    headers: { Authorization: "Bearer " + ticket.token },
  })).status, 401);
  assert.equal((await fetch(f.origin + TRANSFER_PATH + "/workspaces/second/files?ext=.png", {
    method: "POST", headers: { Authorization: "Bearer " + ticket.token, "Content-Type": "application/octet-stream" }, body: png,
  })).status, 401);

  const wrongHash = await issue();
  assert.equal((await send(wrongHash.token, png, { "X-Upload-Sha256": "0".repeat(64) })).status, 400);
  assert.equal((await send(wrongHash.token, png)).status, 401);

  const badImage = await issue();
  assert.equal((await send(badImage.token, Buffer.from("invalid image"))).status, 415);
  assert.equal((await send(badImage.token, png)).status, 401);

  const tooBig = await issue();
  assert.equal((await send(tooBig.token, Buffer.alloc(129))).status, 413);
  assert.deepEqual(await readdir(join(f.dir, "first", "gateway-uploads")), []);

  for (const name of ["%2Fcover.png", "folder%5Ccover.png", "a%0Ab.png", "cover.jpg", "%GG", "a".repeat(252) + ".png"]) {
    const rejected = await send(ticket.token, png, { "X-Upload-Filename": name });
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { error: "invalid_upload_filename" });
  }
  const originalFilename = "算力 封面.png";
  const filenameHeader = { "X-Upload-Filename": encodeURIComponent(originalFilename) };
  const outcomes = await Promise.all([send(ticket.token, png, filenameHeader), send(ticket.token, png, filenameHeader)]);
  assert.deepEqual(outcomes.map(res => res.status).sort(), [201, 401]);
  const saved = await outcomes.find(res => res.status === 201).json();
  assert.equal(saved.workspace, "first");
  assert.equal(saved.originalFilename, originalFilename);
  assert.match(saved.path, /^gateway-uploads\/[a-f0-9-]{36}--[a-f0-9-]{36}\.png$/);
  assert.equal(saved.sourceSha256, createHash("sha256").update(png).digest("hex"));
  assert.deepEqual(await readFile(join(f.dir, "first", saved.path)), storedPng);
  assert.equal((await lstat(join(f.dir, "first", saved.path))).mode & 0o777, 0o600);
  await assert.rejects(lstat(join(f.dir, "second", "gateway-uploads")), { code: "ENOENT" });

  const chunked = await issue();
  const response = await new Promise((resolve, reject) => {
    const wire = request(f.origin + chunked.path, { method: "POST", headers: {
      Authorization: "Bearer " + chunked.token, "Content-Type": "application/octet-stream",
    } }, res => { res.resume(); res.once("end", () => resolve(res.statusCode)); });
    wire.once("error", reject);
    wire.write(png.subarray(0, 10));
    wire.end(png.subarray(10));
  });
  assert.equal(response, 201);

  await withSession(f.port, { token }, async ({ listTools, callTool }) => {
    const tool = (await listTools()).tools.find(tool => tool.name.includes("first") && tool.name.endsWith("_workspace"));
    const got = await callTool(tool.name, { subcommand: "read", path: saved.path });
    assert.ok(got.result && !got.result.isError, JSON.stringify(got));
    const image = got.result.content.find(part => part.type === "image");
    assert.equal(image.data, storedPng.toString("base64"));
  });
});
