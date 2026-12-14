import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createToken, tokenCreateUsage } from "./token-cli.mjs";
import { inspectConfig, parseGatewayOptions } from "./cli-options.mjs";
import { instanceStderrFile, instanceStdoutFile } from "./runtime/paths.mjs";
import { callRuntime } from "./runtime/client.mjs";

const args = process.argv.slice(2);
const command = args[0];

const publicHelp = {
  box: ["Usage: cli2mcp-gateway box <command> [options]", "", "Commands:", "  up          Start or update an instance from YAML", "  list        List instances", "  start       Start an instance", "  stop        Stop an instance", "  restart     Restart an instance", "  logs        Read instance logs"],
  "box up": ["Usage: cli2mcp-gateway box up --config-file FILE", "", "Options:", "  --config-file FILE   Box YAML (required; --config is an alias)"],
  "box list": ["Usage: cli2mcp-gateway box list", "", "List daemon-managed instances as JSON."],
  "box start": ["Usage: cli2mcp-gateway box start NAME|ID", "", "Start an existing instance."],
  "box stop": ["Usage: cli2mcp-gateway box stop NAME|ID", "", "Stop an instance without removing its configuration."],
  "box restart": ["Usage: cli2mcp-gateway box restart NAME|ID", "", "Restart an existing instance."],
  "box logs": ["Usage: cli2mcp-gateway box logs NAME|ID [options]", "", "Options:", "  --tail N    Number of lines to show (default: 100)", "  --follow    Stream new logs"],
  config: ["Usage: cli2mcp-gateway config <command> [options]", "", "Commands:", "  check   Validate box YAML", "  list    Show a box configuration summary"],
  "config check": ["Usage: cli2mcp-gateway config check --config-file FILE", "", "Options:", "  --config-file FILE   Box YAML (required; --config is an alias)", "  --env-dir DIR        Base directory for env files"],
  "config list": ["Usage: cli2mcp-gateway config list --config-file FILE", "", "Options:", "  --config-file FILE   Box YAML (required; --config is an alias)", "  --env-dir DIR        Base directory for env files"],
  token: ["Usage: cli2mcp-gateway token <command> [options]", "", "Commands:", "  create   Create a scoped Bearer token"],
  "token create": [tokenCreateUsage],
  serve: ["Usage: cli2mcp-gateway serve [options]", "", "Options:", "  --config-file FILE   Box YAML (--config is an alias)", "  --http               Use Streamable HTTP", "  --stdio              Use standard I/O", "  --env-dir DIR        Base directory for env files"],
};
const legacyHelp = {
  list: "list", create:"create --name NAME --config FILE [--start]", get:"get ID",
  start:"start ID", stop:"stop ID", restart:"restart ID", update:"update ID --config FILE",
  rename:"rename ID NAME", delete:"delete ID", logs:"logs ID [--tail N] [--follow]",
};

function usage() {
  console.log(`Usage: cli2mcp-gateway <command> [options]

Commands:
  box      Manage gateway instances
  config   Check or inspect a box configuration
  token    Create scoped Bearer tokens
  serve    Run a gateway in the foreground

Help:
  cli2mcp-gateway <command> [subcommand] --help
  cli2mcp-gateway help response-mode
  cli2mcp-gateway help legacy

MCP responseMode (Gateway-only):
  In dual / triple tool_mode the synthetic _run MCP tool accepts a Gateway-only responseMode argument.
  It is not a CLI flag and is never forwarded to the wrapped command.
  See the _run tool description and input schema, or run: cli2mcp-gateway help response-mode
  The wrapped CLI's own --help continues to describe its commandPath/args only.`);
}

function showHelp(topic) {
  if (!topic) { usage(); return; }
  if (Object.hasOwn(publicHelp, topic)) {
    console.log([...publicHelp[topic], "", "  -h, --help   Show help"].join("\n"));
    return;
  }
  if (Object.hasOwn(legacyHelp,topic)) {
    console.log("Usage: cli2mcp-gateway " + legacyHelp[topic] + "\n\nThis legacy form remains supported. See: cli2mcp-gateway help legacy");
    return;
  }
  if (topic === "response-mode") {
    console.log(`For a CLI service in tool_mode: dual / triple (or legacy CLI_DUAL_TOOL_MODE),
the synthetic _run MCP tool accepts a Gateway-only responseMode argument:
  Prefer structured for expected JSON (e.g. --output json / --format json / --with-content when JSON is expected), text for plain text, and mcp for known native envelopes.
  auto uses per-service auto_json selection or legacy compatibility; with auto_json off, select structured when JSON fields are needed.
  responseMode is Gateway-only, never a CLI argument; native envelopes take precedence. Do not automatically retry uncertain writes.
It is not a CLI flag and is never forwarded to the wrapped command. See the
_run tool description and input schema for exact result/error semantics.
The wrapped CLI's own --help continues to describe its commandPath/args only.`);
    return;
  }
  if (topic === "legacy") {
    console.log(`Legacy aliases (still supported):
  cli2mcp-gateway list
  cli2mcp-gateway create --name NAME --config FILE [--start]
  cli2mcp-gateway get <id>
  cli2mcp-gateway start|stop|restart <id>
  cli2mcp-gateway update <id> --config FILE
  cli2mcp-gateway rename <id> <name>
  cli2mcp-gateway delete <id>
  cli2mcp-gateway logs <id> [--tail N] [--follow]`);
    return;
  }
  throw Error("Unknown help topic: " + topic);
}

