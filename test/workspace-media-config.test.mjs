import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway, withSession } from "./_aggregate-helpers.mjs";
import { TRANSFER_PATH } from "../src/workspace-transfer.mjs";

const token = "fixture-media-config-token-only";
const xmindBytes = Buffer.from("xmind fixture bytes \u0000\u0001 preserved verbatim", "latin1");
const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "latin1");

async function freePort() {
  const listener = createServer();
  await new Promise(done => listener.listen(0, "127.0.0.1", done));
  const { port } = listener.address();
  await new Promise(done => listener.close(done));
  return port;
}

// Two workspaces in one box with different declarations: the first accepts a
// type the Gateway has never heard of, the second does not accept it at all.
async function fixture(t, { firstTypes, secondTypes, env = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "gw-media-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  const command = join(dir, "fixture");
  const config = join(dir, "box.yaml");
  await writeFile(command, "#!" + process.execPath + "\nconsole.log('Usage: fixture [options]');\n");
  await chmod(command, 0o700);
  const media = (types) => `media_types: {${types.map(type => `${type}: {max_bytes: 4096}`).join(", ")}}`;
  await writeFile(config, `name: fixture
services:
  first:
    adapter: cli
    command: "${command}"
    tool_mode: triple
    workspace: {path: ./first, max_file_bytes: 4096, max_files: 6, allow_upload: true, ${media(firstTypes)}}
  second:
    adapter: cli
    command: "${command}"
    tool_mode: triple
    workspace: {path: ./second, max_file_bytes: 4096, max_files: 6, allow_upload: true, ${media(secondTypes)}}
transport: {type: http, host: 127.0.0.1, port: ${port}, path: /mcp}
auth: {mode: bearer, token: ${token}}
rate_limit: {rps: 100, burst: 100}
`);
  const gateway = await startGateway({
    boxPath: config,
    port,
    env: {
      CLI2MCP_CLIENT_HOME: join(dir, "client"),
      RATE_LIMIT_RPS: "100", RATE_LIMIT_BURST: "100",
      ...env,
    },
  });
  t.after(() => gateway.stop());
  await gateway.waitReady();
  return { dir, port, origin: "http://127.0.0.1:" + port };
}

// The workspace tool of one service inside a multi-service box.
async function workspaceToolName(port, service) {
  return withSession(port, { token }, async ({ listTools }) => {
    const tool = (await listTools()).tools.find(candidate =>
      candidate.name.includes(service) && candidate.name.endsWith("_workspace"));
    assert.ok(tool, "the workspace tool of " + service + " is exposed");
    return tool.name;
  });
}

function uploadCall(port, workspaceTool, mediaType) {
  return withSession(port, { token }, async ({ callTool }) => {
    const reply = await callTool(workspaceTool, { subcommand: "upload", mediaType });
    assert.ok(!reply.result?.isError, JSON.stringify(reply));
    return JSON.parse(reply.result.content[0].text);
  });
}

test("a workspace accepts the media types its own configuration declares", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, { firstTypes: ["xmind", "pdf"], secondTypes: ["txt"] });
  await withSession(f.port, { token }, async ({ listTools }) => {
    const tools = (await listTools()).tools;
    const first = tools.find(tool => tool.name.includes("first") && tool.name.endsWith("_workspace"));
    const second = tools.find(tool => tool.name.includes("second") && tool.name.endsWith("_workspace"));
    // The published type list comes from the box configuration, not from a
    // Gateway-wide enumeration.
    assert.deepEqual(first.inputSchema.properties.mediaType.enum, ["pdf", "xmind"]);
    assert.deepEqual(second.inputSchema.properties.mediaType.enum, ["txt"]);
  });

  const workspaceTool = await workspaceToolName(f.port, "first");
  const ticket = await uploadCall(f.port, workspaceTool, "xmind");
  assert.equal(ticket.mediaType, "xmind");
  assert.equal(ticket.maxBytes, 4096);
  assert.equal(ticket.path, TRANSFER_PATH + "/upload");

  const saved = await (await fetch(f.origin + ticket.path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + ticket.token,
      "Content-Type": "application/octet-stream",
      "X-Upload-Filename": encodeURIComponent("思路导图.xmind"),
    },
    body: xmindBytes,
  })).json();
  assert.equal(saved.mediaType, "xmind");
  assert.equal(saved.originalFilename, "思路导图.xmind");
  assert.equal(saved.bytes, xmindBytes.length);
  // An unknown format is stored byte for byte: no transcoding, no unpacking.
  assert.deepEqual(await readFile(join(f.dir, "first", saved.path)), xmindBytes);
  assert.equal(saved.sourceSha256, createHash("sha256").update(xmindBytes).digest("hex"));
});

