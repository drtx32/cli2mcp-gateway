// cli2mcp-gateway — 双 transport MCP server
//
// Modes:
//   serve                 Stdio transport (本地 brain + 任意 MCP-aware agent)
//   serve --http          HTTP transport (远程共享 + Bearer/OAuth/Auth0)
//
// Architecture:
//   - 业务层 (createServer) 100% 复用
//   - 下游 CLI: 由 src/help-parser.js 内嵌的 schema 推断 + 直接 execa spawn
//     (不再嵌套 cli2mcp npm 包,所有 subcommand 各暴露为独立 MCP tool)
//   - HTTP 路径叠加 OAuth + Bearer + Rate limit + CORS + IP allowlist
//   - stdio 路径叠加 parent-process watchdog + idle timeout

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isValidOAuthClientName, openOAuthClientStore } from "./oauth-client-store.mjs";
import express from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { execa } from "execa";
import { adaptCliResponse } from "./response-adapter.mjs";
import { discoverTools, buildArgv, captureHelp, parseSubcommandNames } from "./help-parser.js";
import { loadBoxConfig, legacyEnvConfig } from "./box-config.mjs";
import { inspectConfig, parseGatewayOptions } from "./cli-options.mjs";
import { aggregateTools, buildDispatchTable, pickUpstreamToolMeta, resolveToolCall } from "./tool-aggregator.mjs";
import { discoverStdioMcp, isStdioMcp } from "./adapters/mcp-stdio.mjs";
import { discoverHttpMcp } from "./adapters/mcp-http.mjs";
import { buildServiceEnv } from "./service-env.mjs";
import { toolCallInfo, withToolCallInfoLog } from "./tool-call-info-log.mjs";
import {
  resolveWorkspaceConfig,
  resolveToolMode,
  workspaceToolSpec,
  appendWorkspaceTool,
  callWorkspace,
  workspaceHelpText,
  startWorkspaceMaintenance,
} from "./workspace.mjs";

import { configureWorkspaceTransfer, TRANSFER_PATH } from "./workspace-transfer.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ===== 1. 环境变量解析(单一来源) =====
const env = {
  PORT:              Number(process.env.PORT || 3100),
  HOST:              process.env.HOST || "127.0.0.1",
  AUTH_MODE:         process.env.AUTH_MODE || "bearer",          // bearer | oauth | both
  MCP_TOKEN:         process.env.MCP_TOKEN || "",
  PUBLIC_ENDPOINT:   (process.env.PUBLIC_ENDPOINT || "").replace(/\/$/, ""),
  OAUTH_ISSUER:      (process.env.OAUTH_ISSUER || "").replace(/\/$/, ""),
  AUTH0_ISSUER:      (process.env.AUTH0_ISSUER || "").replace(/\/$/, ""),
  AUTH0_AUDIENCE:    process.env.AUTH0_AUDIENCE || "",
  AUTH0_REQ_SCOPE:   process.env.AUTH0_REQUIRED_SCOPE || "parsehub:use",
  // OAuth 2.1 password grant uses OAUTH_USERNAME / OAUTH_PASSWORD. We refuse
// to fall back to a default credential — it would make every gateway with
// `AUTH_MODE=oauth` accidentally share the same admin login. Operators must
// set OAUTH_PASSWORD (and ideally OAUTH_USERNAME) explicitly or stick with
// AUTH_MODE=bearer. Check is lazy and only fires when oauth is actually used.
  OAUTH_USERNAME:    process.env.OAUTH_USERNAME || "admin",
  OAUTH_PASSWORD:    process.env.OAUTH_PASSWORD || "", // Empty default; validated below in `resolveOAuthPassword()`.
  OAUTH_CLIENT_STORE_PATH: process.env.OAUTH_CLIENT_STORE_PATH || "",
  OAUTH_CLIENT_MAX_AGE_DAYS: Number(process.env.OAUTH_CLIENT_MAX_AGE_DAYS || 3650),
  ALLOWED_HOSTS:     (process.env.ALLOWED_HOSTS || "").split(",").map(v => v.trim()).filter(Boolean),
  // IP allowlist. Comma-separated, accepts bare IP or IP:port.
  // Examples: "161.33.195.100" or "161.33.195.100:3101,10.0.0.0/8".
  // Empty = allow all (rely on bearer / OAuth alone).
  ALLOWED_IPS:       (process.env.MCP_ALLOWED_IPS || process.env.ALLOWED_IPS || "").split(",").map(v => v.trim()).filter(Boolean),
  CORS_ORIGINS:      (process.env.CORS_ORIGINS || "").split(",").map(v => v.trim()).filter(Boolean),
  MCP_PATH:          process.env.MCP_PATH || "/mcp",
  RATE_LIMIT_RPS:    Number(process.env.RATE_LIMIT_RPS || 20),    // 每 IP 每秒
  RATE_LIMIT_BURST:  Number(process.env.RATE_LIMIT_BURST || 40),
  // Downstream CLI: directly spawned by the gateway (no nested cli2mcp npm
  // package). CLI2MCP_SUBCOMMANDS optionally constrains which subcommands
  // are exposed (comma-separated). Empty = auto-discover from `--help`.
  CLI_COMMAND:       process.env.CLI_COMMAND || process.env.CLI2MCP_COMMAND || "rg",
  CLI_CWD:           resolve(process.env.CLI_CWD || process.env.CLI2MCP_CWD || process.cwd()),
  CLI_SUBCOMMANDS:   (process.env.CLI_SUBCOMMANDS || process.env.CLI2MCP_SUBCOMMANDS || "")
                      .split(",").map(v => v.trim()).filter(Boolean),
  CLI_TIMEOUT_MS:    Number(process.env.CLI_TIMEOUT_MS || 60_000),
  CLI_MAX_OUTPUT_BYTES: Number(process.env.CLI_MAX_OUTPUT_BYTES || 16_000),
  // When true, only expose `<cli>_help` and `<cli>_run`. Skip the recursive
  // per-subcommand tool expansion. Useful for CLIs whose top-level subcommands
  // are just command groupings (e.g. `multica issue create`) and where per-tool
  // schema inference yields empty/incorrect schemas.
  CLI_DUAL_TOOL_MODE: ["1", "true", "yes"].includes(String(process.env.CLI_DUAL_TOOL_MODE || "").toLowerCase()),
  // stdio-only
  STDIO_IDLE_TIMEOUT_SEC: Number(process.env.STDIO_IDLE_TIMEOUT_SEC || 0),
  STDIO_BOOT_TIMEOUT_SEC: Number(process.env.STDIO_BOOT_TIMEOUT_SEC || 0),
};

// Token: 优先级 MCP_TOKEN > AUTH_MODE=oauth 时空 > 随机
// Override env values with box config (only for fields box config actually
// owns). This keeps the rest of the file reading `env.PORT` / `env.HOST`
// etc. without having to thread box.config through every middleware.
// Anything not in box config keeps reading from env (legacy mode).
//
// NOTE: this runs only when actually serving (not for `config check/list`
// subcommands which exit earlier). It must come AFTER `let box = ...`.
function applyBoxConfigToEnv(box) {
  if (box.config.transport?.type && box.config.transport.type !== "stdio") {
    env.PORT = box.config.transport.port;
    env.HOST = box.config.transport.host || "127.0.0.1";
  }
  if (box.config.auth) {
    if (box.config.auth.mode) env.AUTH_MODE = box.config.auth.mode;
    if (box.config.auth.token) env.MCP_TOKEN = box.config.auth.token;
  }
  if (box.config.rate_limit) {
    env.RATE_LIMIT_RPS = box.config.rate_limit.rps ?? env.RATE_LIMIT_RPS;
    env.RATE_LIMIT_BURST = box.config.rate_limit.burst ?? env.RATE_LIMIT_BURST;
  }
  if (box.config.cors) {
    env.CORS_ORIGINS = (box.config.cors.origins || []);
  }
  if (box.config.ip_allowlist && box.config.ip_allowlist.length > 0) {
    // Map ip_allowlist onto the legacy ALLOWED_IPS so the existing middleware
    // continues to work without changes.
    env.ALLOWED_IPS = box.config.ip_allowlist;
  }
  if (box.config.health?.path) {
    env.HEALTH_PATH = box.config.health.path;
  }
  if (box.config.transport?.path) {
    env.MCP_PATH = box.config.transport.path;
  }
}

// ===== 2. CLI 子命令路由 =====
const argv = process.argv.slice(2);
const subcmd = argv[0];

