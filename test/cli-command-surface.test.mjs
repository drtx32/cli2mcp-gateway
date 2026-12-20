import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const run = promisify(execFile);
const entry = fileURLToPath(new URL("../bin/cli2mcp-gateway.cjs", import.meta.url));
const cli = async (...args) => (await run(process.execPath, [entry, ...args])).stdout;

test("top-level help only advertises server and client", async () => {
  const expected = ["server", "client"];
  for (const args of [[], ["--help"]]) {
    const h = await cli(...args);
    assert.deepEqual([...h.matchAll(/^  cli2mcp-gateway (\w+)/gm)].map(x => x[1]), expected);
  }
});
test("server advertises scoped box and config; old help still works explicitly", async () => {
  const help = await cli("server", "--help");
  for (const action of ["serve", "pair", "revoke", "box", "config"]) assert.match(help, new RegExp("server " + action + "\\b"));
  for (const mode of ["box", "config"]) {
    assert.match(await cli("server", mode, "--help"), new RegExp("gateway server " + mode + "\\b"));
    assert.match(await cli(mode, "--help"), new RegExp("gateway " + mode + "\\b"));
  }
  assert.equal(await cli("server", "serve", "--help"), await cli("serve", "--help"));
});
