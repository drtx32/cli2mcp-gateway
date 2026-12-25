import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm, rename } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBoxConfig } from "../src/box-config.mjs";
import { checkedCliArgs, loadOperationPolicies } from "../src/operation-policies.mjs";
import { postJson, startGateway, withSession } from "./_aggregate-helpers.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const operation = { path: ["stats", "count"], args: {
  format: { flag: "--format", type: "enum", values: ["json"], required: true },
  limit: { flag: "--limit", type: "integer", min: 1, max: 5 },
} };
const reader = { name: "reader", sha256: hash("reader-fixture"), cli: { fixture: [operation] } };
const browser = { name: "browser", sha256: hash("browser-fixture"), workspace: { fixture: ["list"] } };
const workspace = { name: "upload", sha256: hash("upload-fixture"), workspace: { fixture: ["upload"] } };

test("policy CLI compiler builds approved named options and rejects invalid values", () => {
  assert.deepEqual(checkedCliArgs(operation, { format: "json", limit: 3 }), ["--format", "json", "--limit", "3"]);
  assert.throws(() => checkedCliArgs(operation, { format: "text" }), /invalid value/);
  assert.throws(() => checkedCliArgs(operation, { format: "json", limit: 6 }), /invalid value/);
  assert.throws(() => checkedCliArgs(operation, { limit: 3 }), /required CLI option/);
  assert.throws(() => checkedCliArgs(operation, { format: "json", name: "unknown" }), /authorized named options/);
});

test("policy text options accept multi-line content and keep the control character limits", () => {
  const textOperation = { path: ["config", "put"], args: {
    yaml: { flag: "--yaml", type: "text", max_length: 8192, required: true },
    label: { flag: "--label", type: "string", max_length: 64 },
  } };
  const document = "version: 1\nrequest:\n  url: https://example.com/\n";
  assert.deepEqual(checkedCliArgs(textOperation, { yaml: document }), ["--yaml", document]);
  assert.deepEqual(checkedCliArgs(textOperation, { yaml: document, label: "plain" }), ["--yaml", document, "--label", "plain"]);
  // A text option still rejects the control characters a string option rejects.
  assert.throws(() => checkedCliArgs(textOperation, { yaml: "a\u0000b" }), /invalid value/);
  // A string option keeps rejecting every line break.
  assert.throws(() => checkedCliArgs(textOperation, { yaml: document, label: "two\nlines" }), /invalid value/);
  // The size bound and the option-looking prefix still apply.
  assert.throws(() => checkedCliArgs(textOperation, { yaml: document.repeat(200) }), /invalid value/);
  assert.throws(() => checkedCliArgs(textOperation, { yaml: "- item\n- item" }), /invalid value/);
});

test("policy rejects invalid file permissions, duplicate identities and private legacy YAML", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "operation-policy-validation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "policies.json");
  await writeFile(file, JSON.stringify([reader]), { mode: 0o644 });
  assert.throws(() => loadOperationPolicies(file), /owner-only/);
  await writeFile(join(dir, "duplicate.json"), JSON.stringify([reader, reader]), { mode: 0o600 });
  assert.throws(() => loadOperationPolicies(join(dir, "duplicate.json")), /duplicate/);
  const box = join(dir, "box.yaml");
  await writeFile(box, "auth: { mode: bearer, bearer_policies_file: private.json }");
  assert.throws(() => loadBoxConfig(box), /explicit migration/);
});