if (!subcmd || subcmd === "--help" || subcmd === "-h") {
  console.log(`Usage:
  node src/server.mjs serve              # Stdio transport (本地)
  node src/server.mjs serve --http       # HTTP transport (远程)
  node src/server.mjs serve --stdio      # 等同于 serve (显式)

Env:
  PORT              HTTP listen port (default 3100)
  HOST              HTTP listen host (default 127.0.0.1)
  AUTH_MODE         bearer | oauth | both (default bearer)
  MCP_TOKEN         static bearer token (default random per boot)
  PUBLIC_ENDPOINT   public https URL (required for OAuth mode)
  CLI_COMMAND       downstream CLI binary (default rg)
  CLI_CWD           working directory passed to the CLI
  CLI_SUBCOMMANDS   optional comma-separated list of subcommands to expose
  CLI_TIMEOUT_MS    per-call CLI timeout (default 60s)
  CLI_MAX_OUTPUT_BYTES  per-call stdout byte cap before truncation (default 16 KB). The synthetic help tool is exempt.
  CLI_DUAL_TOOL_MODE 1|true|yes — skip recursive subcommand tool expansion. Only expose <cli>_help and <cli>_run (the latter executes any subcommand via commandPath+args). Useful when top-level subcommands are command groupings (e.g. multica issue create) and per-tool schema inference yields empty schemas.
  auto_json (box.yaml service option, default false) enables responseMode=auto to add structuredContent {data: parsedValue} for complete valid JSON stdout. Prefer structured for expected JSON (e.g. --output json or --format json), text for plain text, and mcp for known native MCP envelopes. Use auto for configured automatic selection or legacy compatibility; with auto_json off, choose structured when JSON fields are needed. --with-content is JSON only when the command's output is JSON. responseMode is Gateway-only, not a CLI argument. Native envelopes take precedence. Adds a second representation and response cost; leave disabled unless clients benefit.
  _run responseMode (MCP argument; not a CLI flag): auto (default, legacy behavior), text, structured (valid JSON -> structuredContent {data: value}), or mcp (require a native MCP envelope). Complete native MCP envelopes take precedence in every mode.
  _run runs the CLI once. It is not truncated by CLI_MAX_OUTPUT_BYTES; process errors and timeouts remain errors. Do not automatically retry an uncertain write. Native envelope content blocks (including images/audio) are preserved as-is; ordinary text is never guessed to be media. Request logs contain command path, serialized result byte count, and success only (not argument values).
  ALLOWED_HOSTS     Host header allowlist (anti-DNS-rebinding)
  MCP_ALLOWED_IPS   source-IP allowlist (comma-separated; bare IP, IP:port, CIDR)
  CORS_ORIGINS      comma-separated allowed origins
  RATE_LIMIT_RPS    per-IP rate (default 20)
  RATE_LIMIT_BURST  burst size (default 40)
  STDIO_IDLE_TIMEOUT_SEC  stdio path idle exit
  STDIO_BOOT_TIMEOUT_SEC  stdio path boot deadline
`);

  // yaml config-mode help (printed when --config flag is referenced but no subcommand).
  console.log(`
Config file mode:
  node src/server.mjs serve --config /path/to/box.yaml [--http|--stdio] [--env-dir DIR]

  --config PATH    load a multi-service box from a YAML file (recommended)
  --env-dir DIR    base dir for relative env_file paths (default: dir of --config)
  --http | --stdio transport (default: from config; falls back to stdio)

  node src/server.mjs config check --config /path/to/box.yaml    validate + summarize
  node src/server.mjs config list  --config /path/to/box.yaml    print merged services

The legacy single-CLI mode (CLI_COMMAND / CLI_CWD / CLI_SUBCOMMANDS env)
remains supported when --config is omitted.
`);
  process.exit(0);
}

if (subcmd === "config") {
  try {
    inspectConfig(argv[1], parseGatewayOptions(argv.slice(2), ["config-file", "config", "env-dir"]));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  process.exit(0);
}

if (subcmd !== "serve") {
  console.error(`unknown subcommand: ${subcmd}`);
  process.exit(1);
}

const launch = parseGatewayOptions(argv.slice(1), ["config-file", "config", "env-dir", "http", "stdio"]);
if (launch.help) {
  console.log("Usage: cli2mcp-gateway serve [--config-file FILE] [--http|--stdio] [--env-dir DIR]");
  process.exit(0);
}
const box = launch.configPath
  ? loadBoxConfig(launch.configPath, launch)
  : { path: null, config: legacyEnvConfig() };

// Legacy mode: skip the aggregator. The aggregator would otherwise prefix
// every tool name with the service name (e.g. `multica__multica_run`),
// but the legacy single-CLI mode has always exposed tools with their raw
// names (e.g. `multica_run`). Keeping the raw names preserves backward
// compat for any existing client that depends on them. Box.yaml mode
// explicitly opts into namespacing by configuring `naming.separator`.
const usingLegacy = box.path === null;

const wantHttp = (launch.transportOverride ?? box.config.transport.type) !== "stdio";

// Apply box config to env (HTTP transport / auth / rate / cors / ip / health).
// We do this here (just after `let box = ...` and the transport validation)
// so the legacy env-only paths below keep reading from env while the new
// config-file path gets the configured values.
applyBoxConfigToEnv(box);

// Derive endpoint and security state only after box.yaml has been applied.
if (!process.env.PUBLIC_ENDPOINT) {
  env.PUBLIC_ENDPOINT = `http://${env.HOST}:${env.PORT}`;
}
if (!process.env.OAUTH_ISSUER) {
  env.OAUTH_ISSUER = env.PUBLIC_ENDPOINT;
}
if (!["bearer", "oauth", "both", "auth0", "none"].includes(env.AUTH_MODE)) {
  console.error(`AUTH_MODE must be bearer | oauth | both | auth0 | none, got "${env.AUTH_MODE}"`);
  process.exit(1);
}
env.TOKEN = env.MCP_TOKEN
  || (["oauth", "auth0", "none"].includes(env.AUTH_MODE) ? "" : randomBytes(24).toString("base64url"));
const oauthNeeded = ["oauth", "both", "auth0"].includes(env.AUTH_MODE) || Boolean(env.AUTH0_ISSUER);
if (oauthNeeded && !env.PUBLIC_ENDPOINT.startsWith("https://")
    && env.HOST !== "127.0.0.1" && env.HOST !== "localhost") {
  console.error("OAuth public deployments require PUBLIC_ENDPOINT=https://...");
  process.exit(1);
}
if (oauthNeeded && env.AUTH_MODE !== "both" && !Boolean(env.AUTH0_ISSUER)
    && (!env.OAUTH_PASSWORD || env.OAUTH_PASSWORD.length === 0)) {
  console.error("[boot] OAUTH_PASSWORD not set. Refusing to start with insecure default. " +
    "Either set OAUTH_PASSWORD (and OAUTH_USERNAME) in the environment, " +
    "or use AUTH_MODE=bearer / AUTH_MODE=both (no password required).");
  process.exit(1);
}

// ===== 3. 共用层:多 service 工具发现 + 聚合 =====
//
// For each service in the box config, run the adapter's discover() to
// collect its tools. We then merge them under a single namespace (see
// tool-aggregator.mjs). One MCP tool per leaf across all services.
//
// STDIO_BOOT_TIMEOUT_SEC only applies to the initial discovery phase
// (default: 0 = wait forever; we don't want to crash-loop the gateway if
// a service is slow to print --help).

env.STDIO_BOOT_TIMEOUT_SEC = env.STDIO_BOOT_TIMEOUT_SEC ?? 0;

let bootTimeoutHandle = null;
if (env.STDIO_BOOT_TIMEOUT_SEC > 0) {
  bootTimeoutHandle = setTimeout(() => {
    console.error(`[boot] service discovery exceeded ${env.STDIO_BOOT_TIMEOUT_SEC}s — exiting non-zero`);
    process.exit(2);
  }, env.STDIO_BOOT_TIMEOUT_SEC * 1000);
}

/** @type {Record<string, Array<{name: string, description: string, inputSchema: object, dispatch?: object}>>} */
const perServiceTools = {};
/** @type {Record<string, { callTool: (name: string, args: any) => Promise<any>, close: () => Promise<void> }>} */
const perServiceCallers = {};
/** @type {Record<string, ReturnType<typeof resolveWorkspaceConfig>>} workspace runtime per service, or null if not active */
const perServiceWorkspace = {};
const perServiceWorkspaceToolName = {};
let issueWorkspaceUploadTicket; // HTTP-only; configured before accepting requests.
const perServiceUpstreamMcpTools = {};

function cliFailure(kind, message, details = {}) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { error: kind, recoverable: kind !== "invalid_utf8", ...details },
  };
}

function outputStats(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return {}; }
  const bodies = [];
  const addBody = (value) => {
    if (typeof value === "string") bodies.push(createHash("sha256").update(value).digest("hex"));
  };
  if (parsed && !Array.isArray(parsed)) addBody(parsed.content);
  const files = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.files) ? parsed.files : [];
  for (const file of files) addBody(file?.content);
  return {
    fileCount: files.length,
    bodySha256: bodies,
    stdoutSha256: createHash("sha256").update(text).digest("hex"),
  };
}

function jsonOutputRequested(args) {
  return Array.isArray(args) && args.some((arg, i) =>
    arg === "--output=json" || (arg === "--output" && args[i + 1] === "json"));
}

const boxConfigDir = box.path ? dirname(resolve(box.path)) : process.cwd();

/**
 * Build the synthetic `<svc>_help` and `<svc>_run` tool specs. Shape mirrors
 * what help-parser.js emits for `dualToolMode=true`, so server.mjs's call
 * dispatcher can route either path with the same code path.
 *
 * Used when an adapter doesn't natively produce help/run tools but the
 * service is in dual or triple mode. Today that's mcp-stdio and mcp-http.
 */
