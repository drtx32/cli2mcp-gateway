import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createOperationQueue } from "../src/runtime/daemon.mjs";
import { renderDaemonPlist, renderDaemonUnit } from "../src/runtime/daemon-control.mjs";
const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/cli2mcp-gateway.cjs", import.meta.url));

test("server daemon help shows the explicit lifecycle and autostart", async () => {
  const r = await exec(process.execPath, [bin, "server", "daemon", "--help"]);
  assert.match(r.stdout, /^Usage: cli2mcp-gateway server daemon /);
  for (const action of ["start", "stop", "restart", "status", "autostart"]) {
    assert.match(r.stdout, new RegExp("^  " + action + " {2,}\\S", "m"));
  }
});

test("managed daemon uses a private socket and supports status/start/restart/stop", {
  skip: process.platform === "win32" || !process.getuid?.(), timeout: 30000,
}, async () => {
  const dir = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "gw-daemon-"));
  const env = { ...process.env, CLI2MCP_RUNTIME_HOME: dir, CLI2MCP_RUNTIME_PORT: "1" };
  const run = async (...args) => JSON.parse((await exec(process.execPath, [bin, "server", "daemon", ...args], { env })).stdout);
  try {
    assert.equal((await run("status")).running, false);
    const started = await run("start");
    assert.equal(started.mode, "private-socket");
    assert.equal((await stat(join(dir, "daemon-control"))).mode & 0o777, 0o700);
    assert.equal((await run("status")).pid, started.pid);
    assert.equal((await run("start")).pid, started.pid);
    const restarted = await run("restart");
    assert.notEqual(restarted.pid, started.pid);
    assert.equal((await run("stop")).running, false);
    assert.equal((await run("status")).running, false);
    await assert.rejects(exec(process.execPath, [bin, "server", "box", "list"], { env }), /managed runtime is stopped/);
  } finally {
    await run("stop").catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("rendered user unit activates only the private runtime and is valid systemd syntax", async () => {
  const text = renderDaemonUnit(process.execPath, bin, "/tmp/a home with % and $");
  assert.match(text, /CLI2MCP_RUNTIME_UNIX=1/);
  assert.match(text, /CLI2MCP_RUNTIME_HOME=\/tmp\/a home with %% and \$\$/);
  assert.match(text, /ExecStart=.* runtime-daemon/);
  assert.match(text, /WantedBy=default.target/);
  assert.doesNotMatch(text, /User=root|box start/);
  assert.throws(() => renderDaemonUnit(process.execPath, bin, "/tmp/cannot\nset extra configuration"), /control character/);
  if (process.platform === "linux") {
    const dir = await mkdtemp(join(tmpdir(), "gw-unit-"));
    const file = join(dir, "cli2mcp-runtime.service");
    try {
      await writeFile(file, text);
      await exec("/usr/bin/systemd-analyze", ["verify", file]).catch(e => {
        if (e.code !== "ENOENT") throw e;
      });
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("LaunchAgent plist uses an escaped argv and private runtime", async () => {
  const text = renderDaemonPlist("/tmp/node & shell", bin, "/tmp/test <work>");
  assert.ok(text.includes("<string>/tmp/node &amp; shell</string>"));
  assert.ok(text.includes("<string>/tmp/test &lt;work&gt;</string>"));
  assert.ok(text.includes("<key>RunAtLoad</key><true/>"));
  assert.ok(text.includes("<key>CLI2MCP_RUNTIME_UNIX</key><string>1</string>"));
  assert.ok(text.includes("<string>runtime-daemon</string>"));
  assert.throws(() => renderDaemonPlist(process.execPath, bin, "/tmp/bad\npath"), /control character/);
  if (process.platform === "darwin") {
    const dir = await mkdtemp(join(tmpdir(), "gw-plist-"));
    try {
      const file = join(dir, "runtime.plist");
      await writeFile(file, text);
      await exec("/usr/bin/plutil", ["-lint", file]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("managed restart recovers the same user's socket after SIGKILL but preserves a live listener or non-socket file", {
  skip: process.platform === "win32" || !process.getuid?.(), timeout: 30000,
}, async () => {
  const dir = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "gw-crash-"));
  const env = { ...process.env, CLI2MCP_RUNTIME_HOME: dir, CLI2MCP_RUNTIME_PORT: "1" };
  const ctl = (...args) => exec(process.execPath, [bin, "server", "daemon", ...args], { env });
  const bare = () => exec(process.execPath, [bin, "runtime-daemon"], { env: { ...env, CLI2MCP_RUNTIME_UNIX: "1" } });
  const sock = join(dir, "daemon-control", "runtime.sock");
  try {
    const first = JSON.parse((await ctl("start")).stdout);
    await assert.rejects(bare(), /already listening/);
    assert.equal(JSON.parse((await ctl("status")).stdout).pid, first.pid);
    process.kill(first.pid, "SIGKILL");
    for (let i = 0; i < 50; i++) {
      if (!JSON.parse((await ctl("status").catch(() => ({ stdout: '{"running":true}' }))).stdout).running) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok((await stat(sock)).isSocket());
    const restarted = JSON.parse((await ctl("start")).stdout);
    assert.notEqual(restarted.pid, first.pid);
    assert.equal(JSON.parse((await ctl("stop")).stdout).running, false);
    await writeFile(sock, "preserve this non-socket");
    await assert.rejects(bare(), /unowned or invalid daemon socket/);
    assert.ok((await stat(sock)).isFile());
  } finally {
    await ctl("stop").catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("daemon shutdown waits for admitted operations and rejects new work", async () => {
  const queue = createOperationQueue();
  const events = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const first = queue.run(async () => { events.push("first"); await blocked; });
  const second = queue.run(() => { events.push("second"); });
  const closed = queue.close().then(() => events.push("snapshot boxes"));
  await assert.rejects(queue.run(() => events.push("must not run")), /shutting down/);
  assert.deepEqual(events, ["first"]);
  release();
  await Promise.all([first, second, closed]);
  assert.deepEqual(events, ["first", "second", "snapshot boxes"]);
});
