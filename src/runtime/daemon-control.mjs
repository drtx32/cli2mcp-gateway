import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { windowsTask } from "./windows-autostart.mjs";
import { requestWin } from "./windows-control.mjs";
import { request, requestLegacy, spawnDaemon, waitUntilReady } from "./client.mjs";
import { RUNTIME_ROOT, RUNTIME_PID, DAEMON_SOCKET } from "./paths.mjs";

const HELP = `Usage:
  cli2mcp-gateway server daemon start|stop|restart|status
  cli2mcp-gateway server daemon autostart enable|disable|status

These commands manage the Box runtime, not standalone Gateway services.
Stopping it also stops its Boxes. Starting it does not resume stopped Boxes.
Autostart uses Linux systemd (no linger changes), macOS launchd, or Windows Task Scheduler.
macOS and Windows autostart runs after the user logs in.`;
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


const MAC_LABEL = "com.cli2mcp-gateway.runtime";
const MAC_SIGNATURE = "<!-- Managed by cli2mcp-gateway server daemon -->\n";
const PLIST_HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n';

function plistTarget() {
  return join(homedir(), "Library", "LaunchAgents", MAC_LABEL + ".plist");
}

function plistOwned(path) {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.uid !== process.getuid?.() ||
        !readFileSync(path, "utf8").startsWith(PLIST_HEADER + MAC_SIGNATURE)) {
      throw new Error("refusing to manage an unrelated LaunchAgent");
    }
    return true;
  } catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

function xml(value) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("invalid control character in LaunchAgent path");
  return value.replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"})[ch]);
}

export function renderDaemonPlist(node, entry, runtimeHome) {
  return PLIST_HEADER + MAC_SIGNATURE +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><dict>\n' +
    '<key>Label</key><string>' + MAC_LABEL + '</string>\n' +
    '<key>ProgramArguments</key><array>' + [node, entry, "runtime-daemon"].map(arg => '<string>' + xml(arg) + '</string>').join("") + '</array>\n' +
    '<key>EnvironmentVariables</key><dict><key>CLI2MCP_RUNTIME_UNIX</key><string>1</string><key>CLI2MCP_RUNTIME_HOME</key><string>' + xml(runtimeHome) + '</string></dict>\n' +
    '<key>RunAtLoad</key><true/><key>Umask</key><integer>63</integer>\n' +
    '</dict></plist>\n';
}

function launchctl(...args) {
  return execFileSync("/bin/launchctl", args, {
    encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024,
  }).trim();
}
const macDomain = () => "gui/" + process.getuid();
const macService = () => macDomain() + "/" + MAC_LABEL;

function macLoaded() {
  try { launchctl("print", macService()); return true; }
  catch (e) {
    if (!/could not find service/i.test(String(e.stderr || ""))) throw e;
    launchctl("print-disabled", macDomain()); // Also verify the user has a GUI login domain.
    return false;
  }
}

function macEnabled() {
  const line = launchctl("print-disabled", macDomain()).split("\n")
    .find(s => s.trim().startsWith('"' + MAC_LABEL + '"'));
  return !line || /=>\s*(?:enabled|false)\b/.test(line);
}

function managedMac() {
  return process.platform === "darwin" && !process.env.CLI2MCP_RUNTIME_HOME &&
    !process.env.CLI2MCP_RUNTIME_PORT && plistOwned(plistTarget());
}

function macStart() {
  if (macLoaded()) launchctl("kickstart", macService());
  else launchctl("bootstrap", macDomain(), plistTarget());
}

async function autostartMac(action) {
  if (!["enable", "disable", "status"].includes(action)) throw new Error(HELP);
  const file = plistTarget();
  const present = plistOwned(file);
  if (action === "status") {
    if (!present) { emit({ installed: false }); return; }
    emit({ installed: true, enabled: macEnabled(), loaded: macLoaded() });
    return;
  }
  if (action === "disable") {
    if (present) {
      launchctl("disable", macService());
      if (macLoaded()) launchctl("bootout", macService());
    }
    emit({ enabled: false });
    return;
  }
  const loaded = macLoaded();
  const enabled = macEnabled();
  if (!present && loaded) throw new Error("refusing to take over an existing LaunchAgent");
  if ((await status()).running && (!present || !loaded)) {
    throw new Error("stop or migrate the existing unsupervised daemon first");
  }
  if (!present) {
    const contents = renderDaemonPlist(realpathSync(process.execPath), realpathSync(process.argv[1]), RUNTIME_ROOT);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
  }
  try {
    launchctl("enable", macService());
    if (!(await status()).running) macStart();
    await waitUntilReady();
    if ((await status()).mode !== "private-socket") throw new Error("cannot verify private daemon readiness");
    emit({ enabled: true, running: true, note: "Starts when this macOS user logs in." });
  } catch (e) {
    if (!loaded) {
      try { if (macLoaded()) launchctl("bootout", macService()); } catch {}
    }
    if (!enabled) { try { launchctl("disable", macService()); } catch {} }
    if (!present) unlinkSync(file);
    throw e;
  }
}

