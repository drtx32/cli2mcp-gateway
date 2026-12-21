import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { startHttpUpstream, startGateway, withSession } from "./_aggregate-helpers.mjs";
import { INPUT, TOOLS, listPage, callTool } from "../test-fixtures/paginated-mcp.mjs";
import { discoverHttpMcp } from "../src/adapters/mcp-http.mjs";
import { forwardMcpResult } from "../src/adapters/mcp-catalog.mjs";

const fixturePath = fileURLToPath(new URL("../test-fixtures/paginated-mcp.mjs", import.meta.url));
const TOKEN = "mcp-direct-fixture-only";

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

for (const adapter of ["mcp-http", "mcp-stdio"]) {
  for (const [tool_mode, configuredPath, hasWorkspace] of [
    ["normal", true, true], ["dual", true, false],
    ["triple", false, false], ["triple", true, true],
  ]) {
    test(`${adapter} and ${tool_mode} (path: ${configuredPath}): all pages, direct names and ordered typed results`, async () => {
      const source = adapter === "mcp-http"
        ? await startHttpUpstream({ label: "mcp-direct", tools: TOOLS, onList: listPage, onCall: callTool })
        : null;
      const dir = await mkdtemp(join(tmpdir(), "mcp-direct-"));
      const port = await freePort();
      const boxPath = join(dir, "box.yaml");
      const service = adapter === "mcp-http"
        ? { adapter, url: source.url }
        : { adapter, command: process.execPath, args: [fixturePath, "--stdio"] };
      // Exercise legacy Triple without a path (should not require a local
      // Workspace), and confirm a legacy Dual path still stays inactive.
      service.tool_mode = tool_mode;
      if (configuredPath) service.workspace = { path: "ws", allow_upload: true };
      let gw;
      try {
        await writeFile(boxPath, stringify({
          name: "direct-fixture", services: { sample: service },
          transport: { type: "http", host: "127.0.0.1", port, path: "/mcp" },
          auth: { mode: "bearer", token: TOKEN },
        }));
        gw = await startGateway({ boxPath, port });
        await gw.waitReady();
        assert.equal(gw.logs.stderr.includes("uses direct MCP mapping"), tool_mode !== "normal");
        await withSession(port, { token: TOKEN }, async client => {
          const { tools } = await client.listTools();
          assert.deepEqual(tools.map(t => t.name).sort(), [
            "sample__report", "sample__second", "sample__task_only",
            ...(hasWorkspace ? ["sample__sample_workspace"] : []),
          ].sort());
          assert.deepEqual(tools.find(t => t.name === "sample__report").inputSchema, INPUT);
          if (hasWorkspace) {
            const ws = tools.find(t => t.name === "sample__sample_workspace");
            assert.ok(!ws.inputSchema.properties.subcommand.enum.includes("upload"));
          }
          const result = await client.callTool("sample__report", { label: "exact" });
          assert.deepEqual(result.result.content.map(b => b.type), ["text", "image", "text"]);
          assert.equal(result.result.content[2].text, "After");
          assert.deepEqual(result.result._meta, { reportStyle: "direct" });
          assert.deepEqual(result.result.structuredContent, { label: "exact" });
          const second = await client.callTool("sample__second", { label: "page two" });
          assert.equal(second.result.content[0].text, "page two");
          const invalid = await client.callTool("sample__report", { label: "invalid fixture" });
          assert.ok(invalid.rpcError || invalid.result?.isError);
          const guarded = await client.callTool("sample__task_only", {});
          assert.ok(guarded.rpcError || guarded.result?.isError);
        });
        if (source) assert.ok(!source.callLog.some(entry => entry.name === "task_only"));
      } finally {
        await gw?.stop();
        await rm(dir, { recursive: true, force: true });
        await source?.close();
      }
    });
  }
}

test("MCP catalog fails closed on a repeated cursor instead of serving a partial list", async () => {
  const source = await startHttpUpstream({
    label: "repeat", tools: TOOLS,
    onList: cursor => ({ tools: cursor === undefined ? TOOLS.slice(0, 1) : [], nextCursor: "repeat" }),
  });
  try {
    await assert.rejects(discoverHttpMcp({ name: "repeat", url: source.url }), /Repeated upstream MCP catalog cursor/);
  } finally {
    await source.close();
  }
});

test("MCP text budget preserves block order, UTF-8 and response metadata", () => {
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
  const result = forwardMcpResult({
    content: [{ type: "text", text: "A" }, image, { type: "text", text: "界B" }],
    _meta: { fixture: true },
  }, 4);
  assert.deepEqual(result.content.map(block => block.type), ["text", "image", "text"]);
  assert.match(result.content[2].text, /^界\n\n\[TRUNCATED/);
  assert.deepEqual(result._meta, { fixture: true });
});
