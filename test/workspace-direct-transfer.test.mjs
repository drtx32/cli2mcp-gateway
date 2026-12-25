import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, writeFile, readFile, readdir, symlink, rm, rename, open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway, withSession, postJson } from "./_aggregate-helpers.mjs";
import { fixturePng } from "../test-fixtures/workspace-png.mjs";
import { canonicalizeWorkspacePng } from "../src/workspace-png.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const tokenA = "direct-test-source", tokenB = "direct-test-target", tokenC = "direct-test-reader";
const a = { name: "source", sha256: sha(tokenA), workspace: { source: ["transfer_export", "transfer", "transfer_status"] } };
const b = { name: "target", sha256: sha(tokenB), workspace: { target: ["transfer_import", "transfer_status", "read", "upload"] } };
const c = { name: "reader", sha256: sha(tokenC), workspace: { source: ["read"], target: ["read"] } };
const png = fixturePng();
async function fixture(t, {maxFileBytes=1024, maxFiles=30, enabled=true, policies=true} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "direct-workspace-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const socket=createServer();await new Promise(r=>socket.listen(0,"127.0.0.1",r));
  const port=socket.address().port;await new Promise(r=>socket.close(r));
  const cfg=join(dir,"box.yaml"), policy=join(dir,"policies.json");
  const file=join(dir,"fixture");
  await writeFile(file,"#!"+process.execPath+"\nconsole.log('Usage: fixture [options]');\n",{mode:0o700});
  await writeFile(policy,JSON.stringify([a,b,c]),{mode:0o600});
  const service=(root, extra={})=>({adapter:"cli",command:file,tool_mode:"triple",workspace:{path:root,allow_transfer:enabled,...extra}});
  await writeFile(cfg, JSON.stringify({name:"direct",services:{source:service("./source"),target:service("./target",{max_file_bytes:maxFileBytes,max_files:maxFiles})},
    transport:{type:"http",host:"127.0.0.1",port,path:"/mcp"},auth:{mode:"bearer",...(policies?{operation_policies_file:policy}:{token:tokenA})},rate_limit:{rps:100,burst:100}}));
  const gateway=await startGateway({boxPath:cfg,port});t.after(()=>gateway.stop());await gateway.waitReady();
  await writeFile(join(dir,"source","image.png"),png);
  return {dir,port,policy,gateway};
}
const wrap = (tool, session)=>(subcommand, args={},opts)=>session.callTool(tool,{subcommand,...args},opts);
const value = r => { assert.equal(r.httpStatus,200); assert.ok(!r.result?.isError, JSON.stringify(r.result));return JSON.parse(r.result.content[0].text); };
const denied = r => assert.ok(r.result?.isError || r.rpcError || r.httpStatus >= 400, "unexpected success: "+JSON.stringify(r));
async function session(f, token, workspace, fn) {
  return withSession(f.port,{token}, async s=>{
    const tool=(await s.listTools()).tools.find(x=>x.name.startsWith(workspace+"__")&&x.name.endsWith("_workspace"));
    assert.ok(tool);return fn(wrap(tool.name,s),tool);
  });
}
const opts={skip:process.platform==="win32"||process.getuid?.()===0};
test("same Gateway: two independent grants, original receipt after lost response, replay denied, no bytes in MCP",opts, async t=>{
  const f=await fixture(t);
  await session(f,tokenA,"source",async(source,tool)=>{
    assert.deepEqual(tool.inputSchema.properties.subcommand.enum,["transfer_export","transfer","transfer_status"]);
    const exp=value(await source("transfer_export",{path:"image.png"}));
    assert.equal(exp.sha256,sha(png)); assert.equal(exp.bytes,png.length);
    assert.ok(!JSON.stringify(exp).includes(png.toString("base64")));
    await session(f,tokenC,"target",async(reader)=>denied(await reader("transfer_import",{exportId:exp.exportId})));
    await session(f,tokenB,"target",async(target)=>{
      const imp=value(await target("transfer_import",{exportId:exp.exportId}));
      denied(await source("transfer",{exportId:exp.exportId,transferId:imp.transferId,ticket:"wrong"}));
      const args={exportId:exp.exportId,transferId:imp.transferId,ticket:imp.ticket};
      const replies=await Promise.all([source("transfer",args),source("transfer",args)]);
      const winner=replies.find(r=>r.result&&!r.result.isError);
      assert.equal(replies.filter(r=>r.result&&!r.result.isError).length,1);
      const receipt=value(winner);
      assert.equal(receipt.sha256,sha(canonicalizeWorkspacePng(png)));
      assert.deepEqual(await readFile(join(f.dir,"target",receipt.path)),canonicalizeWorkspacePng(png));
      assert.deepEqual(await readFile(join(f.dir,"source","image.png")),png);
      denied(await source("transfer",args));
      assert.deepEqual(value(await source("transfer_status",{transferId:imp.transferId})).receipt,receipt);
      assert.deepEqual(value(await target("transfer_status",{transferId:imp.transferId})).receipt,receipt);
      assert.equal((await readdir(join(f.dir,"target","gateway-uploads"))).length,1);
      const wire=await fetch("http://127.0.0.1:"+f.port+"/_cli2mcp/transfer/v1/upload",{method:"POST",headers:{Authorization:"Bearer "+imp.ticket,"Content-Type":"application/octet-stream"},body:png});
      assert.equal(wire.status,401);
    });
  });
});
test("changed source, denied read-only export, symlink/traversal, quota and revoked import",opts,async t=>{
  const f=await fixture(t,{maxFiles:1});
  await symlink(join(f.dir,"target"),join(f.dir,"source","outside"));
  await session(f,tokenA,"source",async source=>{
    denied(await source("transfer_export",{path:"../target/image.png"}));
    denied(await source("transfer_export",{path:"outside/image.png"}));
    const exp=value(await source("transfer_export",{path:"image.png"}));
    await session(f,tokenC,"source",async reader=>denied(await reader("transfer_export",{path:"image.png"})));
    await session(f,tokenB,"target",async target=>{
      const imp=value(await target("transfer_import",{exportId:exp.exportId}));
      await writeFile(join(f.dir,"source","image.png"),Buffer.concat([png,Buffer.from("changed")]));
      denied(await source("transfer",{exportId:exp.exportId,transferId:imp.transferId,ticket:imp.ticket}));
      assert.equal(value(await source("transfer_status",{transferId:imp.transferId})).status,"failed");
      assert.deepEqual(await readdir(join(f.dir,"target","gateway-uploads")),[]);
      await writeFile(join(f.dir,"source","image.png"),png);
      const exp2=value(await source("transfer_export",{path:"image.png"}));
      const imp2=value(await target("transfer_import",{exportId:exp2.exportId}));
      await writeFile(join(f.dir,"target","occupied.txt"),"keep");
      denied(await source("transfer",{exportId:exp2.exportId,transferId:imp2.transferId,ticket:imp2.ticket}));
      await rm(join(f.dir,"target","occupied.txt"));
      const exp3=value(await source("transfer_export",{path:"image.png"}));
      const imp3=value(await target("transfer_import",{exportId:exp3.exportId}));
      const next=join(f.dir,"next.json");await writeFile(next,JSON.stringify([a,c]),{mode:0o600});await rename(next,f.policy);
      denied(await source("transfer",{exportId:exp3.exportId,transferId:imp3.transferId,ticket:imp3.ticket}));
      assert.deepEqual(await readdir(join(f.dir,"target","gateway-uploads")),[]);
    });
  });
});
test("transfer neither advertised nor callable without an operation policy",opts,async t=>{
  const f=await fixture(t,{policies:false});
  await session(f,tokenA,"source",async(source,tool)=>{
    assert.ok(!tool.inputSchema.properties.subcommand.enum.includes("transfer_export"));
    denied(await source("transfer_export",{path:"image.png"}));
  });
});
test("destination allowlist and actual media validator reject mislabeled and oversized files",opts,async t=>{
  const f=await fixture(t,{maxFileBytes:128});
  await writeFile(join(f.dir,"source","large.png"),Buffer.alloc(129));
  await writeFile(join(f.dir,"source","fake.png"),Buffer.from("not png"));
  await writeFile(join(f.dir,"source","script.sh"),Buffer.from("safe fixture"));
  await session(f,tokenA,"source",async source=>{
    denied(await source("transfer_export",{path:"script.sh"}));
    const large=value(await source("transfer_export",{path:"large.png"}));
    const fake=value(await source("transfer_export",{path:"fake.png"}));
    await session(f,tokenB,"target",async target=>{
      denied(await target("transfer_import",{exportId:large.exportId}));
      const imp=value(await target("transfer_import",{exportId:fake.exportId}));
      denied(await source("transfer",{exportId:fake.exportId,transferId:imp.transferId,ticket:imp.ticket}));
      assert.deepEqual(await readdir(join(f.dir,"target","gateway-uploads")),[]);
    });
  });
});

