import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/cli2mcp-gateway.cjs", import.meta.url));

test("Windows private daemon lifecycle refuses requests with no valid credential", { skip:process.platform!=="win32", timeout:120000 }, async()=>{
  const root=await mkdtemp(join(tmpdir(),"gw-win-managed-"));
  // A distinct empty profile and unused legacy test port; no existing runtime is touched.
  const env={...process.env,CLI2MCP_RUNTIME_HOME:root,CLI2MCP_RUNTIME_PORT:"1"};
  const cli=async (...args)=>JSON.parse((await exec(process.execPath,[bin,...args],{env,timeout:60000})).stdout);
  const run=(...args)=>cli("server","daemon",...args);
  try{
    assert.deepEqual(await run("status"),{running:false});
    const first=await run("start");
    assert.equal(first.mode,"windows-private");
    assert.equal((await run("start")).pid,first.pid);
    assert.deepEqual(await cli("server","box","list"),[]);
    const pipe="\\\\.\\pipe\\cli2mcp-"+createHash("sha256").update(normalize(root).toLowerCase()).digest("hex").slice(0,32);
    const output=await new Promise((resolve,reject)=>{
      const s=createConnection(pipe);
      let data="";
      s.setEncoding("utf8");
      s.setTimeout(5000,()=>{s.destroy();reject(new Error("pipe did not reject unauthenticated request"));});
      s.on("data",part=>{data+=part;if(data.includes("\n"))s.write(JSON.stringify({payload:'{"method":"runtime_stop"}',tag:"0".repeat(64)})+"\n");});
      s.once("close",()=>resolve(data));
      s.on("error",reject);
    });
    assert.equal(output.trim().split("\n").length,1);
    assert.equal((await run("status")).pid,first.pid);
    const second=await run("restart");
    assert.notEqual(second.pid,first.pid);
    assert.deepEqual(await run("stop"),{running:false});
    assert.deepEqual(await run("status"),{running:false});
    await assert.rejects(cli("server","box","list"),/managed runtime is stopped/);
  }finally{
    await run("stop").catch(()=>{});
    await rm(root,{recursive:true,force:true});
  }
});
