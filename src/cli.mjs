import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { addBearerPolicy } from "./bearer-policies.mjs";
import { inspectConfig, parseGatewayOptions } from "./cli-options.mjs";
import { instanceStderrFile, instanceStdoutFile } from "./runtime/paths.mjs";
import { callRuntime } from "./runtime/client.mjs";

const args = process.argv.slice(2);
const command = args[0];

function usage() {
  console.log(`Usage:
  cli2mcp-gateway serve [--config-file FILE] [--http|--stdio]
  cli2mcp-gateway config check|list --config-file FILE
  cli2mcp-gateway token create --policy-file FILE --name NAME --tools TOOL1,TOOL2 --out FILE
  cli2mcp-gateway box up --config-file FILE
  cli2mcp-gateway box list
  cli2mcp-gateway box logs NAME|ID [--tail N] [--follow]
  cli2mcp-gateway box start|stop|restart NAME|ID

Legacy aliases:
  cli2mcp-gateway list
  cli2mcp-gateway create --name NAME --config FILE [--start]
  cli2mcp-gateway get <id>
  cli2mcp-gateway start|stop|restart <id>
  cli2mcp-gateway update <id> --config FILE
  cli2mcp-gateway rename <id> <name>
  cli2mcp-gateway delete <id>
  cli2mcp-gateway logs <id> [--tail N] [--follow]

serve is the foreground server mode. The other commands manage local
HTTP gateway instances through the runtime daemon.

For a CLI service in tool_mode: dual / triple (or legacy CLI_DUAL_TOOL_MODE),
the synthetic _run MCP tool accepts a Gateway-only responseMode argument:
  Prefer structured for expected JSON (e.g. --output json / --format json / --with-content when JSON is expected), text for plain text, and mcp for known native envelopes.
  auto uses per-service auto_json selection or legacy compatibility; with auto_json off, select structured when JSON fields are needed.
  responseMode is Gateway-only, never a CLI argument; native envelopes take precedence. Do not automatically retry uncertain writes.
It is not a CLI flag and is never forwarded to the wrapped command. See the
_run tool description and input schema for exact result/error semantics.
The wrapped CLI's own --help continues to describe its commandPath/args only.`);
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

  if (command === "token" && args[1] === "create") {
    addBearerPolicy(resolve(required(option("--policy-file"), "--policy-file required")), required(option("--name"), "--name required"), required(option("--tools"), "--tools required").split(","), resolve(required(option("--out"), "--out required")));
    console.log("Token created in the requested private output file.");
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
