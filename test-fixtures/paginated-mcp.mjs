import { createInterface } from "node:readline";

export const INPUT = {
  type: "object", properties: { label: { type: "string" } }, required: ["label"],
};
export const TOOLS = [{
  name: "report", description: "A typed report", inputSchema: INPUT,
  outputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
}, {
  name: "task_only", inputSchema: { type: "object" }, execution: { taskSupport: "required" },
}, {
  name: "second", description: "Second page", inputSchema: INPUT,
}];

export function listPage(cursor) {
  return cursor === undefined ? { tools: TOOLS.slice(0, 2), nextCursor: "next" } : { tools: TOOLS.slice(2) };
}

export function callTool(name, args) {
  if (name === "report") {
    return {
      result: {
        content: [
          { type: "text", text: "Before" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
          { type: "text", text: "After" },
        ],
        structuredContent: { label: args.label === "invalid fixture" ? 123 : args.label },
        _meta: { reportStyle: "direct" },
      },
    };
  }
  if (name === "second") {
    return { result: { content: [{ type: "text", text: args.label }] } };
  }
  return { result: { content: [{ type: "text", text: "Unexpected upstream call" }] } };
}

if (process.argv.includes("--stdio")) {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", line => {
    const req = JSON.parse(line);
    if (req.id === undefined) return;
    let body;
    if (req.method === "initialize") {
      body = { result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "paginated-fixture", version: "1" },
      } };
    } else if (req.method === "tools/list") {
      body = { result: listPage(req.params?.cursor) };
    } else if (req.method === "tools/call") {
      body = callTool(req.params.name, req.params.arguments);
    } else {
      body = { error: { code: -32601, message: "Unsupported fixture method" } };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...body }) + "\n");
  });
}
