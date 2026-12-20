import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cliHelp } from "./cli-help.mjs";
import { instanceStderrFile, instanceStdoutFile } from "./runtime/paths.mjs";

const help = cliHelp(process.argv.slice(2));

// The scoped server commands share their implementations with legacy aliases.
const serverAlias = process.argv[2] === "server" &&
  ["serve", "box", "config"].includes(process.argv[3]);
if (serverAlias) process.argv.splice(2, 1);
const prefix = serverAlias ? "cli2mcp-gateway server" : "cli2mcp-gateway";
const args = process.argv.slice(2);
const command = args[0];

function option(name, fallback = undefined, argv = args) {
  const index = argv.indexOf(name);
  return index === -1 ? fallback : argv[index + 1];
}

async function resolveBoxId(ref, callRuntime) {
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
  if (command === "server" && args[1] === "daemon") {
    const { runDaemonCli } = await import("./runtime/daemon-control.mjs");
    await runDaemonCli(args.slice(2));
    return;
  }

  if (command === "server" || command === "client") {
    const { runTransferCli } = await import("./workspace-transfer-cli.mjs");
    await runTransferCli(command, args.slice(1));
    return;
  }
  if (command === "config") {
    const { inspectConfig, parseGatewayOptions } = await import("./cli-options.mjs");
    const subcommand = args[1];
    const rest = subcommand?.startsWith("-") ? args.slice(1) : args.slice(2);
    inspectConfig(subcommand, parseGatewayOptions(rest, ["config-file", "config", "env-dir"]), prefix);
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

  const { callRuntime } = await import("./runtime/client.mjs");
  if (command === "box") {
    const [subcommand, ref, ...rest] = args.slice(1);
    if (subcommand === "up") {
      const { parseGatewayOptions } = await import("./cli-options.mjs");
      const opts = parseGatewayOptions(args.slice(2), ["config-file", "config"]);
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
    const id = await resolveBoxId(required(ref, `box ${subcommand} requires NAME or ID`), callRuntime);
    if (subcommand === "logs") await showLogs(id, rest);
    else {
      if (rest.length) throw new Error("unexpected arguments to box " + subcommand);
      print(await callRuntime(subcommand, { id }));
    }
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

if (help !== null) console.log(help);
else run().catch(error => {
  console.error("error: " + error.message);
  process.exitCode = 1;
});
