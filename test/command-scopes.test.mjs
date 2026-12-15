import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { startGateway, withSession } from "./_aggregate-helpers.mjs";
import { createToken } from "../src/token-cli.mjs";
import { enforceCommandScope, validateCommandScopes } from "../src/command-scopes.mjs";

test("scoped help and MCP run accept exact paths only", () => {
  const rules = [{path:["read"]}];
  assert.doesNotThrow(() => enforceCommandScope("run", "mcp-http", rules, {commandPath:["read"],args:{id:1}}));
  assert.throws(() => enforceCommandScope("run", "mcp-http", rules, {commandPath:["read","delete"]}));
  assert.throws(() => enforceCommandScope("run", "mcp-http", rules, {commandPath:["read"],args:["delete"]}));
  assert.throws(() => enforceCommandScope("help", "mcp-http", rules, {commandPath:["delete"]}));
  assert.throws(() => validateCommandScopes({run:[{path:["--config","read"]}]}, ["run"]));
  assert.throws(() => validateCommandScopes({extra:[{path:["read"]}]}, ["run"]));
});

test("triple CLI applies separate run/help scopes over HTTP with two issued tokens", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "gateway-command-scopes-"));
  let gateway;
  try {
    const socket = createServer();
    await new Promise(ok=>socket.listen(0,"127.0.0.1",ok));
    const {port} = socket.address();
    await new Promise(ok=>socket.close(ok));
    const cli = resolve(dir,"fixture.mjs"), audit = resolve(dir,"argv.jsonl");
    writeFileSync(cli, `import {appendFileSync} from "node:fs";
const args=process.argv.slice(2);
if(args.includes("--help")) { console.log("Usage: fixture [command]\\nCommands:\\n  read    Read\\n  write   Write"); }
else { appendFileSync(${JSON.stringify(audit)},JSON.stringify(args)+"\\n"); console.log("fixture accepted"); }
`);
    const boxPath = resolve(dir,"box.yaml");
    writeFileSync(boxPath,`name: scoped
services:
  fixture:
    adapter: cli
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(cli)}]
    tool_mode: triple
    workspace:
      path: ${JSON.stringify(resolve(dir,"workspace"))}
naming:
  auto_unwrap_single_service: true
transport:
  type: http
  host: 127.0.0.1
  port: ${port}
  path: /mcp
auth:
  mode: bearer
  bearer_policies_file: ./policies.json
  bearer_profiles:
    reader:
      tools: [node_help, node_run]
      commands:
        node_help:
          - path: [read]
            args: ["--query", null]
        node_run:
          - path: [read]
            args: ["--query", null]
    editor:
      tools: [node_run]
      commands:
        node_run:
          - path: [write]
`);
    const issue = async profile => {
      const out = resolve(dir,profile+".env");
      await createToken(["--config-file",boxPath,"--profile",profile,"--name",profile,"--out",out],{output:{write(){}}});
      return readFileSync(out,"utf8").trim().split("=")[1];
    };
    const reader = await issue("reader"), editor = await issue("editor");
    gateway = await startGateway({boxPath,port});
    await gateway.waitReady();
    await withSession(port,{token:reader},async ({listTools,callTool})=>{
      assert.deepEqual((await listTools()).tools.map(t=>t.name).sort(),["node_help","node_run"]);
      const help=await callTool("node_help",{});
      assert.match(JSON.stringify(help),/read/);
      assert.doesNotMatch(JSON.stringify(help),/write|workspace/);
      const allowed=await callTool("node_run",{commandPath:["read"],args:["--query","hello world"]});
      assert.match(JSON.stringify(allowed),/fixture accepted/);
      for(const [tool,args] of [
        ["node_run",{commandPath:["write"]}],
        ["node_run",{commandPath:["read","write"],args:["--query","hello"]}],
        ["node_run",{commandPath:["read"],args:["--query","hello","--other"]}],
        ["node_run",{commandPath:["read"],args:["--query","--other"]}],
        ["node_run",{commandPath:["read"],args:["--query","hello"],stdin:"blocked"}],
        ["node_help",{sub:"write"}],
        ["node_help",{sub:"read",args:["--other"]}],
      ]) {
        const denied=await callTool(tool,args);
        assert.match(JSON.stringify(denied),/not allowlisted/);
      }
    });
    await withSession(port,{token:editor},async ({listTools,callTool})=>{
      assert.deepEqual((await listTools()).tools.map(t=>t.name),["node_run"]);
      assert.match(JSON.stringify(await callTool("node_run",{commandPath:["write"]})),/fixture accepted/);
      assert.match(JSON.stringify(await callTool("node_run",{commandPath:["read"],args:["--query","hello"]})),/not allowlisted/);
    });
    assert.deepEqual(readFileSync(audit,"utf8").trim().split("\n").map(JSON.parse),[["read","--query","hello world"],["write"]]);
  } finally {
    if(gateway) await gateway.stop();
    rmSync(dir,{recursive:true,force:true});
  }
});
