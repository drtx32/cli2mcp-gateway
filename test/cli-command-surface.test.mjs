import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const run = promisify(execFile);
const entry = fileURLToPath(new URL("../bin/cli2mcp-gateway.cjs", import.meta.url));
const cli = async (...args) => (await run(process.execPath, [entry, ...args])).stdout;

function commandNames(help) {
  const commandRows = help.split("Commands:\n")[1]?.split("\n\n")[0] ?? "";
  return [...commandRows.matchAll(/^  (\w+) {2,}\S/gm)].map(match => match[1]);
}

test("top-level help only advertises server and client", async () => {
  for (const args of [[], ["--help"], ["-h"]]) {
    const help = await cli(...args);
    assert.match(help, /^Usage: cli2mcp-gateway \[OPTIONS\] COMMAND \[ARGS\]\.\.\./);
    assert.deepEqual(commandNames(help), ["server", "client"]);
    assert.match(help, /^Options:\n  -h, --help/m);
  }
});

test("server and client group help explain one command per row; invoked legacy aliases still work", async () => {
  const help = await cli("server", "--help");
  assert.deepEqual(commandNames(help), ["serve", "box", "daemon", "config", "pair", "revoke"]);
  assert.deepEqual(commandNames(await cli("client", "--help")), ["pair", "list", "workspace"]);
  for (const mode of ["box", "config"]) {
    assert.match(await cli("server", mode, "--help"), new RegExp("^Usage: cli2mcp-gateway server " + mode + "\\b"));
    assert.match(await cli(mode, "--help"), new RegExp("^Usage: cli2mcp-gateway " + mode + "\\b"));
  }
  assert.equal(await cli("server", "serve", "--help"), await cli("serve", "--help"));
});

test("legacy rename help documents its positional name", async () => {
  const help = await cli("rename", "--help");
  assert.match(help, /^Usage: cli2mcp-gateway rename <id> <name>$/m);
  assert.match(help, /^  cli2mcp-gateway rename box-id renamed$/m);
  assert.doesNotMatch(help, /--name/);
});

test("nested and explicit legacy help are side-effect free, even with real-looking arguments", async t => {
  const home = await mkdtemp(join(tmpdir(), "gw-cli-help-"));
  const stateRoot = join(home, "runtime");
  const clientRoot = join(home, "client");
  let connections = 0;
  // An isolated runtime address both catches unwanted calls and prevents a
  // broken help path from trying to start a daemon if it probes runtime status.
  const runtime = createServer(socket => {
    connections++;
    socket.once("data", () => socket.end('{"id":1,"result":[]}\n'));
  });
  t.after(async () => {
    try { await new Promise(resolve => runtime.close(resolve)); }
    finally { await rm(home, { recursive: true, force: true }); }
  });
  await new Promise((resolve, reject) => {
    runtime.once("error", reject);
    runtime.listen(0, "127.0.0.1", resolve);
  });
  const argsToCheck = [
    ["server", "box", "logs"],
    ["server", "box", "list"],
    ["server", "box", "start"],
    ["server", "box", "up"],
    ["server", "daemon", "autostart"],
    ["server", "daemon", "autostart", "enable"],
    ["server", "config", "check"],
    ["server", "pair"],
    ["client", "pair"],
    ["client", "workspace", "ls"],
    ["client", "workspace", "push"],
    ["box", "logs"],
    ["rename"],
    ["start"],
  ];
  const env = {
    ...process.env, HOME: home, USERPROFILE: home,
    CLI2MCP_RUNTIME_HOME: stateRoot, CLI2MCP_CLIENT_HOME: clientRoot,
    CLI2MCP_RUNTIME_PORT: String(runtime.address().port),
    CLI2MCP_TRANSFER_SOCKET: join(home, "missing-admin.sock"),
    XDG_CONFIG_HOME: join(home, "config"),
  };
  const render = async (path, beforeFlag = [], flag = "--help") => {
    const { stdout, stderr } = await run(process.execPath, [entry, ...path, ...beforeFlag, flag], { env, timeout: 5000 });
    assert.equal(stderr, "");
    assert.match(stdout, new RegExp("^Usage: cli2mcp-gateway " + path.join(" ") + "\\b"));
    assert.doesNotMatch(stdout, /\x1b\[/);
    return stdout;
  };
  for (const args of argsToCheck) {
    await render(args);
  }
  const logs = await render(["server", "box", "logs"], ["demo", "--tail", "25"], "-h");
  assert.match(logs, /--tail N.+default: 100/);
  assert.match(logs, /^Example:\n  cli2mcp-gateway server box logs demo --tail 25/m);
  await render(["server", "config", "check"], ["--config-file", "./no-such-box.yaml"]);
  const ls = await render(["client", "workspace", "ls"]);
  assert.match(ls, /<workspace> \[gateway-uploads \| --upload-id ID\]/);
  assert.match(ls, /^  --upload-id ID.+Look up one upload/m);
  const push = await render(["client", "workspace", "push"], ["media", "./no-such-image.png"]);
  assert.match(push, /<workspace> <local-file>/);
  assert.match(push, /^Example:\n  cli2mcp-gateway client workspace push media \.\/cover\.png/m);
  const auto = await render(["server", "daemon", "autostart"]);
  assert.deepEqual(commandNames(auto), ["enable", "disable", "status"]);
  assert.equal(connections, 0);
  assert.deepEqual(await readdir(home), []);
});
