import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { chmod, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway, withSession } from "./_aggregate-helpers.mjs";
import { TRANSFER_PATH } from "../src/workspace-transfer.mjs";

const token = "fixture-pdf-token-only";
const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "latin1");

async function freePort() {
  const listener = createServer();
  await new Promise(done => listener.listen(0, "127.0.0.1", done));
  const { port } = listener.address();
  await new Promise(done => listener.close(done));
  return port;
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "gw-pdf-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  const command = join(dir, "fixture");
  const config = join(dir, "box.yaml");
  await writeFile(command, "#!" + process.execPath + "\nconsole.log('Usage: fixture [options]');\n");
  await chmod(command, 0o700);
  // PDF is admitted by this workspace's own configuration — the Gateway has
  // no built-in list of formats.
  await writeFile(config, `name: fixture
services:
  first:
    adapter: cli
    command: "${command}"
    tool_mode: triple
    workspace: {path: ./first, max_file_bytes: 4096, max_files: 3, allow_upload: true, media_types: {pdf: {max_bytes: 4096, validate: pdf}}}
transport: {type: http, host: 127.0.0.1, port: ${port}, path: /mcp}
auth: {mode: bearer, token: ${token}}
rate_limit: {rps: 100, burst: 100}
`);
  const env = {
    CLI2MCP_TRANSFER_WORKSPACES: "first",
    CLI2MCP_TRANSFER_SOCKET: join(dir, "admin.sock"),
    CLI2MCP_CLIENT_HOME: join(dir, "client"),
    RATE_LIMIT_RPS: "100", RATE_LIMIT_BURST: "100",
  };
  const gateway = await startGateway({ boxPath: config, port, env });
  t.after(() => gateway.stop());
  await gateway.waitReady();
  return { dir, port, origin: "http://127.0.0.1:" + port };
}

test("a pdf can be staged through the one-use upload ticket", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  // A ticket is one use: every attempt takes a fresh one.
  const issue = () => withSession(f.port, { token }, async ({ listTools, callTool }) => {
    const tool = (await listTools()).tools.find(candidate => candidate.name.endsWith("_workspace"));
    assert.ok(tool.inputSchema.properties.subcommand.enum.includes("upload"));
    assert.deepEqual(tool.inputSchema.properties.mediaType.enum, ["pdf"]);
    const reply = await callTool(tool.name, { subcommand: "upload", mediaType: "pdf" });
    assert.ok(!reply.result?.isError, JSON.stringify(reply));
    return JSON.parse(reply.result.content[0].text);
  });
  const ticket = await issue();
  assert.equal(ticket.mediaType, "pdf");
  assert.equal(ticket.maxBytes, 4096);
  assert.equal(ticket.path, TRANSFER_PATH + "/upload");

  const send = (one, body, headers = {}) => fetch(f.origin + one.path, {
    method: "POST",
    headers: { Authorization: "Bearer " + one.token, "Content-Type": "application/octet-stream", ...headers },
    body,
  });

  const notAPdf = await send(await issue(), Buffer.from("this is not a pdf"));
  assert.equal(notAPdf.status, 415);
  assert.deepEqual(await notAPdf.json(), { error: "invalid_pdf" });

  const saved = await (await send(await issue(), pdf, { "X-Upload-Filename": encodeURIComponent("算力周报.pdf") })).json();
  assert.equal(saved.mediaType, "pdf");
  assert.equal(saved.originalFilename, "算力周报.pdf");
  assert.match(saved.path, /^gateway-uploads\/[a-f0-9-]{36}--[a-f0-9-]{36}\.pdf$/);
  assert.equal(saved.sourceSha256, createHash("sha256").update(pdf).digest("hex"));
  assert.deepEqual(await readFile(join(f.dir, "first", saved.path)), pdf);
  assert.equal((await lstat(join(f.dir, "first", saved.path))).mode & 0o777, 0o600);

  // The staged pdf has to be visible to the inbox inventory, together with
  // the manifest that keeps its original name, id and upload date.
  const names = await readdir(join(f.dir, "first", "gateway-uploads"));
  assert.equal(names.length, 2);
  assert.ok(names.some(name => name.endsWith(".pdf")));
  const manifestName = names.find(name => name.endsWith(".meta"));
  assert.ok(manifestName);
  const manifest = JSON.parse(await readFile(join(f.dir, "first", "gateway-uploads", manifestName), "utf8"));
  assert.equal(manifest.fileId, saved.fileId);
  assert.equal(manifest.mediaType, "pdf");
  assert.equal(manifest.originalFilename, "算力周报.pdf");
  assert.equal(manifest.sha256, saved.sha256);
  assert.ok(Date.parse(manifest.uploadedAt) > 0);

  const tooBigTicket = await issue();
  const tooBig = await (await send(tooBigTicket, Buffer.alloc(4097))).status;
  assert.equal(tooBig, 413);
});
