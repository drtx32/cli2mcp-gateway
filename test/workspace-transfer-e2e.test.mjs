import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { startGateway, withSession, postJson, projectRoot } from "./_aggregate-helpers.mjs";
import { TRANSFER_PATH } from "../src/workspace-transfer.mjs";

const token = "fixture-mcp-token-only";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+epL8AAAAASUVORK5CYII=", "base64");
async function freePort() {
  const listener = createServer();
  await new Promise(done => listener.listen(0, "127.0.0.1", done));
  const { port } = listener.address();
  await new Promise(done => listener.close(done));
  return port;
}
async function fixture(t, enabled) {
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
    workspace: {path: ./first, max_file_bytes: 128, max_files: 3}
  second:
    adapter: cli
    command: "${command}"
    tool_mode: triple
    workspace: {path: ./second}
transport: {type: http, host: 127.0.0.1, port: ${port}, path: /mcp}
auth: {mode: bearer, token: ${token}}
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

test("installed entry: admin pair, client push, existing MCP consumes the exact PNG, admin revoke", { skip: process.platform === "win32" }, async t => {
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
  const headers = { Authorization: "Bearer " + state.token, "Content-Type": "application/octet-stream" };
  const filesUrl = f.origin + TRANSFER_PATH + "/workspaces/";
  assert.equal((await fetch(filesUrl + "second/files", { method: "POST", headers, body: png })).status, 403);
  assert.equal((await fetch(filesUrl + "first/files", { method: "POST", headers, body: Buffer.alloc(129) })).status, 413);
  assert.equal((await fetch(filesUrl + "first/files", { method: "POST", headers: {
    ...headers, Authorization: "Bearer " + token,
  }, body: png })).status, 401);
  assert.equal((await postJson(f.port, "/mcp", {}, { token: state.token })).status, 401);
  const pushed = JSON.parse((await f.cli("client", "workspace", "push", "first", f.photo)).stdout);
  assert.match(pushed.path, /^gateway-uploads\/.+\.png$/);
  assert.equal(pushed.sha256, createHash("sha256").update(png).digest("hex"));
  assert.deepEqual(await readFile(join(f.dir, "first", pushed.path)), png);
  const reupload = JSON.parse((await f.cli("client", "workspace", "push", "first", f.photo)).stdout);
  assert.notEqual(pushed.path, reupload.path);
  assert.equal(JSON.parse((await f.cli("client", "workspace", "ls", "first")).stdout).files.length, 2);
  await assert.rejects(f.cli("client", "workspace", "push", "first", f.photo), /workspace does not have room/);
  assert.equal(await readFile(existing, "utf8"), "existing workspace material");
  await withSession(f.port, { token }, async ({ listTools, callTool }) => {
    const tools = (await listTools()).tools;
    const tool = tools.find(tool => tool.name.includes("first") && tool.name.endsWith("_workspace"));
    assert.ok(tool, JSON.stringify(tools));
    const got = await callTool(tool.name, { subcommand: "read", path: pushed.path });
    const image = got.result.content.find(part => part.type === "image");
    assert.equal(image?.data, png.toString("base64"), JSON.stringify(got));
  });
  assert.equal(JSON.parse((await f.cli("server", "revoke", clientId)).stdout).revoked, true);
  await assert.rejects(f.cli("client", "list"), /pairing expired or revoked/);
});
