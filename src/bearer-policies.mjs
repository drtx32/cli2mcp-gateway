import { validateCommandScopes } from "./command-scopes.mjs";
import { createHash, randomBytes } from "node:crypto";
import { constants, openSync, closeSync, readFileSync, fstatSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
export const digestToken = value => createHash("sha256").update(value).digest("hex");
const label = /^[a-zA-Z0-9_-]{1,64}$/;
const tool = /^[a-zA-Z0-9_.-]{1,128}$/;
export function loadBearerPolicies(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || (s.mode & 0o077) || s.size > 262144 || (process.getuid && s.uid !== process.getuid())) throw Error("invalid bearer policy file");
    const entries = JSON.parse(readFileSync(fd, "utf8"));
    if (!Array.isArray(entries) || entries.length > 256) throw Error("invalid bearer policy list");
    const policies = new Map(), names = new Set();
    for (const x of entries) {
      if (!x || typeof x.name !== "string" || !label.test(x.name) || typeof x.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(x.sha256) ||
          names.has(x.name) || policies.has(x.sha256) || !Array.isArray(x.tools) || !x.tools.length || x.tools.length > 256 ||
          x.tools.some(t => typeof t !== "string" || !tool.test(t)) || new Set(x.tools).size !== x.tools.length) throw Error("invalid bearer policy entry");
      names.add(x.name);
      const tools = [...x.tools].sort();
      validateCommandScopes(x.commands, tools);
      policies.set(x.sha256, {name:x.name, sha256:x.sha256, tools, ...(x.commands === undefined ? {} : {commands:x.commands})});
    }
    return policies;
  } finally { closeSync(fd); }
}
export function matchBearerPolicy(path, token, knownTools) {
  if (!token || token.length > 1024) return null;
  const hash = digestToken(token);
  const policy = loadBearerPolicies(path).get(hash);
  if (!policy || policy.tools.some(t => !knownTools.has(t))) return null;
  return { sessionKey:digestToken(JSON.stringify(policy)), tools:new Set(policy.tools), commands:policy.commands };
}
export function addBearerPolicy(path, name, tools, output, commands) {
  if (!label.test(name) || !tools.length || tools.some(t => !tool.test(t)) || tools.length !== new Set(tools).size || tools.length > 256) throw Error("invalid name or tool allowlist");
  validateCommandScopes(commands, tools);
  const lock = path + ".lock";
  const lockFd = openSync(lock, "wx", 0o600);
  const tmp = path + ".tmp-" + randomBytes(12).toString("hex");
  let wroteToken = false;
  try {
    let current;
    try { current = loadBearerPolicies(path); } catch(e) { if (e.code !== "ENOENT") throw e; current = new Map(); }
    if (current.size >= 256 || [...current.values()].some(x => x.name === name)) throw Error("token name already exists or limit reached");
    const token = randomBytes(32).toString("hex");
    writeFileSync(output, "MCP_TOKEN=" + token + "\n", {mode:0o600,flag:"wx"}); wroteToken=true;
    writeFileSync(tmp, JSON.stringify([...current.values(),{name,sha256:digestToken(token),tools:[...tools].sort(),...(commands === undefined ? {} : {commands})}],null,2)+"\n", {mode:0o600,flag:"wx"});
    renameSync(tmp,path);
  } catch(e) {
    if(wroteToken) unlinkSync(output);
    try { unlinkSync(tmp); } catch {}
    throw e;
  } finally { closeSync(lockFd); unlinkSync(lock); }
}
