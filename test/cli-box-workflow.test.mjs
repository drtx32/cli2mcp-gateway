import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import YAML from "yaml";
import { getJson, withSession, projectRoot, postJson } from "./_aggregate-helpers.mjs";

const launcher = resolve(projectRoot, "bin/cli2mcp-gateway.cjs");
const serverEntry = resolve(projectRoot, "src/server.mjs");
const fixture = resolve(projectRoot, "test-fixtures/stub-mcp-server.mjs");
const exec = promisify(execFile);
const token = "fixture-cli-box-bearer-token";
async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
  return port;
}

test("public config check is offline and does not print credential-bearing fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-cli-check-"));
  try {
    const config = join(dir, "box.yaml");
    await writeFile(config, YAML.stringify({
      name: "test-config",
      transport: { type: "http", host: "127.0.0.1", port: 31911 },
      services: { fixture: { adapter: "mcp-http", url: "http://127.0.0.1:9/mcp?secret=DO_NOT_PRINT" } },
    }));
    const run = (...args) => exec(process.execPath, [launcher, ...args], { cwd: dir, timeout: 5000 });
    const result = await run("server", "config", "check", "--config-file", config);
    assert.match(result.stdout, /ok: 1 services, http transport/);
    assert.doesNotMatch(result.stdout, /DO_NOT_PRINT/);
    const legacy = await run("config", "check", "--config", config);
    assert.equal(legacy.stdout, result.stdout);
    await assert.rejects(run("config", "check", "--config", config, "--config-file", config), /specify --config-file only once/);
    await assert.rejects(run("serve", "--http", "--stdio"), /Cannot use both/);
    await writeFile(config, "services: [DO_NOT_PRINT\n");
    await assert.rejects(run("config", "check", "--config-file", config), error => {
      assert.match(error.stderr, /invalid YAML/);
      assert.doesNotMatch(error.stderr, /DO_NOT_PRINT/);
      return true;
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("one file: legacy foreground and public box up preserve MCP and reuse an instance", { timeout: 55000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-cli-box-"));
  const state = join(dir, "state");
  await mkdir(state);
  const gatewayPort = await freePort();
  let runtimePort = await freePort();
  while (runtimePort === gatewayPort) runtimePort = await freePort();
  const env = { ...process.env, CLI2MCP_RUNTIME_HOME: state, CLI2MCP_RUNTIME_PORT: String(runtimePort) };
  const box = join(dir, "box.yaml");
  const run = (...args) => exec(process.execPath, [launcher, ...args], { cwd: dir, env, timeout: 20000 });
  const runJson = async (...args) => JSON.parse((await run(...args)).stdout);
  const waitForReady = async () => {
    for (let i = 0; i < 80; i++) {
      if ((await getJson(gatewayPort, "/health").catch(() => null))?.status === 200) return;
      await new Promise(ok => setTimeout(ok, 100));
    }
    assert.fail("test gateway did not report ready");
  };
  const readTools = () => withSession(gatewayPort, { token }, async client => ({
    catalog: await client.listTools(),
    echoed: (await client.callTool("fixture__echo", { text: "synthetic verification" })).result,
  }));
  const stop = async child => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    child.kill();
    const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
    try { await done; } finally { clearTimeout(timer); }
  };
  await writeFile(box, YAML.stringify({
    name: "test-box",
    transport: { type: "http", host: "127.0.0.1", port: gatewayPort },
    auth: { mode: "bearer", token },
    services: { fixture: { adapter: "mcp-stdio", command: process.execPath, args: [fixture] } },
  }));
  let foreground;
  try {
    foreground = spawn(process.execPath, [serverEntry, "serve", "--config", box], { cwd: dir, env, stdio: "ignore" });
    await waitForReady();
    const baseline = await readTools();
    assert.ok(baseline.catalog.tools.some(tool => tool.name === "fixture__echo"));
    assert.match(JSON.stringify(baseline.echoed), /synthetic verification/);
    await stop(foreground);
    const first = await runJson("server", "box", "up", "--config-file", "box.yaml");
    const second = await runJson("box", "up", "--config", "./box.yaml");
    assert.deepEqual(await runJson("server", "box", "list"), await runJson("box", "list"));
    assert.equal(first.id, second.id);
    assert.equal(first.pid, second.pid);
    assert.equal(first.name, "test-box");
    assert.equal(first.status, "running");
    assert.deepEqual(await readTools(), baseline);
    assert.ok([401, 403].includes((await postJson(gatewayPort, "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" })).status));
    assert.equal((await runJson("box", "list")).length, 1);
    assert.equal((await runJson("list"))[0].id, first.id);
    assert.ok((await run("server", "box", "logs", "test-box")).stdout.trim());
    const conflict = join(dir, "other.yaml");
    await writeFile(conflict, await readFile(box));
    await assert.rejects(run("box", "up", "--config-file", conflict), /already belongs to a different configuration/);
    const bad = join(dir, "bad.yaml");
    await writeFile(bad, "services: []\n");
    await assert.rejects(run("box", "up", "--config-file", bad), /failed validation/);
    assert.equal((await runJson("box", "list")).length, 1);
    await run("server", "box", "stop", "test-box");
  } finally {
    await stop(foreground);
    const daemon = Number(await readFile(join(state, "runtime.pid"), "utf8").catch(() => ""));
    if (daemon > 1) {
      try { process.kill(daemon, "SIGTERM"); } catch {}
      if (process.platform !== "win32") for (let i = 0; i < 55; i++) {
        try { process.kill(daemon, 0); } catch { break; }
        await new Promise(ok => setTimeout(ok, 100));
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("box up does not duplicate a legacy instance registered under another name", { timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-cli-legacy-box-"));
  const state = join(dir, "state");
  const box = join(dir, "box.yaml");
  const alias = join(dir, "alias.yaml");
  const gatewayPort = await freePort();
  let runtimePort = await freePort();
  while (runtimePort === gatewayPort) runtimePort = await freePort();
  const env = { ...process.env, CLI2MCP_RUNTIME_HOME: state, CLI2MCP_RUNTIME_PORT: String(runtimePort) };
  const run = (...args) => exec(process.execPath, [launcher, ...args], { cwd: dir, env, timeout: 20000 });
  const runJson = async (...args) => JSON.parse((await run(...args)).stdout);
  try {
    await writeFile(box, YAML.stringify({
      name: "file-box",
      transport: { type: "http", host: "127.0.0.1", port: gatewayPort },
      auth: { mode: "bearer", token },
      services: { fixture: { adapter: "mcp-stdio", command: process.execPath, args: [fixture] } },
    }));
    if (process.platform !== "win32") await symlink(box, alias);
    const legacy = await runJson("create", "--name", "legacy-box", "--config", box, "--start");
    assert.equal(legacy.status, "running");
    const result = await run("box", "up", "--config-file", box).then(
      ({stdout}) => ({stdout}), ({stderr, code}) => ({stderr, code}),
    );
    const boxes = await runJson("box", "list");
    assert.deepEqual(boxes.map(({id, name, pid}) => ({id, name, pid})),
      [{id: legacy.id, name: "legacy-box", pid: legacy.pid}]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /already registered as "legacy-box"/);
    assert.ok(result.stderr.includes("cli2mcp-gateway rename " + legacy.id + " <YAML name>"));
    if (process.platform !== "win32") {
      await assert.rejects(run("box", "up", "--config-file", alias), /already registered as "legacy-box"/);
    }
    await run("rename", legacy.id, "file-box");
    const adopted = await runJson("box", "up", "--config-file", box);
    assert.equal(adopted.id, legacy.id);
    assert.equal(adopted.pid, legacy.pid);
    assert.equal((await runJson("box", "list")).length, 1);
    await run("box", "stop", "file-box");
  } finally {
    const daemon = Number(await readFile(join(state, "runtime.pid"), "utf8").catch(() => ""));
    if (daemon > 1) {
      try { process.kill(daemon, "SIGTERM"); } catch {}
      if (process.platform !== "win32") for (let i = 0; i < 55; i++) {
        try { process.kill(daemon, 0); } catch { break; }
        await new Promise(ok => setTimeout(ok, 100));
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
