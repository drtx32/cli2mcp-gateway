import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { request, spawnDaemon, waitUntilReady } from "./client.mjs";
import { RUNTIME_ROOT, RUNTIME_PID, DAEMON_SOCKET } from "./paths.mjs";

const HELP = `Usage:
  cli2mcp-gateway server daemon start|stop|restart|status
  cli2mcp-gateway server daemon autostart enable|disable|status

These commands manage the Box runtime, not standalone Gateway services.
Stopping it also stops its Boxes. Starting it does not resume stopped Boxes.
Autostart uses the Linux systemd user manager and never changes user linger.`;
const UNIT = "cli2mcp-runtime.service";
const SIGNATURE = "# Managed by cli2mcp-gateway server daemon\n";
const emit = data => console.log(JSON.stringify(data, null, 2));

function requireLocalDaemon() {
  if (process.platform === "win32" || !process.getuid?.()) {
    throw new Error("daemon lifecycle management currently requires a non-root macOS or Linux user");
  }
}

async function status() {
  try {
    const report = await request("runtime_status", {}, 1000);
    return { running: true, ...report };
  } catch (e) {
    if (e.code !== "ECONNREFUSED" && e.code !== "ENOENT") throw e;
    return { running: false };
  }
}

function unitTarget() {
  const home = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  if (!isAbsolute(home)) throw new Error("XDG_CONFIG_HOME must be absolute");
  return join(home, "systemd", "user", UNIT);
}

function unitOwned(unit) {
  try {
    const st = lstatSync(unit);
    if (!st.isFile() || st.uid !== process.getuid?.() ||
        !readFileSync(unit, "utf8").startsWith(SIGNATURE)) {
      throw new Error("refusing to manage an unrelated systemd unit");
    }
    return true;
  } catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

function systemctl(...args) {
  if (process.platform !== "linux") throw new Error("daemon autostart is supported on Linux systemd only");
  return execFileSync("/usr/bin/systemctl", ["--user", ...args], {
    encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function quote(value) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("invalid control character in systemd path");
  return '"' + value.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%").replace(/\$/g, "$$$$") + '"';
}

export function renderDaemonUnit(node, entry, runtimeHome) {
  return SIGNATURE + `[Unit]
Description=CLI2MCP Gateway Box runtime
StartLimitIntervalSec=60
StartLimitBurst=3
[Service]
Type=simple
Environment=CLI2MCP_RUNTIME_UNIX=1
Environment=${quote("CLI2MCP_RUNTIME_HOME=" + runtimeHome)}
ExecStart=${quote(node)} ${quote(entry)} runtime-daemon
Restart=on-failure
KillMode=mixed
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=yes
[Install]
WantedBy=default.target
`;
}

function managedUnit() {
  return process.platform === "linux" && !process.env.CLI2MCP_RUNTIME_HOME &&
    !process.env.CLI2MCP_RUNTIME_PORT && unitOwned(unitTarget());
}

async function awaitDown(pid) {
  for (let i = 0; i < 70; i++) {
    let running;
    try { running = (await status()).running; }
    catch (e) { if (e.code !== "ECONNRESET") throw e; await sleep(150); continue; }
    if (!running && !existsSync(DAEMON_SOCKET)) {
      try { process.kill(pid, 0); } catch (e) { if (e.code === "ESRCH") return; throw e; }
    }
    await sleep(150);
  }
  throw new Error("daemon did not confirm shutdown; do not start another instance");
}

async function start() {
  requireLocalDaemon();
  const before = await status();
  if (before.running) return before;
  if (managedUnit()) systemctl("start", UNIT);
  else spawnDaemon({ privateSocket: true });
  await waitUntilReady();
  const after = await status();
  if (after.mode !== "private-socket") throw new Error("could not verify the private runtime daemon");
  return after;
}

async function stop() {
  requireLocalDaemon();
  const old = await status();
  if (!old.running) return old;
  if (old.mode !== "private-socket" || !existsSync(DAEMON_SOCKET) || !Number.isSafeInteger(old.pid) || old.pid < 2) {
    throw new Error("legacy daemon is not managed by this command; use its existing supervisor");
  }
  if (managedUnit()) systemctl("stop", UNIT);
  else {
    const info = lstatSync(RUNTIME_PID);
    const pid = Number(readFileSync(RUNTIME_PID, "utf8").trim());
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) ||
        !Number.isSafeInteger(pid) || pid < 2 || pid !== old.pid) {
      throw new Error("runtime PID did not match its private control socket");
    }
    process.kill(pid, "SIGTERM");
  }
  await awaitDown(old.pid);
  return { running: false };
}

async function autostart(action) {
  requireLocalDaemon();
  if (process.platform !== "linux") throw new Error("daemon autostart is supported on Linux systemd only");
  if (process.env.CLI2MCP_RUNTIME_HOME || process.env.CLI2MCP_RUNTIME_PORT) {
    throw new Error("autostart requires the default runtime profile");
  }
  const unit = unitTarget();
  const present = unitOwned(unit);
  if (action === "status") {
    if (!present) { emit({ installed: false }); return; }
    emit({ installed: true, unitState: systemctl("show", UNIT, "--property=UnitFileState", "--value") });
    return;
  }
  if (action === "disable") {
    if (present) systemctl("disable", "--now", UNIT);
    emit({ enabled: false });
    return;
  }
  if (action !== "enable") throw new Error(HELP);
  if (!present) {
    if ((await status()).running) throw new Error("stop or migrate the existing unsupervised daemon first");
    const entry = realpathSync(process.argv[1]);
    const contents = renderDaemonUnit(realpathSync(process.execPath), entry, RUNTIME_ROOT);
    mkdirSync(dirname(unit), { recursive: true, mode: 0o700 });
    writeFileSync(unit, contents, { flag: "wx", mode: 0o600 });
  }
  try {
    systemctl("daemon-reload");
    systemctl("enable", "--now", UNIT);
    await waitUntilReady();
    const current = await status();
    if (current.mode !== "private-socket") throw new Error("cannot verify private daemon readiness");
    emit({ enabled: true, running: true, note: "Boot without login requires systemd user linger configured by the administrator." });
  } catch (e) {
    if (!present) {
      try { systemctl("disable", "--now", UNIT); } catch {}
      unlinkSync(unit);
      try { systemctl("daemon-reload"); } catch {}
    }
    throw e;
  }
}

export async function runDaemonCli(args) {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(HELP); return;
  }
  if (args[0] === "autostart" && args.length === 2) {
    await autostart(args[1]); return;
  }
  if (args.length !== 1) throw new Error(HELP);
  switch (args[0]) {
    case "status": emit(await status()); break;
    case "start": emit(await start()); break;
    case "stop": emit(await stop()); break;
    case "restart": await stop(); emit(await start()); break;
    default: throw new Error(HELP);
  }
}