async function fixture(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), "operation-scope-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = createServer();
  await new Promise(done => socket.listen(0, "127.0.0.1", done));
  const { port } = socket.address();
  await new Promise(done => socket.close(done));
  const command = join(dir, "demo");
  await writeFile(command, "#!" + process.execPath + "\n" + [
    "const a = process.argv.slice(2);",
    "if (a.includes('--help')) {",
    "  if (a.length === 1) console.log('Usage: demo [command]\\n\\nCommands:\\n  stats  Statistics\\n  status  Status');",
    "  else if (a[0] === 'stats' && a.length === 2) console.log('Usage: demo stats [command]\\n\\nCommands:\\n  count  Returns counters');",
    "  else console.log('Usage: demo count [options]\\n\\nOptions:\\n  --format <v>  Output format');",
    "} else console.log(JSON.stringify({ count: 3, argv: a }));",
  ].join("\n"), { mode: 0o700 });
  const policies = join(dir, "policies.json");
  await writeFile(policies, JSON.stringify([reader, browser, workspace]), { mode: 0o600 });
  const config = join(dir, "box.yaml");
  await writeFile(config, [
    "name: scope-test", "services:", "  fixture:", "    adapter: cli", "    command: " + command,
    "    tool_mode: " + mode, "    workspace: {path: ./media, allow_upload: true}",
    "transport: {type: http, host: 127.0.0.1, port: " + port + ", path: /mcp}",
    "auth: {mode: bearer, token: legacy-shared-fixture, operation_policies_file: ./policies.json}",
    "rate_limit: {rps: 100, burst: 100}",
  ].join("\n"));
  const gateway = await startGateway({ boxPath: config, port });
  t.after(() => gateway.stop());
  await gateway.waitReady();
  return { port, dir, policies };
}

for (const mode of ["normal", "dual", "triple"]) {
  test(`HTTP scoped CLI ${mode}: operation-specific tools and typed execution`, { skip: process.platform === "win32" }, async t => {
    const { port, dir, policies } = await fixture(t, mode);
    await withSession(port, { token: "reader-fixture" }, async ({ listTools, callTool }) => {
      const { tools } = await listTools();
      assert.equal(tools.length, 2);
      const help = tools.find(tool => tool.name.endsWith("_help"));
      const exec = tools.find(tool => tool !== help);
      const listed = await callTool(help.name);
      assert.deepEqual(listed.result.structuredContent.operations.map(op => op.commandPath), [operation.path]);
      const args = mode === "normal"
        ? { format: "json", limit: 3 }
        : { commandPath: operation.path, args: { format: "json", limit: 3 }, responseMode: "structured" };
      const reply = await callTool(exec.name, args);
      assert.equal(reply.result.isError, undefined);
      assert.deepEqual(JSON.parse(reply.result.content[0].text),
        { count: 3, argv: ["stats", "count", "--format", "json", "--limit", "3"] });
      if (mode !== "normal") assert.equal(reply.result.structuredContent.data.count, 3);
    });
    await withSession(port, { token: "browser-fixture" }, async ({ listTools, callTool }) => {
      const { tools } = await listTools();
      if (mode === "dual") { assert.deepEqual(tools, []); return; }
      assert.deepEqual(tools.map(tool => tool.inputSchema.properties.subcommand.enum), [["list"]]);
      const listed = await callTool(tools[0].name, { subcommand: "list" });
      assert.equal(listed.result.isError, undefined);
    });
    await withSession(port, { token: "upload-fixture" }, async ({ listTools, callTool }) => {
      const { tools } = await listTools();
      if (mode === "dual") { assert.deepEqual(tools, []); return; }
      assert.deepEqual(tools.map(tool => tool.inputSchema.properties.subcommand.enum), [["upload"]]);
      const reply = await callTool(tools[0].name, { subcommand: "upload", mediaType: "png" });
      assert.equal(JSON.parse(reply.result.content[0].text).method, "POST");
    });
    const shared = await postJson(port, "/mcp", {}, { token: "legacy-shared-fixture" });
    assert.equal(shared.status, 401);
    const next = join(dir, "next.json");
    await writeFile(next, JSON.stringify([reader]), { mode: 0o600 });
    await rename(next, policies);
    const removed = await postJson(port, "/mcp", {}, { token: "browser-fixture" });
    assert.equal(removed.status, 401);
  });
}