async function crossFixture(t, generic=false) {
  const dir=await mkdtemp(join(tmpdir(),"cross-workspace-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const listener=async()=>{const s=createServer();await new Promise(r=>s.listen(0,"127.0.0.1",r));return s;};
  const listeners=await Promise.all([listener(),listener()]);
  const [portA,portB]=listeners.map(s=>s.address().port);
  await Promise.all(listeners.map(s=>new Promise(r=>s.close(r))));
  const originA="http://127.0.0.1:"+portA, originB="http://127.0.0.1:"+portB;
  const file=join(dir,"fixture");
  await writeFile(file,"#!"+process.execPath+"\nconsole.log('Usage: fixture [options]');\n",{mode:0o700});
  async function launch(workspace, port, origin, allowedOrigin, rows) {
    const policy=join(dir,workspace+".json"), config=join(dir,workspace+".yaml");
    await writeFile(policy,JSON.stringify(rows),{mode:0o600});
    await writeFile(config,JSON.stringify({name:workspace,services:{[workspace]:{adapter:"cli",command:file,
      tool_mode:"triple",workspace:{path:"./"+workspace,allow_transfer:true,max_file_bytes:generic?220*1024**2:1048576,...(generic?{transfer_types:["png","txt","yaml"],max_total_bytes:512*1024**2,allow_upload:true}:{})}}},
      transport:{type:"http",host:"127.0.0.1",port,path:"/mcp"},auth:{mode:"bearer",operation_policies_file:policy},
      rate_limit:{rps:100,burst:100}}));
    const gateway=await startGateway({boxPath:config,port,env:{PUBLIC_ENDPOINT:origin,CLI2MCP_TRANSFER_PEERS:JSON.stringify([allowedOrigin])}});
    t.after(()=>gateway.stop());await gateway.waitReady();
    return {dir,port,policy,gateway,origin};
  }
  const [src,dst]=await Promise.all([launch("source",portA,originA,originB,[a,c]),launch("target",portB,originB,originA,[b,c])]);
  await writeFile(join(dir,"source","image.png"),png);
  return {dir,src,dst};
}

test("separate Gateway processes transfer over original HTTP port: no client, both grants, one-use export and target receipt",opts,async t=>{
  const f=await crossFixture(t);
  await session(f.src,tokenA,"source",async source=>{
    denied(await source("transfer_export",{path:"image.png",destinationOrigin:"http://127.0.0.1:9"}));
    const exp=value(await source("transfer_export",{path:"image.png",destinationOrigin:f.dst.origin}));
    assert.equal(exp.sourceOrigin,f.src.origin); assert.match(exp.exportTicket,/^export_/);
    const endpoint=f.src.origin+"/_cli2mcp/transfer/v1/export/"+exp.exportId;
    const wrong=await fetch(endpoint,{headers:{Authorization:"Bearer "+tokenA,"X-Transfer-Destination":f.dst.origin}});
    assert.equal(wrong.status,401);
    const wrongTarget=await fetch(endpoint,{headers:{Authorization:"Bearer "+exp.exportTicket,"X-Transfer-Destination":"http://127.0.0.1:9"}});
    assert.equal(wrongTarget.status,401);
    const stolen=await fetch(endpoint,{headers:{Authorization:"Bearer "+exp.exportTicket,"X-Transfer-Destination":f.dst.origin}});
    assert.equal(stolen.status,401);
    const forged=await fetch(endpoint,{headers:{Authorization:"Bearer "+exp.exportTicket,"X-Transfer-Destination":f.dst.origin,"X-Transfer-Import-Proof":"import_"+"a".repeat(43)}});
    assert.equal(forged.status,409);
    assert.equal((await readdir(join(f.dir,"target","gateway-uploads"))).length,0);
    // The forged request cannot consume A's export. A real B-scoped grant
    // can still create the backchannel proof and complete below.

    await session(f.dst,tokenC,"target",async reader=>denied(await reader("transfer_import",{exportId:exp.exportId,exportTicket:exp.exportTicket,sourceOrigin:exp.sourceOrigin})));
    await session(f.dst,tokenB,"target",async target=>{
      denied(await target("transfer_import",{exportId:exp.exportId,exportTicket:exp.exportTicket,sourceOrigin:f.src.origin+"/not-origin"}));
      const remoteArgs={exportId:exp.exportId,sourceOrigin:exp.sourceOrigin,exportTicket:exp.exportTicket};
      const receipt=value(await target("transfer_import",remoteArgs));
      assert.equal(receipt.transferId,exp.exportId);
      assert.equal(receipt.sourceGateway,f.src.origin); assert.equal(receipt.sourceSha256,sha(png));
      assert.deepEqual(await readFile(join(f.dir,"target",receipt.path)),canonicalizeWorkspacePng(png));
      assert.deepEqual(await readFile(join(f.dir,"source","image.png")),png);
      assert.deepEqual(value(await target("transfer_status",{transferId:exp.exportId})).receipt,receipt);
      assert.deepEqual(value(await target("transfer_import",remoteArgs)).receipt,receipt);
      assert.equal((await readdir(join(f.dir,"target","gateway-uploads"))).length,1);
      const replay=await fetch(endpoint,{headers:{Authorization:"Bearer "+exp.exportTicket,"X-Transfer-Destination":f.dst.origin}});
      assert.equal(replay.status,401);
    });
  });
});

test("cross-instance changed source and revoked source grant fail with no destination artifact",opts,async t=>{
  const f=await crossFixture(t);
  await session(f.src,tokenA,"source",async source=>{
    const first=value(await source("transfer_export",{path:"image.png",destinationOrigin:f.dst.origin}));
    await writeFile(join(f.dir,"source","image.png"),Buffer.concat([png,Buffer.from("changed")]));
    await session(f.dst,tokenB,"target",async target=>{
      denied(await target("transfer_import",{exportId:first.exportId,sourceOrigin:first.sourceOrigin,exportTicket:first.exportTicket}));
      assert.equal(value(await target("transfer_status",{transferId:first.exportId})).status,"failed");
      assert.deepEqual(await readdir(join(f.dir,"target","gateway-uploads")),[]);
      await writeFile(join(f.dir,"source","image.png"),png);
      const second=value(await source("transfer_export",{path:"image.png",destinationOrigin:f.dst.origin}));
      const temp=join(f.dir,"revoked.json");await writeFile(temp,JSON.stringify([c]),{mode:0o600});await rename(temp,f.src.policy);
      denied(await target("transfer_import",{exportId:second.exportId,sourceOrigin:second.sourceOrigin,exportTicket:second.exportTicket}));
      assert.deepEqual(await readdir(join(f.dir,"target","gateway-uploads")),[]);
    });
  });
});

test("opt-in generic text: 200 MiB exact streaming between separate Gateways, YAML data allowed, binary mislabeled text rejected",opts,async t=>{
  const f=await crossFixture(t,true);
  const length=200*1024**2, block=Buffer.alloc(1024**2,0x61), path=join(f.dir,"source","large.txt");
  const fd=await open(path,"wx");const hash=createHash("sha256");
  try { for(let i=0;i<200;i++){await fd.writeFile(block);hash.update(block);} } finally { await fd.close(); }
  const expected=hash.digest("hex");
  await writeFile(join(f.dir,"source","request.yaml"),"version: 1\nrequest:\n  url: https://example.com\n");
  await writeFile(join(f.dir,"source","fake.txt"),Buffer.from([0,255]));
  const rss = async proc => {
    if(process.platform!=="linux")return 0;
    const s=await readFile("/proc/"+proc.pid+"/status","utf8");return Number(/VmRSS:\s+(\d+)/.exec(s)?.[1]||0)*1024;
  };
  const p=[f.src.gateway.proc,f.dst.gateway.proc], before=await Promise.all(p.map(rss)), peak=[...before];
  let sampling=false;
  const timer=setInterval(async()=>{if(sampling)return;sampling=true;try{const now=await Promise.all(p.map(rss));now.forEach((n,i)=>peak[i]=Math.max(peak[i],n));}catch{}finally{sampling=false;}},100);
  try {
    await session(f.src,tokenA,"source",async source=>{
      const exp=value(await source("transfer_export",{path:"large.txt",destinationOrigin:f.dst.origin},{timeoutMs:60000}));
      assert.equal(exp.bytes,length);assert.equal(exp.sha256,expected);
      await session(f.dst,tokenB,"target",async target=>{
        const args={exportId:exp.exportId,sourceOrigin:exp.sourceOrigin,exportTicket:exp.exportTicket};
        const rec=value(await target("transfer_import",args,{timeoutMs:90000}));
        assert.equal(rec.bytes,length);assert.equal(rec.sha256,expected);
        assert.equal((await stat(join(f.dir,"target",rec.path))).size,length);
        const verify=createHash("sha256"), targetFd=await open(join(f.dir,"target",rec.path),"r");
        try {const buf=Buffer.alloc(1024**2);let offset=0;while(offset<length){const {bytesRead}=await targetFd.read(buf,0,buf.length,offset);assert.ok(bytesRead);verify.update(buf.subarray(0,bytesRead));offset+=bytesRead;}}finally{await targetFd.close();}
        assert.equal(verify.digest("hex"),expected);
        assert.deepEqual(value(await target("transfer_status",{transferId:exp.exportId})).receipt,rec);
        const y=value(await source("transfer_export",{path:"request.yaml",destinationOrigin:f.dst.origin}));
        const yr=value(await target("transfer_import",{exportId:y.exportId,sourceOrigin:y.sourceOrigin,exportTicket:y.exportTicket}));
        assert.deepEqual(await readFile(join(f.dir,"target",yr.path)),await readFile(join(f.dir,"source","request.yaml")));
        const fake=value(await source("transfer_export",{path:"fake.txt",destinationOrigin:f.dst.origin}));
        denied(await target("transfer_import",{exportId:fake.exportId,sourceOrigin:fake.sourceOrigin,exportTicket:fake.exportTicket}));
        assert.equal((await readdir(join(f.dir,"target","gateway-uploads"))).length,2);
        // A 200 MiB TXT exceeds the old media-only 128 MiB cap, but it must
        // not disable either new media transfer or existing one-use uploads.
        const image=value(await source("transfer_export",{path:"image.png",destinationOrigin:f.dst.origin}));
        const picture=value(await target("transfer_import",{exportId:image.exportId,sourceOrigin:image.sourceOrigin,exportTicket:image.exportTicket}));
        assert.deepEqual(await readFile(join(f.dir,"target",picture.path)),canonicalizeWorkspacePng(png));
        const upload=value(await target("upload",{mediaType:"png"}));
        const legacy=await fetch(f.dst.origin+upload.path,{method:"POST",headers:{Authorization:"Bearer "+upload.token,"Content-Type":"application/octet-stream"},body:png});
        assert.equal(legacy.status,201);
        const stored=await legacy.json();
        assert.deepEqual(await readFile(join(f.dir,"target",stored.path)),canonicalizeWorkspacePng(png));
        // Three transferred files plus the one-use upload; the upload also
        // stores the manifest that keeps its original name, id and date.
        assert.equal((await readdir(join(f.dir,"target","gateway-uploads"))).length,5);

      });
    });
  }finally{clearInterval(timer);}
  if(process.platform==="linux") t.diagnostic("200 MiB RSS peak above idle (MiB): source "+Math.round((peak[0]-before[0])/1024**2)+", target "+Math.round((peak[1]-before[1])/1024**2));
});

test("destination rejects an allowed peer that sends bytes without completing the dual-sided import proof",opts,async t=>{
  const fake=createHttpServer((req,res)=>{
    res.writeHead(200,{"Content-Type":"application/octet-stream","Content-Length":png.length,
      "X-Transfer-Media-Type":"png","X-Transfer-Sha256":sha(png),"X-Transfer-Workspace":"source"});
    res.end(png);
  });
  await new Promise(r=>fake.listen(0,"127.0.0.1",r));t.after(()=>new Promise(r=>fake.close(r)));
  const origin="http://127.0.0.1:"+fake.address().port;
  const dir=await mkdtemp(join(tmpdir(),"no-import-proof-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const socket=createServer();await new Promise(r=>socket.listen(0,"127.0.0.1",r));const port=socket.address().port;await new Promise(r=>socket.close(r));
  const cfg=join(dir,"box.yaml"), policy=join(dir,"policies.json"), file=join(dir,"fixture");
  await writeFile(file,"#!"+process.execPath+"\nconsole.log('Usage: fixture [options]');\n",{mode:0o700});
  await writeFile(policy,JSON.stringify([b]),{mode:0o600});
  await writeFile(cfg,JSON.stringify({name:"target",services:{target:{adapter:"cli",command:file,tool_mode:"triple",workspace:{path:"./target",allow_transfer:true}}},
    transport:{type:"http",host:"127.0.0.1",port,path:"/mcp"},auth:{mode:"bearer",operation_policies_file:policy},rate_limit:{rps:100,burst:100}}));
  const gateway=await startGateway({boxPath:cfg,port,env:{PUBLIC_ENDPOINT:"http://127.0.0.1:"+port,CLI2MCP_TRANSFER_PEERS:JSON.stringify([origin])}});
  t.after(()=>gateway.stop());await gateway.waitReady();
  await session({port},tokenB,"target",async target=>{
    const exportId=randomUUID();
    denied(await target("transfer_import",{exportId,sourceOrigin:origin,exportTicket:"export_"+"a".repeat(43)}));
    assert.equal(value(await target("transfer_status",{transferId:exportId})).status,"failed");
    assert.deepEqual(await readdir(join(dir,"target","gateway-uploads")),[]);
  });
});
