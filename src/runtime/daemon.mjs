import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { resolve } from "node:path";

import { winManaged, winPipe, publishWinKey, handleWinConnection } from "./windows-control.mjs";
import { loadBoxConfig, configSummary } from "../box-config.mjs";
import { RUNTIME_LOG, RUNTIME_PID, DAEMON_SOCKET, assertPrivateControlDir, ensureRuntimeDirs } from "./paths.mjs";
import {
  createInstance,
  deleteInstance,
  getInstance,
  listInstances,
  updateInstance,
} from "./registry.mjs";
import {
  refreshInstances,
  restartInstance,
  startInstance,
  stopInstance,
} from "./process-manager.mjs";

const HOST = "127.0.0.1";
const PORT = Number(process.env.CLI2MCP_RUNTIME_PORT || 31990);
const useUnix = process.env.CLI2MCP_RUNTIME_UNIX === "1";
export function createOperationQueue() {
  let tail = Promise.resolve();
  let closing = false;
  return {
    run(fn) {
      if (closing) return Promise.reject(new Error("runtime daemon is shutting down"));
      const result = tail.then(fn);
      tail = result.catch(() => {});
      return result;
    },
    close() {
      closing = true;
      return tail;
    },
  };
}
const operations = createOperationQueue();

function log(message) {
  ensureRuntimeDirs();
  appendFileSync(RUNTIME_LOG, new Date().toISOString() + " " + message + "\n", "utf8");
}

function configFileIdentity(path) {
  try { return realpathSync.native(path); }
  catch { return resolve(path); }
}

function getDetailedInstance(id) {
  const instance = getInstance(id);
  if (!instance) throw new Error("instance not found: " + id);
  let configText = null;
  let summary = null;
  if (existsSync(instance.configPath)) {
    configText = readFileSync(instance.configPath, "utf8");
    try {
      summary = configSummary(loadBoxConfig(instance.configPath));
    } catch (error) {
      summary = "config error: " + error.message;
    }
  } else {
    summary = "config file not found: " + instance.configPath;
  }
  return { ...instance, configText, summary };
}

async function invoke(method, params = {}) {
  switch (method) {
    case "runtime_status":
      return {
        ok: true,
        pid: process.pid,
        port: useUnix || winManaged ? null : PORT,
        mode: winManaged ? "windows-private" : useUnix ? "private-socket" : "legacy",
        registry: listInstances().length,
      };
    case "list":
      return refreshInstances();
    case "get":
      return getDetailedInstance(params.id);
    case "up": {
      if (!params.configPath) throw new Error("configPath is required");
      const configPath = resolve(params.configPath);
      const { config } = loadBoxConfig(configPath);
      if (config.transport.type === "stdio") {
        throw new Error("runtime-managed instances require an http or sse transport");
      }
      const registered = listInstances();
      const existing = registered.find(item => item.name === config.name);
      const identity = configFileIdentity(configPath);
      const sameFile = registered.filter(item => configFileIdentity(item.configPath) === identity);
      if (existing && !sameFile.some(item => item.id === existing.id)) {
        throw new Error("box name already belongs to a different configuration; use update explicitly");
      }
      if (sameFile.length > 1) {
        throw new Error("configuration is registered to multiple boxes; use box list to resolve the duplicate registrations explicitly");
      }
      const legacy = sameFile[0];
      if (legacy && !existing) {
        throw new Error(
          `configuration is already registered as ${JSON.stringify(legacy.name)}; ` +
          `use that box name, or run cli2mcp-gateway rename ${legacy.id} <YAML name> before box up`,
        );
      }
      const current = existing && (await refreshInstances()).find(item => item.id === existing.id);
      if (current?.status === "running" && current.pid) return current;
      return startInstance((existing ?? createInstance({ name: config.name, configPath })).id);
    }
    case "create": {
      if (!params.name || !params.configPath) throw new Error("name and configPath are required");
      const loaded = loadBoxConfig(params.configPath);
      if (loaded.config.transport.type === "stdio") {
        throw new Error("runtime-managed instances require an http or sse transport");
      }
      return createInstance({ name: params.name, configPath: params.configPath });
    }
    case "start":
      return startInstance(params.id);
    case "stop":
      return stopInstance(params.id);
    case "restart":
      return restartInstance(params.id);
    case "rename": {
      if (!params.name) throw new Error("name is required");
      const existing = listInstances().find(item => item.name === params.name);
      if (existing && existing.id !== params.id) throw new Error("instance name already exists: " + params.name);
      return updateInstance(params.id, { name: params.name });
    }
    case "update": {
      if (!params.configPath) throw new Error("configPath is required");
      const loaded = loadBoxConfig(params.configPath);
      if (loaded.config.transport.type === "stdio") {
        throw new Error("runtime-managed instances require an http or sse transport");
      }
      const current = getInstance(params.id);
      if (!current) throw new Error("instance not found: " + params.id);
      const wasRunning = current.status === "running" || Boolean(current.pid);
      if (wasRunning) await stopInstance(params.id);
      const updated = updateInstance(params.id, { configPath: params.configPath, endpoint: null });
      return wasRunning ? startInstance(updated.id) : updated;
    }
    case "delete": {
      const current = getInstance(params.id);
      if (!current) throw new Error("instance not found: " + params.id);
      if (current.pid) await stopInstance(params.id);
      return deleteInstance(params.id);
    }
    default:
      throw new Error("unknown runtime method: " + method);
  }
}