test("a workspace refuses a media type it did not declare", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, { firstTypes: ["xmind"], secondTypes: ["txt"] });
  // The second workspace never declared pdf: its ticket cannot be issued...
  const secondTool = await workspaceToolName(f.port, "second");
  const refused = await withSession(f.port, { token }, async ({ callTool }) => {
    const reply = await callTool(secondTool, { subcommand: "upload", mediaType: "pdf" });
    return reply.result?.isError ? reply : null;
  });
  assert.ok(refused, "the upload ticket for an undeclared media type must be refused");

  // ...and the media type of a ticket is bound to the type it was issued
  // for: it cannot be spent on another format.
  const firstTool = await workspaceToolName(f.port, "first");
  const ticket = await uploadCall(f.port, firstTool, "xmind");
  const attempt = await fetch(f.origin + ticket.path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + ticket.token,
      "Content-Type": "application/octet-stream",
      "X-Upload-Filename": encodeURIComponent(" sneaky.pdf"),
    },
    body: pdfBytes,
  });
  assert.equal(attempt.status, 400);
  assert.deepEqual(await attempt.json(), { error: "invalid_upload_filename" });
});

test("the per-type size limit of the workspace configuration is enforced", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, { firstTypes: ["xmind"], secondTypes: ["txt"] });
  const firstTool = await workspaceToolName(f.port, "first");
  const ticket = await uploadCall(f.port, firstTool, "xmind");
  const tooBig = await fetch(f.origin + ticket.path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + ticket.token,
      "Content-Type": "application/octet-stream",
      "X-Upload-Filename": encodeURIComponent("big.xmind"),
    },
    body: Buffer.alloc(4097),
  });
  assert.equal(tooBig.status, 413);
});

test("the staged file keeps a manifest with its original name, id and date", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, { firstTypes: ["xmind"], secondTypes: ["txt"] });
  const firstTool = await workspaceToolName(f.port, "first");
  const ticket = await uploadCall(f.port, firstTool, "xmind");
  const saved = await (await fetch(f.origin + ticket.path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + ticket.token,
      "Content-Type": "application/octet-stream",
      "X-Upload-Filename": encodeURIComponent("周报.xmind"),
    },
    body: xmindBytes,
  })).json();

  const staged = join(f.dir, "first", "gateway-uploads");
  const names = await readdir(staged);
  assert.equal(names.length, 2, "the staged file and its manifest");
  const manifestName = names.find(name => name.endsWith(".meta"));
  assert.ok(manifestName, "the manifest is stored next to the staged file");
  const manifest = JSON.parse(await readFile(join(staged, manifestName), "utf8"));
  assert.equal(manifest.fileId, saved.fileId);
  assert.equal(manifest.mediaType, "xmind");
  assert.equal(manifest.originalFilename, "周报.xmind");
  assert.equal(manifest.sha256, saved.sha256);
  assert.equal(manifest.bytes, xmindBytes.length);
  assert.ok(Date.parse(manifest.uploadedAt) > 0, "the manifest carries the upload date");
});

test("a box that declares no media types keeps the legacy png-only behaviour", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "gw-media-legacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  const command = join(dir, "fixture");
  const config = join(dir, "box.yaml");
  await writeFile(command, "#!" + process.execPath + "\nconsole.log('Usage: fixture [options]');\n");
  await chmod(command, 0o700);
  await writeFile(config, `name: fixture
services:
  first:
    adapter: cli
    command: "${command}"
    tool_mode: triple
    workspace: {path: ./first, max_file_bytes: 4096, max_files: 6, allow_upload: true}
transport: {type: http, host: 127.0.0.1, port: ${port}, path: /mcp}
auth: {mode: bearer, token: ${token}}
rate_limit: {rps: 100, burst: 100}
`);
  const gateway = await startGateway({
    boxPath: config,
    port,
    env: {
      CLI2MCP_CLIENT_HOME: join(dir, "client"),
      RATE_LIMIT_RPS: "100", RATE_LIMIT_BURST: "100",
      CLI2MCP_TRANSFER_MEDIA: JSON.stringify({ first: ["wav"] }),
    },
  });
  t.after(() => gateway.stop());
  await gateway.waitReady();

  // The deprecated env allowlist still works for boxes that declare nothing.
  await withSession(port, { token }, async ({ listTools }) => {
    const tool = (await listTools()).tools.find(candidate => candidate.name.endsWith("_workspace"));
    assert.deepEqual(tool.inputSchema.properties.mediaType.enum, ["wav"]);
  });
});

test("the box configuration wins over the deprecated env allowlist", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, {
    firstTypes: ["xmind"],
    secondTypes: ["txt"],
    env: { CLI2MCP_TRANSFER_MEDIA: JSON.stringify({ first: ["png"], second: ["png"] }) },
  });
  await withSession(f.port, { token }, async ({ listTools }) => {
    const tools = (await listTools()).tools;
    const first = tools.find(tool => tool.name.includes("first") && tool.name.endsWith("_workspace"));
    const second = tools.find(tool => tool.name.includes("second") && tool.name.endsWith("_workspace"));
    // One registration place: the box configuration.
    assert.deepEqual(first.inputSchema.properties.mediaType.enum, ["xmind"]);
    assert.deepEqual(second.inputSchema.properties.mediaType.enum, ["txt"]);
  });
});