async function awaitDown(pid) {
  for (let i = 0; i < 70; i++) {
    let running;
    try { running = (await status()).running; }
    catch (e) {
      // The listener can close after connect but before the shutdown probe writes.
      if (e.code !== "ECONNRESET" && e.code !== "EPIPE") throw e;
      await sleep(150);
      continue;
    }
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
  else if (managedMac() && macEnabled()) macStart();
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
  else if (managedMac() && macLoaded()) launchctl("bootout", macService());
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
  if (process.env.CLI2MCP_RUNTIME_HOME || process.env.CLI2MCP_RUNTIME_PORT) {
    throw new Error("autostart requires the default runtime profile");
  }
  if (process.platform === "darwin") return autostartMac(action);
  if (process.platform !== "linux") throw new Error("daemon autostart requires Linux or macOS");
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
    if (process.platform === "win32") await windowsAutostart(args[1]);
    else await autostart(args[1]);
    return;
  }
  if (args.length !== 1) throw new Error(HELP);
  if (process.platform === "win32") { await runWindowsLifecycle(args[0]); return; }
  switch (args[0]) {
    case "status": emit(await status()); break;
    case "start": emit(await start()); break;
    case "stop": emit(await stop()); break;
    case "restart": await stop(); emit(await start()); break;
    default: throw new Error(HELP);
  }
}

function isOfflineWindows(e) {
  return e.code === "ENOENT" || e.code === "ECONNREFUSED";
}
async function windowsStatus() {
  try {
    const current = await requestWin("runtime_status", {}, 4000);
    if (current?.mode !== "windows-private") throw new Error("unrecognized Windows daemon");
    return { running: true, ...current };
  } catch (e) {
    if (!isOfflineWindows(e)) throw e;
    return { running: false };
  }
}
async function windowsStart() {
  const current = await windowsStatus();
  if (current.running) return current;
  try {
    await requestLegacy("runtime_status", {}, 1000);
    throw new Error("legacy daemon is running; use its existing supervisor first");
  } catch (e) { if (!isOfflineWindows(e)) throw e; }
  if (windowsTask("status").enabled) windowsTask("start");
  else spawnDaemon({windowsManaged:true});
  return waitWindowsReady();
}
async function waitWindowsReady() {
  const deadline = Date.now()+30000;
  while(Date.now()<deadline) {
    try { const r=await windowsStatus(); if(r.running)return r; }
    catch(e) { if(e.code!=="ECONNRESET")throw e; }
    await sleep(350);
  }
  throw new Error("could not verify a private Windows daemon");
}
async function windowsStop() {
  const before=await windowsStatus();
  if(!before.running)return before;
  if (!(await requestWin("runtime_stop",{},4000)).stopping) throw new Error("Windows daemon did not confirm shutdown");
  const deadline=Date.now()+30000;
  while(Date.now()<deadline) {
    try {
      if(!(await windowsStatus()).running) {
        try { process.kill(before.pid,0); }
        catch(e) { if (e.code==="ESRCH") return {running:false}; throw e; }
      }
    } catch(e) { if(e.code!=="ECONNRESET" && e.code!=="EPIPE")throw e; }
    await sleep(350);
  }
  throw new Error("Windows daemon did not confirm shutdown");
}
async function runWindowsLifecycle(action) {
  if(action==="status") emit(await windowsStatus());
  else if(action==="start") emit(await windowsStart());
  else if(action==="stop") emit(await windowsStop());
  else if(action==="restart") {await windowsStop();emit(await windowsStart());}
  else throw new Error(HELP);
}

async function windowsAutostart(action) {
  const previous = windowsTask("status");
  if (action === "status") { emit(previous); return; }
  if (action === "disable") {
    if (previous.installed) {
      windowsTask("disable");
      if (previous.state === "Running") await windowsStop();
    }
    emit({enabled:false});
    return;
  }
  if(action!=="enable")throw new Error(HELP);
  if ((await windowsStatus()).running && previous.state!=="Running") {
    throw new Error("stop the existing unsupervised Windows daemon first");
  }
  try {
    windowsTask("enable");
    if (!(await windowsStatus()).running) await windowsStart();
    emit({enabled:true,running:true,note:"Starts when this Windows user logs in."});
  } catch(e) {
    try {
      if(!previous.installed||!previous.enabled) {
        if(windowsTask("status").state==="Running")await windowsStop().catch(()=>{});
        windowsTask(previous.installed?"disable":"remove");
      }
    } catch {}
    throw e;
  }
}