function syntheticHelpRunSpecs(serviceName, adapter = "cli") {
  const runArgsSchema = adapter === "mcp-stdio" || adapter === "mcp-http"
    ? {
        type: "object",
        additionalProperties: true,
        description: "Named arguments forwarded to the upstream MCP tool.",
      }
    : {
        oneOf: [
          { type: "object", additionalProperties: true },
          { type: "array", items: { type: "string" } },
        ],
        description: "Named arguments or positional strings forwarded to the CLI.",
      };
  const responseModeProperty = adapter === "cli"
    ? {
        responseMode: {
          type: "string",
          enum: ["auto", "text", "structured", "mcp"],
          description: "Choose by expected stdout: Prefer structured for commands expected to return JSON (e.g. --output json, --format json, or --with-content when JSON is expected), especially when complete structured fields are needed. Prefer text for plain-text output. Use mcp for commands known to emit native MCP envelopes. Use auto for service-configured automatic selection or legacy compatibility; with auto_json disabled, explicitly select structured for JSON when structured fields are needed. Native envelopes take precedence in every mode. responseMode is Gateway-only, not CLI args; it is not passed to the CLI. auto_json: true adds structuredContent {data: parsedValue} for valid JSON; structured requires valid JSON and retains the exact text block. Native envelopes preserve typed content blocks. This command executes once; do not automatically retry an uncertain write. _run output is not truncated by max_output_bytes.",
        },
      }
    : {};
  return [
    {
      name: `${serviceName}_help`,
      description:
        `Gateway meta-tool: inspect the wrapped MCP service "${serviceName}". ` +
        `Call with commandPath=["${serviceName}_workspace"] to see gateway-managed workspace help, ` +
        `or pass any sub-path to forward a help-style probe to the underlying service.`,
      inputSchema: {
        type: "object",
        properties: {
          commandPath: {
            type: "array",
            items: { type: "string" },
            description: "Preferred: full command path to drill into.",
          },
          sub: { type: "string", description: "Legacy alias for a single subcommand name. Prefer commandPath." },
          args: { type: "array", items: { type: "string" }, description: "Extra args forwarded verbatim." },
        },
        additionalProperties: false,
      },
      dispatch: { kind: "help" },
    },
    {
      name: `${serviceName}_run`,
      description:
        `Gateway meta-tool: invoke a tool on the wrapped MCP service "${serviceName}" ` +
        `by name. commandPath is forwarded as the underlying tool name; args become the ` +
        `tool arguments. Use this when you need to reach a tool that isn't exposed as ` +
        `a top-level MCP tool (e.g. tool_mode=dual / triple mode). ` +
        (adapter === "cli" ? "responseMode is a Gateway parameter, never a CLI flag; auto_json: true is an opt-in per-service setting for legacy callers. Prefer structured for expected JSON, text for plain text, and mcp for known native envelopes; see the input property for exact behavior." : ""),
      inputSchema: {
        type: "object",
        properties: {
          commandPath: {
            type: "array",
            items: { type: "string" },
            description: "Tool name (one-element array), e.g. ['list_things'].",
          },
          args: runArgsSchema,
          stdin: { type: "string", description: "Optional: piped into the tool's stdin." },
          ...responseModeProperty,
        },
        additionalProperties: false,
      },
      dispatch: { kind: "run" },
    },
  ];
}

/**
 * Apply the configured tool_mode to an mcp-stdio / mcp-http catalog.
 *  - normal: keep every upstream tool as-is.
 *  - dual:   replace the catalog with `<svc>_help` + `<svc>_run`.
 *  - triple: replace the catalog with `<svc>_help` + `<svc>_run` (workspace
 *            is appended separately by the boot loop).
 * Returns the new per-service tool array.
 */
function applyToolModeToMcpCatalog(tools, svc, toolMode, serviceName) {
  if (toolMode === "normal") return tools;
  return syntheticHelpRunSpecs(serviceName, svc.adapter);
}

