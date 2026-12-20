import { lstatSync } from "node:fs";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { hasWinControl, requestWin } from "./windows-control.mjs";
import { RUNTIME_PID, DAEMON_SOCKET, assertPrivateControlDir } from "./paths.mjs";

const HOST = "127.0.0.1";
const PORT = Number(process.env.CLI2MCP_RUNTIME_PORT || 31990);
const daemonEntry = resolve(dirname(fileURLToPath(import.meta.url)), "daemon.mjs");

function endpoint() {
  if (process.platform !== "win32") {
    try {
      const stat = lstatSync(DAEMON_SOCKET);
      assertPrivateControlDir();
      if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error("invalid daemon control socket");
      return { path: DAEMON_SOCKET };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return { host: HOST, port: PORT };
}

export function requestLegacy(method, params = {}, timeoutMs = 30_000) {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(endpoint());
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => finish(new Error("runtime daemon request timed out")), timeoutMs);
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      error ? reject(error) : resolvePromise(result);
    };
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(JSON.stringify({ id: 1, method, params }) + "\n");
    });
    socket.on("data", chunk => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index === -1) return;
      try {
        const response = JSON.parse(buffer.slice(0, index));
        if (response.error) finish(new Error(response.error.message || "runtime daemon error"));
        else finish(null, response.result);
      } catch (error) {
        finish(error);
      }
    });
    socket.on("error", error => finish(error));
    socket.on("close", () => {
      if (!settled) finish(Object.assign(new Error("runtime daemon closed the connection"), { code: "ECONNRESET" }));
    });
  });
}

export function request(method, params = {}, timeoutMs = 30_000) {
  return hasWinControl() ? requestWin(method, params, timeoutMs) : requestLegacy(method, params, timeoutMs);
}

export async function waitUntilReady(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      await request("runtime_status", {}, 1000);
      return;
    } catch (error) {
      lastError = error;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 200));
    }
  }
  throw new Error("timed out waiting for runtime daemon: " + (lastError?.message || "unknown error"));
}

export function spawnDaemon({ privateSocket = false, windowsManaged = false } = {}) {
  const child = spawn(process.execPath, [daemonEntry, "--foreground"], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, ...(privateSocket ? { CLI2MCP_RUNTIME_UNIX: "1" } : {}), ...(windowsManaged ? { CLI2MCP_RUNTIME_WIN: "1" } : {}) },
  });
  child.unref();
}

export async function ensureDaemon() {
  try {
    await request("runtime_status");
    return;
  } catch {}
  if (hasWinControl()) throw new Error("managed runtime is stopped; run cli2mcp-gateway server daemon start");
  if (process.platform !== "win32") {
    try {
      assertPrivateControlDir();
      throw new Error("managed runtime is stopped; run cli2mcp-gateway server daemon start");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  spawnDaemon();
  await waitUntilReady();
}

export async function callRuntime(method, params, { autoStart = true } = {}) {
  if (autoStart) await ensureDaemon();
  return request(method, params);
}

export { HOST as RUNTIME_HOST, PORT as RUNTIME_PORT, RUNTIME_PID };
