import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { join, normalize } from "node:path";
import { createConnection } from "node:net";
import { RUNTIME_ROOT } from "./paths.mjs";

export const winManaged = process.platform === "win32" && process.env.CLI2MCP_RUNTIME_WIN === "1";
const pathID = createHash("sha256").update(normalize(RUNTIME_ROOT).toLowerCase()).digest("hex").slice(0, 32);
export const winPipe = "\\\\.\\pipe\\cli2mcp-" + pathID;
const descriptor = join(RUNTIME_ROOT, "windows-daemon.dpapi");
const LIMIT = 4 * 1024 * 1024;

function protect(method, input) {
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;" +
    "$v=[Convert]::FromBase64String([Console]::ReadLine());" +
    "[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::" + method +
    "($v,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser))";
  const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const r = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide:true, encoding:"utf8", input:input.toString("base64")+"\n", timeout:15000,
  });
  const result = r.stdout?.trim();
  if (r.status !== 0 || !result || !/^[A-Za-z0-9+/]+={0,2}$/.test(result)) {
    throw new Error("Windows DPAPI could not " + method.toLowerCase() + " the daemon credential");
  }
  return Buffer.from(result, "base64");
}

export function hasWinControl() {
  return process.platform === "win32" && existsSync(descriptor);
}

export function publishWinKey() {
  mkdirSync(RUNTIME_ROOT, {recursive:true});
  const key = randomBytes(32);
  const tmp = descriptor + "." + randomBytes(12).toString("hex");
  try {
    writeFileSync(tmp, protect("Protect", key), {flag:"wx"});
    renameSync(tmp, descriptor);
    return key;
  } finally { rmSync(tmp, {force:true}); }
}

function mac(key, domain, nonce, payload) {
  return createHmac("sha256", key).update(domain + ":" + nonce + ":").update(payload).digest("hex");
}
function valid(key, domain, nonce, payload, tag) {
  return typeof payload === "string" && typeof tag === "string" && /^[a-f0-9]{64}$/.test(tag) &&
    timingSafeEqual(Buffer.from(tag, "hex"), Buffer.from(mac(key, domain, nonce, payload), "hex"));
}
function message(key, domain, nonce, value) {
  const payload=JSON.stringify(value);
  return JSON.stringify({payload,tag:mac(key,domain,nonce,payload)}) + "\n";
}

// One request per connection. Neither side sends the credential itself.
export function handleWinConnection(socket, key, invoke) {
  socket.on("error", () => {});
  socket.setEncoding("utf8");
  socket.setTimeout(5000, () => socket.destroy());
  if (!key) { socket.destroy(); return; }
  const nonce = randomBytes(32).toString("hex");
  socket.write(JSON.stringify({nonce}) + "\n");
  let pending = "";
  socket.on("data", chunk => {
    pending += chunk;
    if (pending.length > LIMIT) { socket.destroy(); return; }
    const end = pending.indexOf("\n");
    if (end < 0) return;
    socket.removeAllListeners("data");
    socket.setTimeout(0);
    let req;
    try {
      const envelope = JSON.parse(pending.slice(0,end));
      if (!valid(key,"req",nonce,envelope.payload,envelope.tag)) { socket.destroy(); return; }
      req=JSON.parse(envelope.payload);
    } catch { socket.destroy(); return; }
    Promise.resolve().then(() => invoke(req.method,req.params || {}))
      .then(result => socket.end(message(key,"res",nonce,{result})))
      .catch(e => socket.end(message(key,"res",nonce,{error:e.message})));
  });
}

export function requestWin(method, params, timeoutMs=10000) {
  let key;
  try { key=protect("Unprotect",readFileSync(descriptor)); }
  catch (e) { return Promise.reject(e); }
  if (key.length !== 32) return Promise.reject(new Error("invalid Windows daemon credential"));
  return new Promise((resolve,reject) => {
    const socket=createConnection(winPipe);
    let nonce, pending="";
    const done=e=>{ socket.destroy(); reject(e); };
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs,()=>done(new Error("Windows daemon request timed out")));
    socket.on("error",done);
    socket.on("close",()=>reject(Object.assign(new Error("Windows daemon closed the connection"),{code:"ECONNRESET"})));
    socket.on("data",chunk=>{
      pending += chunk;
      if (pending.length > LIMIT) { done(new Error("Windows daemon response exceeds limit")); return; }
      const end=pending.indexOf("\n");
      if(end<0)return;
      try {
        const value=JSON.parse(pending.slice(0,end)); pending=pending.slice(end+1);
        if(!nonce){
          if(!/^[a-f0-9]{64}$/.test(value.nonce))throw new Error("invalid Windows daemon challenge");
          nonce=value.nonce; socket.write(message(key,"req",nonce,{method,params})); return;
        }
        if(!valid(key,"res",nonce,value.payload,value.tag))throw new Error("unverified Windows daemon response");
        const res=JSON.parse(value.payload);
        if(res.error)throw new Error(res.error);
        resolve(res.result);socket.destroy();
      } catch(e){done(e);}
    });
  });
}
