import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { renderDaemonPlist, renderDaemonUnit } from "../src/runtime/daemon-control.mjs";
const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/cli2mcp-gateway.cjs", import.meta.url));

test("server daemon help shows the explicit lifecycle and autostart", async () => {
  const r = await exec(process.execPath, [bin, "server", "daemon", "--help"]);
  assert.match(r.stdout, /start\|stop\|restart\|status/);
  assert.match(r.stdout, /autostart enable\|disable\|status/);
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
