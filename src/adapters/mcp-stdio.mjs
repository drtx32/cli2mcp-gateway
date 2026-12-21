// adapters/mcp-stdio.mjs — Adapter that wraps an upstream stdio MCP server.
//
// The adapter owns a long-lived McpClient (1 per upstream). At boot we
// fetch all `tools/list` pages and cache the resulting ToolSpec[] for
// the tool aggregator. At call time we round-trip `client.callTool()`
// to the upstream.
//
// We deliberately keep this stateless from the gateway's perspective:
// each upstream gets its own client, no global connection pool. The
// MCP SDK's McpClient already handles request/response correlation
// internally (it generates JSON-RPC ids), so we don't need our own.

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildServiceEnv } from "../service-env.mjs";
import { pickUpstreamToolMeta } from "../tool-aggregator.mjs";
import { discoverMcpCatalog } from "./mcp-catalog.mjs";

/**
 * Discover the tool list of an upstream stdio MCP server.
 * Returns both the tools (for aggregation) and a closer function (for
 * shutdown).
 *
 * @param {object} cfg
 * @param {string} cfg.name         — service name (used for client identification)
 * @param {string} cfg.command      — upstream executable
 * @param {string[]} [cfg.args]     — upstream CLI args
 * @param {object} [cfg.env]        — env overrides (merged on top of process.env)
 * @param {string} [cfg.cwd]        — upstream working directory
 * @returns {Promise<{ tools: ToolSpec[], client: McpClient, callTool: Function, close: () => Promise<void> }>}
 */
export async function discoverStdioMcp(cfg) {
  const transport = new StdioClientTransport({
    command: cfg.command,
    args: cfg.args || [],
    env: buildServiceEnv(process.env, cfg.env || {}),
    cwd: cfg.cwd || process.cwd(),
    stderr: "inherit",  // forward to our stderr; avoids pipe-buffer deadlock
  });
  const client = new McpClient(
    { name: `cli2mcp-gateway-bridge/${cfg.name}`, version: "1.0.0" },
    { capabilities: {} },
  );
  let catalog;
  try {
    await client.connect(transport);
    catalog = await discoverMcpCatalog(client, cfg.name);
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  const { tools, callTool } = catalog;

  return {
    // Keep the descriptive metadata the upstream advertised, not just the
    // three fields the gateway used to copy — see adapters/mcp-http.mjs.
    tools: tools.map(t => ({
      name: t.name,
      description: t.description ?? "",
      inputSchema: t.inputSchema ?? { type: "object", properties: {} },
      ...pickUpstreamToolMeta(t),
    })),
    client,
    callTool,
    close: () => client.close(),
  };
}

/**
 * Best-effort detector for `adapter: auto`. A normal CLI that exits or emits
 * non-MCP output is treated as a CLI; an MCP server that completes the
 * initialize/listTools handshake is treated as mcp-stdio.
 */
export async function isStdioMcp(cfg, timeoutMs = 3_000) {
  const transport = new StdioClientTransport({
    command: cfg.command,
    args: cfg.args || [],
    env: buildServiceEnv(process.env, cfg.env || {}),
    cwd: cfg.cwd || process.cwd(),
    stderr: "inherit",
  });
  const client = new McpClient(
    { name: `cli2mcp-gateway-probe/${cfg.name}`, version: "1.0.0" },
    { capabilities: {} },
  );
  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP stdio probe timed out")), timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([client.connect(transport).then(() => client.listTools()), timeout]);
    return true;
  } catch {
    return false;
  } finally {
    await transport.close().catch(() => {});
  }
}
