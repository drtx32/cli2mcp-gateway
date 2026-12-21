import test from "node:test";
import assert from "node:assert/strict";
import { configSummary } from "../src/box-config.mjs";

test("config summary distinguishes CLI modes and native MCP direct mapping", () => {
  const summary = configSummary({ config: {
    name: "example", transport: { type: "stdio" }, services: {
      legacyCli: { adapter: "cli", command: "fixture", dual_tool_mode: true, workspace: { path: "/ignored" } },
      legacyEnvCli: { adapter: "cli", command: "fixture", __legacy: { CLI_DUAL_TOOL_MODE: true }, workspace: { path: "/also-ignored" } },
      triple: { adapter: "cli", command: "fixture", tool_mode: "triple" },
      proxy: { adapter: "mcp-http", url: "http://127.0.0.1:1234/mcp", tool_mode: "triple", workspace: { path: "/compat" } },
    },
  }});
  assert.match(summary, /legacyCli: .*\[tool_mode=dual\]/);
  assert.match(summary, /legacyEnvCli: .*\[tool_mode=dual\]/);
  assert.doesNotMatch(summary, /ignored/);
  assert.match(summary, /triple: .*\[tool_mode=triple\]/);
  assert.match(summary, /proxy: .*\[tool_mode=direct\] \[legacy_tool_mode=triple\] \[workspace=\/compat\]/);
});