async function handleConnection(socket) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let request;
      try {
        request = JSON.parse(line);
      } catch (error) {
        socket.write(JSON.stringify({ id: null, error: { message: "Invalid JSON: " + error.message } }) + "\n");
        continue;
      }
      operations.run(() => invoke(request.method, request.params || {}))
        .then(result => socket.write(JSON.stringify({ id: request.id ?? null, result }) + "\n"))
        .catch(error => socket.write(JSON.stringify({
          id: request.id ?? null,
          error: { type: error.constructor.name, message: error.message },
        }) + "\n"));
    }
  });
}


async function clearStalePrivateSocket() {
  let before;
  try {
    before = lstatSync(DAEMON_SOCKET, { bigint: true });
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  if (!before.isSocket() || before.uid !== BigInt(process.getuid())) {
    throw new Error("refusing to remove an unowned or invalid daemon socket");
  }
  const stale = await new Promise((resolve, reject) => {
    const socket = createConnection(DAEMON_SOCKET);
    socket.setTimeout(1000);
    socket.once("timeout", () => {
      socket.destroy();
      reject(new Error("could not verify whether the daemon socket is stale"));
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", e => {
      socket.destroy();
      if (e.code === "ECONNREFUSED" || e.code === "ENOENT") resolve(true);
      else reject(e);
    });
  });
  if (!stale) throw new Error("private runtime daemon is already listening");
  assertPrivateControlDir();
  let current;
  try {
    current = lstatSync(DAEMON_SOCKET, { bigint: true });
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  if (!current.isSocket() || current.uid !== before.uid || current.dev !== before.dev ||
      current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) {
    throw new Error("daemon socket changed during restart; retry");
  }
  unlinkSync(DAEMON_SOCKET);
}

export async function runRuntimeDaemon() {
  ensureRuntimeDirs();
  if (useUnix) {
    assertPrivateControlDir(true);
    await clearStalePrivateSocket();
  }
  log("runtime daemon starting on " + (useUnix ? "a private user socket" : HOST + ":" + PORT));
  let winKey;
  const server = createServer(winManaged ? socket => handleWinConnection(socket, winKey, (method, params) => {
    if (method === "runtime_status") return invoke(method, params);
    if (method === "runtime_stop") {
      operations.close();
      setTimeout(() => { void shutdown("authenticated Windows stop"); }, 50);
      return { stopping: true, pid: process.pid };
    }
    return operations.run(() => invoke(method, params));
  }) : handleConnection);

  let stopping;
  const shutdown = signal => {
    stopping ??= drain(signal, operations.close());
    return stopping;
  };
  const drain = async (signal, queued) => {
    log("runtime daemon received " + signal);
    server.close();
    // Include every Box created by an already accepted operation.
    await queued;
    for (const instance of listInstances()) {
      if (instance.pid) {
        try { await stopInstance(instance.id); } catch (error) { log("stop failed: " + error.message); }
      }
    }
    try { unlinkSync(RUNTIME_PID); } catch {}
  };
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });

  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    if (winManaged) server.listen(winPipe, resolvePromise);
    else if (useUnix) server.listen(DAEMON_SOCKET, resolvePromise);
    else server.listen(PORT, HOST, resolvePromise);
  });
  if (winManaged) {
    try { winKey = publishWinKey(); }
    catch (e) { server.close(); throw e; }
  }
  writeFileSync(RUNTIME_PID, String(process.pid) + "\n", { encoding: "utf8", mode: 0o600 });
  log("runtime daemon ready");
  await new Promise(resolvePromise => server.once("close", resolvePromise));
  await stopping;
}

if (process.argv.includes("--foreground")) {
  runRuntimeDaemon().catch(error => {
    log("runtime daemon failed: " + error.stack);
    process.exitCode = 1;
  });
}