for (const [serviceName, configuredSvc] of Object.entries(box.config.services)) {
  let svc = configuredSvc;
  if (svc.adapter === "auto") {
    const serviceEnv = buildServiceEnv(process.env, svc.env || {});
    const topHelp = await captureHelp(svc.command, [], svc.timeout_ms, {
      baseArgs: svc.args || [],
      cwd: svc.cwd,
      env: serviceEnv,
    });
    const topCommands = parseSubcommandNames(topHelp);
    const mcpArgs = topCommands.includes("mcp")
      ? [...(svc.args || []), "mcp"]
      : [...(svc.args || [])];
    const detectedMcp = await isStdioMcp({
      name: serviceName,
      command: svc.command,
      args: mcpArgs,
      env: svc.env || {},
      cwd: svc.cwd,
    });
    svc = detectedMcp
      ? { ...svc, adapter: "mcp-stdio", args: mcpArgs }
      : { ...svc, adapter: "cli" };
    box.config.services[serviceName] = svc;
    console.error("[boot] auto adapter " + serviceName + " -> " + svc.adapter +
      (detectedMcp && topCommands.includes("mcp") ? " (mcp subcommand)" : ""));
  }
  if (svc.adapter === "cli") {
    const subcmds = svc.subcommands && svc.subcommands.length > 0 ? svc.subcommands : null;
    // Single source of truth for tool_mode resolution: explicit tool_mode
    // (normal | dual | triple) wins; legacy dual_tool_mode=true ⇒ dual;
    // otherwise normal. Triple mode implies dual-mode tool exposure (only
    // `_help` + `_run`), since per-subcommand recursive tools would explode
    // the third-tool set beyond the documented `help + run + workspace`
    // triplet.
    const toolMode = resolveToolMode(svc);
    let dualMode = toolMode === "dual" || toolMode === "triple";
    let skipRec = false;
    if (typeof svc.skip_recursive === "boolean") {
      skipRec = svc.skip_recursive;
    }
    if (toolMode === "triple") {
      // Triple mode = dual mode + workspace tool. Don't skip-recursive walk
      // — synthetic run can still hit nested subcommands via commandPath.
      skipRec = false;
    }
    perServiceTools[serviceName] = await discoverTools(
      svc.command,
      subcmds,
      {
        dualToolMode: dualMode,
        skipRecursive: skipRec,
        baseArgs: svc.args || [],
        cwd: svc.cwd,
        env: buildServiceEnv(process.env, svc.env || {}),
        helpTimeoutMs: svc.timeout_ms,
      },
    );
  } else if (svc.adapter === "mcp-stdio") {
    const { tools, client, close } = await discoverStdioMcp({
      name: serviceName,
      command: svc.command,
      args: svc.args || [],
      env: svc.env || {},
      cwd: svc.cwd,
    });
    const mcpToolMode = resolveToolMode(svc);
    // Preserve the upstream catalog BEFORE applyToolModeToMcpCatalog replaces
    // it under dual / triple mode. The synthetic help tool needs to list the
    // original upstream tool names so callers know what to pass via
    // `<svc>_run` commandPath. Without this snapshot the help page would only
    // advertise the synthetic `<svc>_help` and `<svc>_run` themselves.
    perServiceUpstreamMcpTools[serviceName] = tools;
    perServiceTools[serviceName] = applyToolModeToMcpCatalog(tools, svc, mcpToolMode, serviceName);
    perServiceCallers[serviceName] = {
      callTool: (name, args) => client.callTool({ name, arguments: args ?? {} }),
      close,
    };
  } else if (svc.adapter === "mcp-http") {
    const { tools, client, close } = await discoverHttpMcp({
      name: serviceName,
      url: svc.url,
      headers: svc.headers || {},
      auth: svc.auth || {},
    });
    const mcpToolMode = resolveToolMode(svc);
    perServiceUpstreamMcpTools[serviceName] = tools;
    perServiceTools[serviceName] = applyToolModeToMcpCatalog(tools, svc, mcpToolMode, serviceName);
    perServiceCallers[serviceName] = {
      callTool: (name, args) => client.callTool({ name, arguments: args ?? {} }),
      close,
    };
  } else {
    console.error(`[boot] adapter "${svc.adapter}" not yet implemented (service: ${serviceName})`);
    process.exit(1);
  }

  // Resolve the managed workspace for this service AFTER discovery so we can
  // attach the synthetic workspace tool (when active) onto the per-service
  // catalog. With no declared path there is nothing to mount. An explicitly
  // configured but invalid path remains a boot-time error.
  let workspaceRuntime = null;
  try {
    workspaceRuntime = resolveWorkspaceConfig(svc.workspace, boxConfigDir, svc);
  } catch (err) {
    console.error(`[boot] ${serviceName}: ${err.message}`);
    process.exit(1);
  }
  if (workspaceRuntime) {
    // Upload is for wrapped CLIs that consume Gateway-local files, not upstream MCP relays.
    workspaceRuntime.allowUpload &&= svc.adapter === "cli";
    const cliNamespace = svc.adapter === "cli"
      ? svc.command.replace(/^.*\//, "").replace(/[^A-Za-z0-9_-]/g, "_")
      : serviceName;
    const workspaceToolName = `${cliNamespace}_workspace`;
    const workspaceTool = workspaceToolSpec(workspaceToolName, workspaceRuntime.allowExtract, wantHttp && workspaceRuntime.allowUpload);
    try {
      appendWorkspaceTool(perServiceTools[serviceName], workspaceTool, {
        toolMode: workspaceRuntime.toolMode,
        adapter: svc.adapter,
      });
    } catch (err) {
      console.error(`[boot] ${serviceName}: ${err.message}`);
      process.exit(1);
    }
    perServiceWorkspaceToolName[serviceName] = workspaceToolName;
    console.error(`[boot] ${serviceName}: workspace active at ${workspaceRuntime.root}` +
      ` (tool_mode=${workspaceRuntime.toolMode})`);
  }
  perServiceWorkspace[serviceName] = workspaceRuntime;
}
if (bootTimeoutHandle) clearTimeout(bootTimeoutHandle);

const aggTools = usingLegacy
  ? Object.values(perServiceTools).flat()  // preserve raw tool names
  : aggregateTools(perServiceTools, box.config.naming);
const toolDispatch = usingLegacy
  ? new Map(aggTools.map(t => [t.name, { serviceName: Object.keys(perServiceTools).find(k => perServiceTools[k].includes(t)), originalName: t.name }]))
  : buildDispatchTable(aggTools);
const tools = aggTools;

if (tools.length === 0) {
  console.error(`[boot] no tools discovered across ${Object.keys(box.config.services).length} service(s). Does each CLI support --help?`);
  process.exit(1);
}
const allowedTools = new Set(tools.map((tool) => tool.name));
const toolByName = new Map(tools.map(tool => [tool.name, tool]));

// 共用业务层:无论 stdio 还是 http 都用这个 createServer
/**
 * Dispatch synthetic `_help` and `_run` calls. Used for both CLI adapters
 * (where help spawns `<cli> [sub] --help` and run spawns the underlying
 * command verbatim) and mcp-stdio / mcp-http adapters (where help synthesises
 * a gateway-managed help page from the preserved upstream catalog and run
 * forwards through the per-service MCP client).
 *
 * Extracted out of createServer so:
 *   - synthetic dispatch runs BEFORE the mcp forwarding branch, preventing an
 *     upstream tool named `<svc>_help` from shadowing the synthetic one;
 *   - the same handler covers every adapter without duplicating logic.
 */
async function dispatchSyntheticCall(tool, dispatch, callArgs, ctxEnv) {
  const svc = box.config.services[dispatch.serviceName];
  const serviceCwd = ctxEnv.serviceCwd;
  const serviceTimeout = ctxEnv.serviceTimeout;
  const serviceMaxBytes = ctxEnv.serviceMaxBytes;
  const serviceEnv = ctxEnv.serviceEnv;
  const kind = tool.dispatch.kind;

  if (kind === "help") {
    const commandPath = Array.isArray(callArgs.commandPath) && callArgs.commandPath.length > 0
      ? callArgs.commandPath
      : (typeof callArgs.sub === "string" && callArgs.sub ? [callArgs.sub] : []);
    // Synthetic gateway-managed workspace help: when the agent asks for the
    // namespaced workspace tool, return our text instead of forwarding to an
    // underlying CLI command. Workspace operations run in the gateway.
    if (commandPath.length === 1 && commandPath[0] === perServiceWorkspaceToolName[dispatch.serviceName] && perServiceWorkspace[dispatch.serviceName]) {
      return { content: [{ type: "text", text: workspaceHelpText(perServiceWorkspaceToolName[dispatch.serviceName], perServiceWorkspace[dispatch.serviceName].allowExtract, wantHttp && perServiceWorkspace[dispatch.serviceName].allowUpload) }] };
    }
    if (svc.adapter === "mcp-stdio" || svc.adapter === "mcp-http") {
      const commandPathText = commandPath.length > 0 ? ` ${commandPath.join(" ")}` : "";
      // Build the synthetic MCP help page from the preserved upstream
      // catalog (recorded before applyToolModeToMcpCatalog replaced it
      // under dual / triple mode). In normal mode this is the same as the
      // active catalog. Callers use these names with `<svc>_run`.
      const upstream = perServiceUpstreamMcpTools[dispatch.serviceName] || [];
      const selected = commandPath.length === 1
        ? upstream.find(t => t.name === commandPath[0])
        : null;
      const toolLines = selected
        ? [
            `Tool: ${selected.name}`,
            `Description: ${(selected.description || "").split(/\r?\n/)[0].slice(0, 160)}`,
            "Input schema:",
            "```json",
            JSON.stringify(selected.inputSchema || {}, null, 2),
            "```",
          ]
        : commandPath.length === 0
          ? upstream.map(t => {
              const schema = t.inputSchema || {};
              const properties = Object.keys(schema.properties || {});
              const required = Array.isArray(schema.required) ? schema.required : [];
              const summary = [
                properties.length > 0 ? `props: ${properties.join(", ")}` : null,
                required.length > 0 ? `required: ${required.join(", ")}` : null,
              ].filter(Boolean).join("; ");
              return `  - ${t.name}: ${(t.description || "").split(/\r?\n/)[0].slice(0, 160)}${summary ? ` (${summary})` : ""}`;
            })
          : upstream.map(t =>
              `  - ${t.name}: ${(t.description || "").split(/\r?\n/)[0].slice(0, 160)}`,
            );
      const lines = [
        `Help for MCP service "${dispatch.serviceName}"${commandPathText}.`,
        `Adapter: ${svc.adapter}.`,
        `Tool mode: ${resolveToolMode(svc)}.`,
        "",
        selected ? "Selected upstream tool:" : "Available upstream tools (use `<svc>_run` with commandPath=['<tool_name>']):",
        ...toolLines,
      ];
      let text = lines.join("\n");
      const workspaceSection = (commandPath.length === 0 && perServiceWorkspace[dispatch.serviceName])
        ? "\n\n---\n\n" + workspaceHelpText(perServiceWorkspaceToolName[dispatch.serviceName], perServiceWorkspace[dispatch.serviceName].allowExtract, wantHttp && perServiceWorkspace[dispatch.serviceName].allowUpload)
        : "";
      text += workspaceSection;
      if (text.length > serviceMaxBytes) {
        text = text.slice(0, serviceMaxBytes) +
          `\n\n[TRUNCATED: help was ${text.length} bytes, only first ${serviceMaxBytes} shown.]`;
      }
      return { content: [{ type: "text", text }] };
    }
    const argv = [...(svc.args || [])];
    if (commandPath.length > 0) argv.push(...commandPath);
    argv.push("--help");
    if (Array.isArray(callArgs.args)) argv.push(...callArgs.args);
    const r = await execa(svc.command, argv, {
      cwd: serviceCwd,
      timeout: serviceTimeout,
      reject: false,
      env: serviceEnv,
      extendEnv: false,
    });
    const commandPathText = commandPath.length > 0 ? ` ${commandPath.join(" ")}` : "";
    let text = (r.stdout || r.stderr || "").trim()
      || `(${svc.command}${commandPathText} --help produced no output)`;
    if (text.length > serviceMaxBytes) {
      const hint = `\n\n[TRUNCATED: help was ${text.length} bytes, only first ${serviceMaxBytes} shown. Pass a narrower commandPath to see less.]`;
      text = text.slice(0, serviceMaxBytes) + hint;
    }
    const target = `${svc.command}${commandPathText} --help`;
    const header = [
      `Help for ${svc.command}${commandPathText}.`,
      `Use this meta-tool to inspect the CLI, or pass "commandPath" (preferred) or "sub" plus "args" to drill down into a command help page. The raw help below documents CLI arguments only.`,
      `Choose responseMode based on expected output: Prefer structured for commands expected to return JSON (e.g. --output json, --format json, or --with-content when JSON is expected), especially when complete structured fields are needed. Prefer text for plain-text output. Use mcp for commands known to emit native MCP envelopes. Use auto for service-configured automatic selection or legacy compatibility; with auto_json disabled, explicitly select structured for JSON when structured fields are needed. Native envelopes take precedence in every mode. responseMode is a Gateway-only parameter. It is Gateway-only, not CLI args, and is not passed to the CLI. The CLI command executes once; do not automatically retry an uncertain write.`,
      `structured requires valid JSON (including arrays/scalars/null) and returns {data: value} plus unchanged stdout text; mcp requires one complete native envelope. Native envelopes take precedence in every mode and preserve typed blocks.`,
      `The CLI executes once. Do not automatically retry an uncertain write. _run returns complete stdout without the max_output_bytes cap; concrete leaf tools are capped and can return output_limit errors. Request logs include command path/result_bytes/success, not argument values.`,
      `Raw output from ${target}:`,
    ].join("\n");
    const workspaceSection = (commandPath.length === 0 && perServiceWorkspace[dispatch.serviceName])
      ? "\n\n---\n\n" + workspaceHelpText(perServiceWorkspaceToolName[dispatch.serviceName], perServiceWorkspace[dispatch.serviceName].allowExtract, wantHttp && perServiceWorkspace[dispatch.serviceName].allowUpload)
      : "";
    return { content: [{ type: "text", text: `${header}\n\n${text}${workspaceSection}` }] };
  }

  if (kind === "run") {
    if (svc.adapter === "mcp-stdio" || svc.adapter === "mcp-http") {
      const caller = perServiceCallers[dispatch.serviceName];
      if (!caller) {
        throw new Error(`MCP client missing for service ${dispatch.serviceName}`);
      }
      const commandPath = Array.isArray(callArgs.commandPath) ? callArgs.commandPath : [];
      const upstreamName = commandPath[0];
      if (!upstreamName) {
        return {
          isError: true,
          content: [{ type: "text", text: `${dispatch.serviceName}_run requires commandPath=['<tool_name>'] for MCP adapters.` }],
        };
      }
      const args = callArgs.args;
      if (Array.isArray(args)) {
        throw new Error("Invalid args for MCP adapter: expected object, received array");
      }
      const result = await caller.callTool(upstreamName, args);
      const blocks = result.content || [];
      const textBlocks = blocks.filter(c => c.type === "text");
      const otherBlocks = blocks.filter(c => c.type !== "text");
      let text = textBlocks.map(c => c.text).join("\n");
      if (text.length > serviceMaxBytes) {
        text = text.slice(0, serviceMaxBytes) +
          `\n\n[TRUNCATED: text output was ${text.length} bytes, only first ${serviceMaxBytes} shown.]`;
      }
      const outBlocks = text.length > 0 ? [{ type: "text", text }] : [];
      outBlocks.push(...otherBlocks);
      return {
        content: outBlocks,
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
        isError: Boolean(result.isError),
      };
    }
    const argv = [...(svc.args || [])];
    const commandPath = Array.isArray(callArgs.commandPath) ? callArgs.commandPath : [];
    if (commandPath.length > 0) argv.push(...commandPath);
    if (Array.isArray(callArgs.args)) argv.push(...callArgs.args);
    const startedAt = process.hrtime.bigint();
    let r;
    try {
      r = await execa(svc.command, argv, {
        cwd: serviceCwd,
        timeout: serviceTimeout,
        reject: false,
        env: serviceEnv,
        extendEnv: false,
        encoding: "buffer",
        input: typeof callArgs.stdin === "string" ? callArgs.stdin : undefined,
      });
    } catch (error) {
      const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      if (error.timedOut || error.code === "ETIMEDOUT") {
        const timeoutStdout = Buffer.isBuffer(error.stdout) ? error.stdout.length : Buffer.byteLength(error.stdout || "");
        const timeoutStderr = Buffer.isBuffer(error.stderr) ? error.stderr.length : Buffer.byteLength(error.stderr || "");
        return cliFailure("timeout", `Command timed out after ${serviceTimeout} ms; retry with a narrower request.`, {
          timeoutMs: serviceTimeout,
          elapsedMs: Math.round(elapsedMs),
          stdoutBytes: timeoutStdout,
          stderrBytes: timeoutStderr,
          exitCode: error.exitCode ?? null,
          recoverable: true,
        });
      }
      throw error;
    }
    const elapsedMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6);
    const stdoutBuffer = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout || "");
    const stderrBuffer = Buffer.isBuffer(r.stderr) ? r.stderr : Buffer.from(r.stderr || "");
    const stdoutBytes = stdoutBuffer.length;
    const stderrBytes = stderrBuffer.length;
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(stdoutBuffer);
    } catch {
      return cliFailure("invalid_utf8", "Command output is not valid UTF-8; retry with a text or JSON output mode.", {
        stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs,
      });
    }
    if (r.timedOut) {
      return cliFailure("timeout", `Command timed out after ${serviceTimeout} ms; retry with a narrower request.`, {
        timeoutMs: serviceTimeout, stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs, recoverable: true,
      });
    }
    if (r.exitCode !== 0) {
      return cliFailure("command_failed", `Command failed with exit code ${r.exitCode}.`, {
        stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs,
      });
    }
    // One execution feeds a shared response adapter. _run output remains
    // uncapped by max_output_bytes and is never replayed for continuation.
    return adaptCliResponse({
      text,
      responseMode: callArgs.responseMode || "auto",
      legacyJsonOutput: jsonOutputRequested(callArgs.args),
      autoJson: svc.auto_json === true,
      fail: (kind, message, details = {}) => cliFailure(kind, message, {
        stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs, ...details,
      }),
    });
  }

  throw new Error(`dispatchSyntheticCall: unknown dispatch kind "${kind}"`);
}

