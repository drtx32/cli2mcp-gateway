import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const word = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const flag = z.string().regex(/^--?[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const key = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,127}$/);
const clean = (value) => typeof value === "string" && value.length > 0 && !value.startsWith("-") && !/[\u0000-\u001f\u007f]/u.test(value);
// A multi-line string: tabs, line breaks and carriage returns are content the
// caller composed, so they are allowed. Every other control character stays
// rejected, and the value still must not look like a command line option.
const cleanText = (value) => typeof value === "string" && value.length > 0 && !value.startsWith("-") && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const rolesField = { flag, required: z.boolean().optional() };
const argSpec = z.discriminatedUnion("type", [
  z.object({ ...rolesField, type: z.literal("boolean") }).strict(),
  z.object({ ...rolesField, type: z.literal("enum"), values: z.array(z.string().max(1024).refine(clean)).min(1).max(64) }).strict(),
  z.object({ ...rolesField, type: z.literal("integer"), min: z.number().int().nonnegative(), max: z.number().int().nonnegative() }).strict(),
  z.object({ ...rolesField, type: z.literal("string"), max_length: z.number().int().min(1).max(8192) }).strict(),
  z.object({ ...rolesField, type: z.literal("text"), max_length: z.number().int().min(1).max(65536) }).strict(),
]);
const operation = z.object({
  path: z.array(word).min(1).max(64),
  args: z.record(key, argSpec).default({}),
}).strict();
const workspaceAction = z.enum(["dir", "list", "stat", "read", "extract", "upload", "transfer_export", "transfer_import", "transfer", "transfer_status"]);
const policySchema = z.object({
  name: id,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  cli: z.record(id, z.array(operation).min(1).max(256)).default({}),
  workspace: z.record(id, z.array(workspaceAction).min(1).max(10)).default({}),
  mcp_tools: z.array(id).max(512).default([]),
}).strict();
const maxPolicyBytes = 262144;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const own = (obj, name) => Object.hasOwn(obj, name);

export function loadOperationPolicies(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    const byOwner = (uid === undefined || stat.uid === uid) && !(stat.mode & 0o077);
    // A service may consume a read-only group grant from a root-managed
    // policy directory while keeping the wrapped CLI's uid unable to edit it.
    const byRoot = uid !== undefined && stat.uid === 0 && !(stat.mode & 0o037) &&
      (process.getgroups?.() ?? []).includes(stat.gid);
    if (!stat.isFile() || stat.size > maxPolicyBytes || !(byOwner || byRoot)) {
      throw new Error("operation policies must be an owner-only regular file or a root-managed group-readable file");
    }
    const bytes = Buffer.alloc(maxPolicyBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size);
      if (!count) break;
      size += count;
    }
    if (size > maxPolicyBytes) throw new Error("operation policies file is too large");
    let raw;
    try { raw = JSON.parse(bytes.subarray(0, size).toString("utf8")); }
    catch { throw new Error("invalid operation policies JSON"); }
    const parsed = z.array(policySchema).min(1).max(256).safeParse(raw);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path?.join(".") || "(root)";
      throw new Error(`invalid operation policy at ${field}`);
    }
    const result = new Map();
    const names = new Set();
    for (const row of parsed.data) {
      if (result.has(row.sha256) || names.has(row.name)) throw new Error("duplicate operation policy identity");
      names.add(row.name);
      for (const list of Object.values(row.cli)) {
        const paths = new Set();
        for (const op of list) {
          const pathKey = JSON.stringify(op.path);
          if (paths.has(pathKey)) throw new Error("duplicate CLI operation path");
          paths.add(pathKey);
          const entries = Object.values(op.args);
          if (entries.length > 64 || new Set(entries.map(x => x.flag)).size !== entries.length) throw new Error("invalid CLI option set");
          for (const spec of entries) {
            if (spec.type === "integer" && spec.min > spec.max) throw new Error("invalid CLI option range");
          }
        }
      }
      result.set(row.sha256, { ...row, sessionKey: digest(JSON.stringify(row)) });
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

export function matchOperationPolicy(path, token) {
  if (typeof token !== "string" || !token || token.length > 1024) return null;
  return loadOperationPolicies(path).get(digest(token)) ?? null;
}

export function getCliOperations(policy, service) {
  return own(policy.cli, service) ? policy.cli[service] : [];
}

export function allowsWorkspaceAction(policy, service, action) {
  return own(policy.workspace, service) && policy.workspace[service].includes(action);
}

export function findCliOperation(policy, service, path) {
  if (!Array.isArray(path) || !path.length || path.length > 64) return null;
  return getCliOperations(policy, service).find(op =>
    op.path.length === path.length && op.path.every((part, index) => part === path[index])) ?? null;
}

export function checkedCliArgs(op, value = {}) {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      Object.keys(value).some(name => !own(op.args, name))) throw new Error("CLI args must use only authorized named options");
  const argv = [];
  for (const [name, spec] of Object.entries(op.args)) {
    if (!own(value, name)) {
      if (spec.required) throw new Error(`required CLI option missing: ${name}`);
      continue;
    }
    const input = value[name];
    if (spec.type === "boolean" && typeof input === "boolean") {
      if (input) argv.push(spec.flag);
      continue;
    }
    if (spec.type === "integer" && Number.isSafeInteger(input) && input >= spec.min && input <= spec.max) {
      argv.push(spec.flag, String(input));
      continue;
    }
    if ((spec.type === "enum" && typeof input === "string" && spec.values.includes(input)) ||
        (spec.type === "string" && clean(input) && input.length <= spec.max_length) ||
        (spec.type === "text" && cleanText(input) && input.length <= spec.max_length)) {
      argv.push(spec.flag, input);
      continue;
    }
    throw new Error(`invalid value for CLI option: ${name}`);
  }
  return argv;
}

export function cliOptionSchema(op) {
  const properties = Object.fromEntries(Object.entries(op.args).map(([name, spec]) => [name, {
    type: spec.type === "enum" || spec.type === "text" ? "string" : spec.type,
    ...(spec.type === "enum" ? { enum: spec.values } : {}),
    ...(spec.type === "integer" ? { minimum: spec.min, maximum: spec.max } : {}),
    ...(spec.type === "string" || spec.type === "text" ? { minLength: 1, maxLength: spec.max_length, pattern: "^[^-]" } : {}),
  }]));
  return {
    type: "object", properties, additionalProperties: false,
    required: Object.keys(properties).filter(name => op.args[name].required),
  };
}

export function isCliOperationTool(tool) {
  return !["help", "run", "workspace"].includes(tool.dispatch?.kind) &&
    (Array.isArray(tool.dispatch?.commandPath) || typeof tool.dispatch?.subcommand === "string");
}

export function cliToolPath(tool) {
  return Array.isArray(tool.dispatch?.commandPath)
    ? tool.dispatch.commandPath
    : tool.dispatch?.subcommand ? [tool.dispatch.subcommand] : [];
}
