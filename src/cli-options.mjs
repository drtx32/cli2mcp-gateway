import { parseArgs } from "node:util";
import { configSummary, loadBoxConfig } from "./box-config.mjs";

export function parseGatewayOptions(args, keys) {
  const definitions = {
    "config-file": { type: "string" }, config: { type: "string" },
    "env-dir": { type: "string" }, http: { type: "boolean" }, stdio: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  };
  const { values, tokens } = parseArgs({
    args, options: Object.fromEntries([...keys, "help"].map(key => [key, definitions[key]])),
    strict: true, tokens: true,
  });
  const configs = tokens.filter(token => token.name === "config" || token.name === "config-file");
  if (configs.length > 1) throw new Error("specify --config-file only once (--config is an alias)");
  if (values.http && values.stdio) throw new Error("Cannot use both --http and --stdio at the same time");
  return { configPath: values["config-file"] ?? values.config, envDir: values["env-dir"],
    transportOverride: values.http ? "http" : values.stdio ? "stdio" : undefined,
    help: values.help };
}

export function inspectConfig(command, options, prefix = "cli2mcp-gateway") {
  if (options.help) {
    console.log(`Usage: ${prefix} config check|list --config-file FILE [--env-dir DIR]`);
    return;
  }
  if (!["check", "list"].includes(command)) throw new Error(`unknown config subcommand: ${command ?? "(missing)"}`);
  if (!options.configPath) throw new Error("config subcommand requires --config-file FILE");
  const box = loadBoxConfig(options.configPath, options);
  if (command === "check") {
    console.log(`ok: ${Object.keys(box.config.services).length} services, ${box.config.transport.type} transport`);
    console.log(configSummary(box, { showServiceTargets: false }));
  } else {
    for (const [name, service] of Object.entries(box.config.services)) {
      console.log(`service: ${name}\n  adapter:  ${service.adapter}`);
    }
  }
}