function option(name, fallback = undefined, argv = args) {
  const index = argv.indexOf(name);
  return index === -1 ? fallback : argv[index + 1];
}

async function resolveBoxId(ref) {
  const rows = await callRuntime("list", {});
  const row = rows.find(box => box.id === ref) ?? rows.find(box => box.name === ref);
  return required(row?.id, "instance not found: " + ref);
}

async function showLogs(id, argv) {
  const count = Number(option("--tail", "100", argv));
  if (!Number.isInteger(count) || count < 1) throw new Error("--tail must be a positive integer");
  console.log(renderLogs(id, count));
  if (argv.includes("--follow")) await followLogs(id, count);
}

function required(value, message) {
  if (!value) throw new Error(message);
  return value;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function tail(file, count) {
  if (!existsSync(file)) return "";
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-count).join("\n");
}

function renderLogs(id, count) {
  const stdout = tail(instanceStdoutFile(id), count);
  const stderr = tail(instanceStderrFile(id), count);
  const sections = [];
  if (stdout) sections.push("[stdout]\n" + stdout);
  if (stderr) sections.push("[stderr]\n" + stderr);
  return sections.join("\n") || "(no logs)";
}

async function followLogs(id, count) {
  let last = "";
  while (true) {
    const current = renderLogs(id, count);
    if (current !== last) {
      if (last) process.stdout.write("\x1b[2J\x1b[H");
      console.log(current);
      last = current;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

async function run() {
  if (!command || command === "--help" || command === "-h") {
    usage();
    return;
  }

  if (command === "help") {
    showHelp(args.slice(1).join(" "));
    return;
  }
  if (Object.hasOwn(publicHelp, command) || Object.hasOwn(legacyHelp, command)) {
    const grouped = ["box","config","token"].includes(command);
    const helpAt = args.findIndex(arg => arg === "--help" || arg === "-h");
    if ((grouped && args.length === 1) || helpAt > 0) {
      showHelp(grouped && helpAt > 1 ? command + " " + args[1] : command);
      return;
    }
  }
  if (command === "token") {
    if (!args[1] || ["--help","-h"].includes(args[1])) { console.log(tokenCreateUsage); return; }
    if (args[1] !== "create") throw Error("Unknown token subcommand: " + args[1]);
    await createToken(args.slice(2));
    return;
  }
  if (command === "config") {
    const subcommand = args[1];
    const rest = subcommand?.startsWith("-") ? args.slice(1) : args.slice(2);
    inspectConfig(subcommand, parseGatewayOptions(rest, ["config-file", "config", "env-dir"]));
    return;
  }
  if (command === "box") {
    const [subcommand, ref, ...rest] = args.slice(1);
    if (!subcommand || subcommand === "--help" || subcommand === "-h") {
      console.log("Usage: cli2mcp-gateway box up --config-file FILE | list | logs NAME|ID | start|stop|restart NAME|ID");
      return;
    }
    if (subcommand === "up") {
      const opts = parseGatewayOptions(args.slice(2), ["config-file", "config"]);
      if (opts.help) { console.log("Usage: cli2mcp-gateway box up --config-file FILE"); return; }
      const configPath = resolve(required(opts.configPath, "--config-file is required"));
      print(await callRuntime("up", { configPath }));
      return;
    }
    if (subcommand === "list") {
      if (ref) throw new Error("box list takes no arguments");
      print(await callRuntime("list", {}));
      return;
    }
    if (!["logs", "start", "stop", "restart"].includes(subcommand)) throw new Error("unknown box subcommand: " + subcommand);
    const id = await resolveBoxId(required(ref, `box ${subcommand} requires NAME or ID`));
    if (subcommand === "logs") await showLogs(id, rest);
    else {
      if (rest.length) throw new Error("unexpected arguments to box " + subcommand);
      print(await callRuntime(subcommand, { id }));
    }
    return;
  }
  // Keep the installed launcher and direct server entry on the same parser.
  if (command === "serve") {
    await import("./server.mjs");
    return;
  }
  if (command === "runtime-daemon") {
    const { runRuntimeDaemon } = await import("./runtime/daemon.mjs");
    await runRuntimeDaemon();
    return;
  }

  if (command === "list") {
    print(await callRuntime("list"));
    return;
  }
  if (command === "create") {
    const created = await callRuntime("create", {
      name: required(option("--name"), "--name is required"),
      configPath: required(option("--config"), "--config is required"),
    });
    if (args.includes("--start")) print(await callRuntime("start", { id: created.id }));
    else print(created);
    return;
  }
  if (["start", "stop", "restart", "delete"].includes(command)) {
    const id = required(args[1], `${command} requires <id>`);
    print(await callRuntime(command, { id }, { autoStart: command !== "stop" && command !== "delete" }));
    return;
  }
  if (command === "get") {
    print(await callRuntime("get", { id: required(args[1], "get requires <id>") }));
    return;
  }
  if (command === "rename") {
    print(await callRuntime("rename", {
      id: required(args[1], "rename requires <id>"),
      name: required(args[2], "rename requires <name>"),
    }));
    return;
  }
  if (command === "update") {
    print(await callRuntime("update", {
      id: required(args[1], "update requires <id>"),
      configPath: required(option("--config"), "--config is required"),
    }));
    return;
  }
  if (command === "logs") {
    const id = required(args[1], "logs requires <id>");
    await showLogs(id, args);
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

run().catch(error => {
  console.error("error: " + error.message);
  process.exitCode = 1;
});