function createServer() {
  const server = new Server(
    { name: "cli2mcp-gateway", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    // Forward whatever the owning upstream advertised alongside the tool
    // (title / outputSchema / annotations / icons / _meta) on top of the three
    // core fields. pickUpstreamToolMeta never returns `name`, `inputSchema` or
    // `dispatch`, so the gateway-internal routing hint stays private while a
    // downstream client still sees the full tool contract. It also never
    // returns `execution` — see UPSTREAM_TOOL_META_FIELDS for why a task
    // support declaration must not be proxied we cannot honour.
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...pickUpstreamToolMeta(tool),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    let info = String(request.params?.name || "unknown").slice(0, 256);
    return withToolCallInfoLog(() => info, async () => {
        const { name, arguments: callArgs = {} } = request.params;
        const tool = toolByName.get(name);
        if (!tool) throw new Error(`Tool not allowlisted: ${name}`);

        // Look up the owning service from the dispatch table so per-call
        // dispatch (CLI command, cwd, timeout, env) comes from box config.
        const dispatch = toolDispatch.get(name);
        if (!dispatch) throw new Error(`Tool dispatch missing: ${name}`);
        // Log only the command/subcommand path. Never include callArgs.args,
        // positional values, stdin, or any other user-supplied parameter values.
        info = toolCallInfo(name, tool, callArgs);
        const svc = box.config.services[dispatch.serviceName];
        if (!svc) throw new Error(`Service not found for tool ${name}: ${dispatch.serviceName}`);
        const serviceCwd = svc.cwd || env.CLI_CWD;
        const serviceTimeout = svc.timeout_ms || env.CLI_TIMEOUT_MS;
        const serviceMaxBytes = svc.max_output_bytes || env.CLI_MAX_OUTPUT_BYTES;
        const serviceEnv = buildServiceEnv(process.env, svc.env || {});

        // Synthetic "workspace" tool: read-only managed workspace. Returns a
        // JSON-serialisable result envelope (dir / list / stat) directly, or an
        // MCP content array (read with image blocks for PNG / JPEG / etc.). The
        // workspace runtime was resolved at boot per-service; if it's null here,
        // it means workspace is not active and the synthetic spec wouldn't be exposed
        // — any caller that managed to reach this branch is a server bug.
        //
        // Intercept BEFORE the mcp-stdio/mcp-http forwarding branch so an
        // upstream MCP that happens to expose its own tool called `workspace`
        // cannot shadow the gateway's local synthetic one.
        if (tool.dispatch && tool.dispatch.kind === "workspace") {
          const runtime = perServiceWorkspace[dispatch.serviceName];
          if (!runtime) {
            throw new Error(
              `workspace tool dispatched for service "${dispatch.serviceName}" ` +
              `but workspace runtime is not active — server bug.`,
            );
          }
          if (callArgs.subcommand === "upload") {
            if (!runtime.allowUpload || !issueWorkspaceUploadTicket) {
              return { isError: true, content: [{ type: "text", text: "Workspace upload is not enabled." }] };
            }
            if (!extra?.authInfo?.scopes?.includes("tools:write")) {
              return { isError: true, content: [{ type: "text", text: "Workspace upload requires tools:write." }] };
            }
            if (Object.keys(callArgs).some(key => key !== "subcommand" && key !== "mediaType")) {
              return { isError: true, content: [{ type: "text", text: "Upload only accepts mediaType." }] };
            }
            try {
              const ticket = issueWorkspaceUploadTicket(dispatch.serviceName, callArgs.mediaType);
              return { content: [{ type: "text", text: JSON.stringify({
                ...ticket, url: env.PUBLIC_ENDPOINT + ticket.path,
              }) }] };
            } catch (err) {
              return { isError: true, content: [{ type: "text", text: err.message }] };
            }
          }
          const result = await callWorkspace(runtime, callArgs);
          // `dir` / `list` / `stat` / `extract` return plain objects — wrap them in text
          // so the MCP response is well-formed. `read` returns a content array
          // directly.
          if (Array.isArray(result?.content)) {
            return result;
          }
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        }

        // Synthetic "help" tool (CLI adapter: `<cli> [sub] --help`) and
        // synthetic "run" tool (CLI adapter: `<cli> <commandPath...> <args...>`):
        // execute the underlying CLI verbatim. Same shape works for both — see
        // the dispatch.kind branches below for adapter-specific handling.
        //
        // For mcp-stdio / mcp-http adapters, dispatch.kind=help synthesises a
        // gateway-managed help page from the preserved upstream catalog (see
        // upstreamMcpCatalog map below) and dispatch.kind=run forwards to the
        // per-service MCP client using commandPath[0] as the upstream tool name
        // and callArgs.args (object or array) as the tool arguments.
        //
        // We intercept these BEFORE the mcp forwarding branch so an MCP upstream
        // tool with an awkward name such as `svc_help` cannot shadow the gateway's
        // local synthetic one — and so the synthetic handlers don't fall through
        // to "forward upstream as svc_help".
        if (tool.dispatch && (tool.dispatch.kind === "help" || tool.dispatch.kind === "run")) {
          return await dispatchSyntheticCall(tool, dispatch, callArgs, { serviceCwd, serviceTimeout, serviceMaxBytes, serviceEnv });
        }

        // mcp-stdio adapter: forward the call through the per-service MCP client
        // we set up at boot. No subprocess spawn here — the stdio MCP server is
        // already running, we just round-trip the JSON-RPC.
        if (svc.adapter === "mcp-stdio" || svc.adapter === "mcp-http") {
          const caller = perServiceCallers[dispatch.serviceName];
          if (!caller) {
            throw new Error(`MCP client missing for service ${dispatch.serviceName}`);
          }
          const result = await caller.callTool(dispatch.originalName || tool.originalName || name, callArgs);
          // Forward upstream content blocks faithfully.  Earlier versions of this
          // adapter flattened everything to text and stringified non-text blocks
          // as `[image]`, which silently broke image / audio / binary tools.
          // Now we preserve each block's type and payload so a tool that returns
          // {type: "image", mimeType, data} stays an image content block on the
          // way out.  Text blocks still pass through the legacy max-bytes cap.
          const blocks = result.content || [];
          const textBlocks = blocks.filter(c => c.type === "text");
          const otherBlocks = blocks.filter(c => c.type !== "text");
          let text = textBlocks.map(c => c.text).join("\n");
          if (text.length > serviceMaxBytes) {
            const hint = `\n\n[TRUNCATED: text output was ${text.length} bytes, only first ${serviceMaxBytes} shown.]`;
            text = text.slice(0, serviceMaxBytes) + hint;
          }
          const outBlocks = text.length > 0 ? [{ type: "text", text }] : [];
          outBlocks.push(...otherBlocks);
          return {
            content: outBlocks,
            ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
            isError: Boolean(result.isError),
          };
        }

        // Synthetic "help" / "run" dispatch lives in dispatchSyntheticCall below so
        // the same handler covers CLI and MCP adapters — and crucially so the
        // synthetic routes are evaluated BEFORE the mcp-stdio / mcp-http
        // forwarding branch (an upstream tool named `<svc>_help` would otherwise
        // shadow the synthetic one).
        if (tool.dispatch && (tool.dispatch.kind === "help" || tool.dispatch.kind === "run")) {
          return await dispatchSyntheticCall(tool, dispatch, callArgs, { serviceCwd, serviceTimeout, serviceMaxBytes, serviceEnv });
        }

        const argv = [...(svc.args || [])];
        const commandPath = Array.isArray(tool.dispatch.commandPath)
          ? tool.dispatch.commandPath
          : (tool.dispatch.subcommand ? [tool.dispatch.subcommand] : []);
        if (commandPath.length > 0) argv.push(...commandPath);
        try {
          argv.push(...buildArgv(tool.dispatch.shape, callArgs));
        } catch (error) {
          return { content: [{ type: "text", text: error.message }], isError: true };
        }
        const startedAt = process.hrtime.bigint();
        let r;
        try {
          r = await execa(svc.command, argv, {
            cwd: serviceCwd,
            timeout: serviceTimeout,
            reject: false,
            env: serviceEnv,
            extendEnv: false,  // strip parent process env (incl. hermes task tokens) — see service-env.mjs
            encoding: "buffer",
            input: typeof callArgs.stdin === "string" ? callArgs.stdin : undefined,
          });
        } catch (error) {
          const elapsedMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6);
          if (error.timedOut || error.code === "ETIMEDOUT") {
            const timeoutStdout = Buffer.isBuffer(error.stdout) ? error.stdout.length : Buffer.byteLength(error.stdout || "");
            const timeoutStderr = Buffer.isBuffer(error.stderr) ? error.stderr.length : Buffer.byteLength(error.stderr || "");
            return cliFailure("timeout", `Command timed out after ${serviceTimeout} ms; retry with narrower arguments.`, {
              timeoutMs: serviceTimeout, elapsedMs, stdoutBytes: timeoutStdout, stderrBytes: timeoutStderr,
              exitCode: error.exitCode ?? null, recoverable: true,
            });
          }
          throw error;
        }
        const elapsedMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6);
        const stdoutBuffer = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout || "");
        const stderrBuffer = Buffer.isBuffer(r.stderr) ? r.stderr : Buffer.from(r.stderr || "");
        const stdoutBytes = stdoutBuffer.length;
        const stderrBytes = stderrBuffer.length;
        let text;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(stdoutBuffer);
        } catch {
          return cliFailure("invalid_utf8", "Command output is not valid UTF-8.", {
            stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs,
          });
        }
        if (r.timedOut) {
          return cliFailure("timeout", `Command timed out after ${serviceTimeout} ms; retry with narrower arguments.`, {
            timeoutMs: serviceTimeout, stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs, recoverable: true,
          });
        }
        if (r.exitCode !== 0) {
          return cliFailure("command_failed", `Command failed with exit code ${r.exitCode}.`, {
            stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs,
          });
        }

        // Truncate very large stdout. Help tool already short-circuited above and
        // is exempt; every other tool gets the same budget.
        if (stdoutBytes > serviceMaxBytes) {
          return cliFailure("output_limit", `Command output is ${stdoutBytes} bytes; limit is ${serviceMaxBytes}.`, {
            stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs,
            maxOutputBytes: serviceMaxBytes, recoverable: true, ...outputStats(text),
          });
        }
        // Leaf tools share auto-mode adaptation with synthetic _run. Only _run
        // exposes responseMode; leaf behavior remains byte-for-byte compatible.
        return adaptCliResponse({
          text,
          responseMode: "auto",
          legacyJsonOutput: jsonOutputRequested(argv),
          fail: (kind, message, details = {}) => cliFailure(kind, message, {
            stdoutBytes, stderrBytes, exitCode: r.exitCode, elapsedMs, ...details,
          }),
        });
    });
  });
  return server;
}

