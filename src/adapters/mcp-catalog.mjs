import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

const MAX_CATALOG_PAGES = 256;
const MAX_CATALOG_TOOLS = 20_000;
const CATALOG_TIMEOUT_MS = 60_000;

/** Snapshot a complete catalog and retain per-tool SDK checks across pages. */
export async function discoverMcpCatalog(client, label) {
  const tools = [];
  const entries = new Map();
  const cursors = new Set();
  const deadline = Date.now() + CATALOG_TIMEOUT_MS;
  let cursor;
  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error(`Upstream MCP catalog timed out (${label})`);
    const result = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout });
    if (tools.length + result.tools.length > MAX_CATALOG_TOOLS) break;
    for (const tool of result.tools) {
      if (entries.has(tool.name)) throw new Error(`Duplicate upstream MCP tool name (${label}): ${tool.name}`);
      tools.push(tool);
      // The SDK replaces its listTools cache on each page. Capture the
      // public validator now rather than only validating the final page.
      entries.set(tool.name, {
        validator: client.getToolOutputValidator(tool.name),
        taskRequired: tool.execution?.taskSupport === "required",
      });
    }
    if (result.nextCursor === undefined) {
      return {
        tools,
        async callTool(name, args) {
          const entry = entries.get(name);
          if (!entry) throw new McpError(ErrorCode.InvalidParams, `Unknown upstream MCP tool: ${name}`);
          if (entry.taskRequired) {
            throw new McpError(ErrorCode.InvalidRequest, `Tool "${name}" requires task-based execution, which this bridge does not support.`);
          }
          const response = await client.request(
            { method: "tools/call", params: { name, arguments: args ?? {} } },
            CallToolResultSchema,
          );
          if (entry.validator) {
            if (response.structuredContent === undefined && !response.isError) {
              throw new McpError(ErrorCode.InvalidRequest, `Tool "${name}" did not return its declared structured content.`);
            }
            if (response.structuredContent !== undefined && !entry.validator(response.structuredContent).valid) {
              throw new McpError(ErrorCode.InvalidParams, `Structured content returned by "${name}" does not match its output schema.`);
            }
          }
          return response;
        },
      };
    }
    cursor = result.nextCursor;
    if (cursors.has(cursor)) throw new Error(`Repeated upstream MCP catalog cursor (${label})`);
    cursors.add(cursor);
  }
  throw new Error(`Upstream MCP catalog limit exceeded (${label})`);
}

/** Keep block order/metadata and the existing aggregate text-output budget. */
export function forwardMcpResult(result, maxTextBytes) {
  let remaining = maxTextBytes;
  let capped = false;
  return {
    ...result,
    content: (result.content ?? []).flatMap(block => {
      if (block.type !== "text") return [block];
      if (capped) return [];
      const size = Buffer.byteLength(block.text, "utf8");
      if (size <= remaining) {
        remaining -= size;
        return [block];
      }
      let head = "";
      for (const cp of block.text) {
        const bytes = Buffer.byteLength(cp, "utf8");
        if (bytes > remaining) break;
        head += cp;
        remaining -= bytes;
      }
      capped = true;
      return [{ ...block, text: `${head}\n\n[TRUNCATED: upstream text exceeded ${maxTextBytes} bytes.]` }];
    }),
    isError: Boolean(result.isError),
  };
}
