const name = /^[a-zA-Z0-9_.-]{1,128}$/;
const segment = /^[a-zA-Z0-9_+.][a-zA-Z0-9_+.-]{0,127}$/;
const validSegment = value => typeof value === "string" && segment.test(value) && ![".", ".."].includes(value);
const validPath = path => Array.isArray(path) && path.length > 0 && path.length <= 16 && path.every(validSegment);
const validLiteral = value => typeof value === "string" && value.length <= 4096 && !value.includes("\0");
export function validateCommandScopes(commands, tools) {
  if (commands === undefined) return;
  if (!commands || typeof commands !== "object" || Array.isArray(commands) || Object.keys(commands).length === 0)
    throw Error("invalid command scopes");
  for (const [tool, rules] of Object.entries(commands)) {
    if (!name.test(tool) || !tools.includes(tool) || !Array.isArray(rules) || !rules.length || rules.length > 256)
      throw Error("invalid command scope tool");
    for (const rule of rules) {
      if (!rule || !validPath(rule.path) || Object.keys(rule).some(k => k !== "path" && k !== "args") ||
          (rule.args !== undefined && (!Array.isArray(rule.args) || rule.args.length > 64 ||
           !rule.args.every(value => value === null || validLiteral(value)))))
        throw Error("invalid command scope rule");
    }
  }
}

const matchesPath = (a, b) => a.length === b.length && a.every((s, i) => s === b[i]);
const deny = () => { throw Error("Command not allowlisted"); };

export function enforceCommandScope(kind, adapter, rules, call) {
  if (!rules) return deny();
  const keys = kind === "help" ? ["commandPath", "sub", "args"] : ["commandPath", "args", "responseMode"];
  if (!call || typeof call !== "object" || Array.isArray(call) || Object.keys(call).some(k => !keys.includes(k))) return deny();
  const path = call.commandPath ?? (call.sub === undefined ? [] : [call.sub]);
  if (!Array.isArray(path) || (path.length > 0 && !validPath(path)) ||
      (call.commandPath !== undefined && call.sub !== undefined)) return deny();
  if (kind === "help") {
    if (call.args !== undefined && (!Array.isArray(call.args) || call.args.length)) return deny();
    const visible = path.length ? rules.filter(r => matchesPath(r.path, path)) : rules;
    if (!visible.length) return deny();
    // Do not execute native help: it may list commands outside the token ACL.
    return {content:[{type:"text",text:"Allowed commands:\n" + visible.map(r => [
      ...r.path, ...(r.args ?? []).map(a => a === null ? "<value>" : JSON.stringify(a))
    ].join(" ")).join("\n")}]};
  }
  const allowed = rules.filter(r => matchesPath(r.path, path));
  if (!allowed.length) return deny();
  if (adapter === "mcp-stdio" || adapter === "mcp-http") {
    if (path.length !== 1 || (call.args !== undefined &&
        (!call.args || typeof call.args !== "object" || Array.isArray(call.args)))) return deny();
    return;
  }
  const args = call.args === undefined ? [] : call.args;
  if (!Array.isArray(args) || !args.every(validLiteral)) return deny();
  if (!allowed.some(({args: pattern = []}) => pattern.length === args.length &&
      pattern.every((value, i) => value === null ? args[i].length > 0 && !args[i].startsWith("-") : value === args[i]))) return deny();
}