// ===== 4. transport:stdio =====

async function runStdio() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const workspaceMaintenance = startWorkspaceMaintenance(Object.values(perServiceWorkspace));

  let shuttingDown = false;
  let idleTimer;
  const shutdown = async (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[stdio] ${reason} — shutting down`);
    clearInterval(parentCheckInterval);
    clearTimeout(idleTimer);
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    forceExit.unref();
    await Promise.allSettled([server.close(), workspaceMaintenance.close()]);
    clearTimeout(forceExit);
    process.exit(0);
  };
  const parentCheckInterval = setInterval(() => {
    if (process.ppid === 1) void shutdown("parent process gone");
  }, 5_000);
  parentCheckInterval.unref();
  process.stdin.on("end", () => void shutdown("stdin EOF"));

  if (env.STDIO_IDLE_TIMEOUT_SEC > 0) {
    const resetIdleTimer = () => {
      if (shuttingDown) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => void shutdown(`idle ${env.STDIO_IDLE_TIMEOUT_SEC}s`),
        env.STDIO_IDLE_TIMEOUT_SEC * 1000,
      );
      idleTimer.unref();
    };
    resetIdleTimer();
    process.stdin.on("data", resetIdleTimer);
  }
  process.on("SIGINT", () => void shutdown("received SIGINT"));
  process.on("SIGTERM", () => void shutdown("received SIGTERM"));

  console.error(`[stdio] cli2mcp-gateway (stdio) — tools=${[...allowedTools].join(", ")}`);
}

// ===== 5. transport:http =====

async function runHttp() {
  // ----- 5.1 OAuth / Auth0 state -----
  const clientStore = openOAuthClientStore(env.OAUTH_CLIENT_STORE_PATH, {
    maxAgeDays: env.OAUTH_CLIENT_MAX_AGE_DAYS,
  });
  const oauthClients = clientStore?.clients || new Map();
  const authorizationCodes = new Map();
  const oauthTokens = new Map();

  function hashVerifier(v) { return createHash("sha256").update(v).digest("base64url"); }
  function safeEqual(left, right) {
    const a = Buffer.from(left);
    const b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  function validRedirectUris(uris) {
    return Array.isArray(uris) && uris.length > 0 && uris.every(u => {
      try {
        const url = new URL(u);
        return url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
      } catch { return false; }
    });
  }
  function issueAccessToken(clientId, scope = "tools:read tools:write") {
    const token = randomBytes(32).toString("base64url");
    oauthTokens.set(token, { clientId, scope, expiresAt: Date.now() + 3600_000 });
    return token;
  }

  const auth0Jwks = env.AUTH0_ISSUER
    ? createRemoteJWKSet(new URL(`${env.AUTH0_ISSUER}/.well-known/jwks.json`))
    : null;

  async function auth0Authorized(supplied) {
    if (!auth0Jwks || !env.AUTH0_AUDIENCE) return false;
    try {
      const { payload } = await jwtVerify(supplied, auth0Jwks, {
        issuer: `${env.AUTH0_ISSUER}/`,
        audience: env.AUTH0_AUDIENCE,
      });
      const scopes = String(payload.scope || "").split(/\s+/).filter(Boolean);
      return scopes.includes(env.AUTH0_REQ_SCOPE) ? scopes : false;
    } catch (error) {
      console.warn(`Auth0 token rejected: ${error.code || error.message}`);
      return false;
    }
  }

  async function authorized(req, res) {
    const header = req.headers.authorization || "";
    const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
    const bearerOk = ["bearer", "both"].includes(env.AUTH_MODE) && env.TOKEN && safeEqual(supplied, env.TOKEN);
    const oauthToken = oauthTokens.get(supplied);
    const oauthOk = oauthNeeded && oauthToken && oauthToken.expiresAt > Date.now();
    const auth0Ok = await auth0Authorized(supplied);
    if (!bearerOk && !oauthOk && !auth0Ok) {
      const metadata = `${env.PUBLIC_ENDPOINT}/.well-known/oauth-protected-resource`;
      const challenge = oauthNeeded
        ? `Bearer realm="cli2mcp-gateway", resource_metadata="${metadata}"`
        : `Bearer realm="cli2mcp-gateway"`;
      res.status(401).set("WWW-Authenticate", challenge).json({ error: "unauthorized" });
      return false;
    }
    const scopes = bearerOk ? ["tools:write"] : [
      ...new Set([...(oauthOk ? String(oauthToken.scope || "").split(/\s+/) : []), ...(auth0Ok || [])]),
    ];
    req.auth = { token: "", clientId: "gateway", scopes };
    return true;
  }

  // ----- 5.2 Express app -----
  const app = createMcpExpressApp({
    host: env.HOST,
    ...(env.ALLOWED_HOSTS.length ? { allowedHosts: env.ALLOWED_HOSTS } : {}),
  });
  app.use(express.urlencoded({ extended: false }));

  // CORS(显式 allowlist)
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && (env.CORS_ORIGINS.length === 0 || env.CORS_ORIGINS.includes(origin))) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
      res.set("Access-Control-Expose-Headers", "Mcp-Session-Id");
      res.set("Access-Control-Max-Age", "86400");
    }
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  // Rate limit(per-IP token bucket,内存实现,不引外部依赖)
  const rateBuckets = new Map();
  const healthPath = env.HEALTH_PATH || "/health";
  app.use((req, res, next) => {
    if (req.path === healthPath) return next();  // health 不限流
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    let bucket = rateBuckets.get(ip);
    if (!bucket) {
      bucket = { tokens: env.RATE_LIMIT_BURST, lastRefill: now };
      rateBuckets.set(ip, bucket);
    }
    const elapsed = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(env.RATE_LIMIT_BURST, bucket.tokens + elapsed * env.RATE_LIMIT_RPS);
    bucket.lastRefill = now;
    if (bucket.tokens < 1) {
      res.status(429).set("Retry-After", "1").json({ error: "rate_limited" });
      return;
    }
    bucket.tokens -= 1;
    next();
  });
  setInterval(() => {
    const cutoff = Date.now() - 5 * 60_000;
    for (const [ip, _] of rateBuckets) {
      if (rateBuckets.get(ip).lastRefill < cutoff) rateBuckets.delete(ip);
    }
  }, 5 * 60_000).unref();

  // ===== IP allowlist (env.MCP_ALLOWED_IPS / env.ALLOWED_IPS) =====
  // When set, drops requests whose socket remote address doesn't match any
  // entry. Entries may be:
  //   "1.2.3.4"             — exact IP
  //   "1.2.3.4:3101"        — exact IP:port (both must match)
  //   "10.0.0.0/8"          — CIDR (IPv4 only for now; IPv6 /nn supported)
  // Comparison handles IPv4-mapped IPv6 (::ffff:1.2.3.4).
  function ipToBigInt(ip) {
    // Returns a number for IPv4, bigint for IPv6. /0 catch-all returns null.
    if (ip.includes(":")) {
      // IPv6
      if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return 0n;
      const parts = ip.split("::");
      const head = (parts[0] || "").split(":").filter(Boolean);
      const tail = (parts[1] || "").split(":").filter(Boolean);
      const fill = 8 - head.length - tail.length;
      if (fill < 0) return null;
      const full = [...head, ...Array(fill).fill("0"), ...tail];
      const normalized = full.map(p => p.padStart(4, "0")).join("");
      try { return BigInt("0x" + normalized); } catch { return null; }
    }
    // IPv4
    const octets = ip.split(".");
    if (octets.length !== 4) return null;
    let v = 0n;
    for (const o of octets) {
      const n = Number(o);
      if (!Number.isInteger(n) || n < 0 || n > 255) return null;
      v = (v << 8n) | BigInt(n);
    }
    return v;
  }
  function ipv4MappedToV4(ip) {
    // ::ffff:1.2.3.4 -> 1.2.3.4
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    return m ? m[1] : ip;
  }
  const allowedIpRules = env.ALLOWED_IPS.map(entry => {
    let cidr = null;
    let port = null;
    let bare = null;
    if (entry.includes("/")) {
      const [base, prefixStr] = entry.split("/");
      const prefix = Number(prefixStr);
      if (!Number.isInteger(prefix)) return null;
      const ipNum = ipToBigInt(ipv4MappedToV4(base));
      if (ipNum === null) return null;
      const isV6 = base.includes(":");
      const maxBits = isV6 ? 128 : 32;
      if (prefix < 0 || prefix > maxBits) return null;
      const mask = ((1n << BigInt(maxBits - prefix)) - 1n) ^ ((1n << BigInt(maxBits)) - 1n);
      cidr = { ipNum, mask, isV6 };
    } else if (entry.includes(":")) {
      // Could be IP:port (IPv4) or bare IPv6
      const lastColon = entry.lastIndexOf(":");
      const maybePort = Number(entry.slice(lastColon + 1));
      if (Number.isInteger(maybePort) && maybePort >= 0 && maybePort <= 65535
          && !entry.slice(0, lastColon).includes(":")) {
        // IPv4:port
        const ipNum = ipToBigInt(entry.slice(0, lastColon));
        if (ipNum === null) return null;
        bare = { ipNum, port: maybePort };
      } else {
        // Bare IPv6
        const ipNum = ipToBigInt(entry);
        if (ipNum === null) return null;
        bare = { ipNum, port: null };
      }
    } else {
      // Bare IPv4 (possibly with :port)
      const lastColon = entry.lastIndexOf(":");
      if (lastColon >= 0) {
        const maybePort = Number(entry.slice(lastColon + 1));
        if (Number.isInteger(maybePort) && maybePort >= 0 && maybePort <= 65535) {
          const ipNum = ipToBigInt(entry.slice(0, lastColon));
          if (ipNum === null) return null;
          bare = { ipNum, port: maybePort };
          return bare;
        }
      }
      const ipNum = ipToBigInt(entry);
      if (ipNum === null) return null;
      bare = { ipNum, port: null };
    }
    return cidr || bare;
  }).filter(Boolean);

  if (allowedIpRules.length > 0) {
    app.use((req, res, next) => {
      const remote = req.ip || req.socket.remoteAddress || "";
      const clientIp = ipv4MappedToV4(remote);
      const clientPort = req.socket.remotePort;
      const clientNum = ipToBigInt(clientIp);
      const matched = allowedIpRules.some(rule => {
        if (rule.mask !== undefined) {
          // CIDR
          const sameFamily = (rule.isV6 && clientIp.includes(":"))
            || (!rule.isV6 && !clientIp.includes(":"));
          if (!sameFamily) return false;
          return clientNum !== null && (clientNum & rule.mask) === rule.ipNum;
        }
        // Bare / IP:port
        if (clientNum === null || clientNum !== rule.ipNum) return false;
        if (rule.port !== null && rule.port !== clientPort) return false;
        return true;
      });
      if (!matched) {
        res.status(403).json({ error: "ip_not_allowed" });
        return;
      }
      next();
    });
  }

  const workspaceNames = process.env.CLI2MCP_TRANSFER_WORKSPACES;
  if ((workspaceNames?.trim() || Object.values(perServiceWorkspace).some(runtime => runtime?.allowUpload)) && [env.MCP_PATH, healthPath].some(
    path => path === TRANSFER_PATH || path.startsWith(TRANSFER_PATH + "/")
  )) throw new Error("transfer route conflicts with an existing HTTP route");
  const transfer = await configureWorkspaceTransfer(app, perServiceWorkspace, {
    workspaceNames,
    socketPath: process.env.CLI2MCP_TRANSFER_SOCKET,
    mediaFormats: process.env.CLI2MCP_TRANSFER_MEDIA,
  });

  issueWorkspaceUploadTicket = transfer?.issueUploadTicket;

  // ----- 5.3 Routes -----
  // /health: minimal info for LB probes. toolNames are *internal* structure
  // (subcommand lists, namespaced tool ids) — exposing them unauthenticated is
  // a side-channel leak. Opt in with HEALTH_EXPOSE_DETAILS=1 if you really
  // need them (e.g. dev/debug). Same for cliResolved — could disclose which
  // CLI the gateway is wrapping to a probing attacker.
  const healthBody = {
    ok: true,
    authMode: env.AUTH_MODE,
    uptimeSec: Math.floor(process.uptime()),
  };
  if (process.env.HEALTH_EXPOSE_DETAILS === "1") {
    healthBody.toolNames = [...allowedTools];
    healthBody.cliResolved = Boolean(env.CLI_COMMAND);
  }
  app.get(healthPath, (_req, res) => res.json(healthBody));

  if (oauthNeeded) {
    app.get("/.well-known/oauth-protected-resource", (_req, res) => res.json({
      resource: `${env.PUBLIC_ENDPOINT}${env.MCP_PATH}`,
      authorization_servers: [env.AUTH0_ISSUER || env.OAUTH_ISSUER],
      bearer_methods_supported: ["header"],
      scopes_supported: env.AUTH0_ISSUER ? [env.AUTH0_REQ_SCOPE, "offline_access"] : ["tools:read", "tools:write"],
    }));

    const authorizationMetadata = (_req, res) => res.json({
      issuer: env.AUTH0_ISSUER ? `${env.AUTH0_ISSUER}/` : env.OAUTH_ISSUER,
      authorization_endpoint: env.AUTH0_ISSUER
        ? `${env.AUTH0_ISSUER}/authorize`
        : `${env.OAUTH_ISSUER}/oauth/authorize`,
      token_endpoint: `${env.AUTH0_ISSUER || env.OAUTH_ISSUER}/oauth/token`,
      ...(env.AUTH0_ISSUER
        ? { registration_endpoint: `${env.AUTH0_ISSUER}/oidc/register` }
        : { registration_endpoint: `${env.OAUTH_ISSUER}/oauth/register` }),
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: env.AUTH0_ISSUER
        ? [env.AUTH0_REQ_SCOPE, "offline_access"]
        : ["tools:read", "tools:write", "offline_access"],
    });
    app.get("/.well-known/oauth-authorization-server", authorizationMetadata);
    app.get("/.well-known/openid-configuration", authorizationMetadata);

    app.post("/oauth/register", (req, res) => {
      const { redirect_uris: redirectUris, client_name: clientName = "MCP client" } = req.body || {};
      if (!validRedirectUris(redirectUris)) return res.status(400).json({ error: "invalid_redirect_uri" });
      if (!isValidOAuthClientName(clientName)) return res.status(400).json({ error: "invalid_client_metadata" });
      const normalizedClientName = clientName.trim();
      const clientId = `client_${randomBytes(18).toString("base64url")}`;
      const client = { clientName: normalizedClientName, redirectUris };
      if (clientStore) {
        try { clientStore.save(clientId, client); }
        catch (error) {
          console.error(`[oauth] client registration persistence failed: ${error.message}`);
          return res.status(500).json({ error: "server_error" });
        }
      }
      oauthClients.set(clientId, client);
      res.status(201).json({
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: normalizedClientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    });

    app.get("/oauth/authorize", (req, res) => {
      const { client_id: clientId, redirect_uri: redirectUri, response_type: responseType, code_challenge: codeChallenge, code_challenge_method: codeChallengeMethod = "S256", state = "", scope = "tools:read tools:write" } = req.query;
      const client = oauthClients.get(clientId);
      console.log(`OAuth authorize request: client=${clientId || "missing"} redirect=${redirectUri || "missing"}`);
      if (!client || responseType !== "code" || codeChallengeMethod !== "S256" || !client.redirectUris.includes(redirectUri)) {
        return res.status(400).send("Invalid OAuth authorization request");
      }
      const hidden = { client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge, code_challenge_method: codeChallengeMethod, state, scope };
      const escapeHtml = v => String(v).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const hiddenInputs = Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`).join("");
      res.type("html").send(`<!doctype html><title>Authorize MCP App</title><h1>Authorize ${escapeHtml(client.clientName)}</h1><form method="post">${hiddenInputs}<label>Username <input name="username" autocomplete="username" /></label><br><label>Password <input name="password" type="password" autocomplete="current-password" /></label><br><button>Authorize</button></form>`);
    });

    app.post("/oauth/authorize", (req, res) => {
      const { client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge, code_challenge_method: codeChallengeMethod, state = "", scope = "tools:read tools:write", username, password } = req.body || {};
      const client = oauthClients.get(clientId);
      if (!client || codeChallengeMethod !== "S256" || !client.redirectUris.includes(redirectUri)) return res.status(400).send("Invalid OAuth authorization request");
      if (!safeEqual(String(username || ""), env.OAUTH_USERNAME) || !safeEqual(String(password || ""), env.OAUTH_PASSWORD)) return res.status(401).send("Invalid username or password");
      const code = randomBytes(32).toString("base64url");
      const grantedScope = [...new Set(`${scope} offline_access`.trim().split(/\s+/))].join(" ");
      authorizationCodes.set(code, { clientId, redirectUri, codeChallenge, scope: grantedScope, expiresAt: Date.now() + 300_000 });
      const redirect = new URL(redirectUri);
      redirect.searchParams.set("code", code);
      if (state) redirect.searchParams.set("state", state);
      console.log(`OAuth authorize success: client=${clientId} redirect=${redirectUri}`);
      res.redirect(redirect.toString());
    });

    app.post("/oauth/token", (req, res) => {
      const { grant_type: grantType, code, client_id: clientId, redirect_uri: redirectUri, code_verifier: codeVerifier, refresh_token: refreshToken } = req.body || {};
      if (grantType === "refresh_token" && refreshToken && oauthTokens.has(refreshToken)) {
        const old = oauthTokens.get(refreshToken);
        oauthTokens.delete(refreshToken);
        const accessToken = issueAccessToken(old.clientId, old.scope);
        return res.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600, scope: old.scope });
      }
      const record = authorizationCodes.get(code);
      if (grantType !== "authorization_code" || !record || record.expiresAt < Date.now() || record.clientId !== clientId || record.redirectUri !== redirectUri || !codeVerifier || hashVerifier(codeVerifier) !== record.codeChallenge) {
        return res.status(400).json({ error: "invalid_grant" });
      }
      authorizationCodes.delete(code);
      const accessToken = issueAccessToken(clientId, record.scope);
      const newRefreshToken = randomBytes(32).toString("base64url");
      oauthTokens.set(newRefreshToken, { clientId, scope: record.scope, expiresAt: Date.now() + 30 * 86400_000 });
      res.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600, refresh_token: newRefreshToken, scope: record.scope });
    });
  }

  // ----- 5.4 /mcp endpoint -----
  const transports = new Map();
  app.all(env.MCP_PATH, async (req, res) => {
    if (!(await authorized(req, res))) return;
    res.set("Cache-Control", "no-store");
    const sessionId = req.headers["mcp-session-id"];
    let transport = sessionId ? transports.get(sessionId) : undefined;

    try {
      if (!transport && req.method === "POST" && isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => transports.set(id, transport),
        });
        transport.onclose = () => {
          if (transport.sessionId) transports.delete(transport.sessionId);
        };
        await createServer().connect(transport);
      }

      if (!transport) {
        res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "Missing or invalid MCP session" }, id: null });
        return;
      }
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP request error:", error);
      if (!res.headersSent) res.status(500).json({ error: "internal server error" });
    }
  });

  // ----- 5.5 启动 + 完整 graceful shutdown -----
  const workspaceMaintenance = startWorkspaceMaintenance(Object.values(perServiceWorkspace), {
    sweep: transfer?.maintainWorkspace,
  });
  const httpServer = app.listen(env.PORT, env.HOST, () => {
    console.log(`cli2mcp-gateway (http) listening on http://${env.HOST}:${env.PORT}/mcp`);
    console.log(`allowlisted tools: ${[...allowedTools].join(", ")}`);
    console.log(`auth mode: ${env.AUTH_MODE}`);
    console.log(`cors origins: ${env.CORS_ORIGINS.length ? env.CORS_ORIGINS.join(", ") : "(none — browser clients blocked)"}`);
    console.log(`rate limit: ${env.RATE_LIMIT_RPS} rps / burst ${env.RATE_LIMIT_BURST}`);
    if (["bearer", "both"].includes(env.AUTH_MODE)) {
      // Never write credentials to stdout: managed runtimes persist this log.
      console.log("bearer auth enabled (token redacted; configure MCP_TOKEN out of band)");
    }
    if (oauthNeeded) console.log(`oauth issuer: ${env.OAUTH_ISSUER}`);
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] received ${signal} — draining (max 10s)`);
    // 1) 停接新连接
    httpServer.close((err) => {
      if (err) console.error(`[shutdown] httpServer.close error: ${err.message}`);
      else console.log("[shutdown] http server closed");
    });
    // 2) 关所有 MCP transport(等活跃 stream 写完)
    const transportClosePromises = [...transports.values()].map(t => t.close().catch(() => {}));
    // 3) 兜底:10 秒强制退出
    const forceExit = setTimeout(() => {
      console.error("[shutdown] timeout — forcing exit");
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    await Promise.allSettled([...transportClosePromises, transfer?.close(), workspaceMaintenance.close()]);
    clearTimeout(forceExit);
    console.log("[shutdown] clean exit");
    process.exit(0);
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (err) => {
    console.error("[uncaughtException]", err);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[unhandledRejection]", reason);
  });
}

// ===== 6. 入口分发 =====
if (wantHttp) {
  await runHttp();
} else {
  await runStdio();
}
