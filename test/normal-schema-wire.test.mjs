import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startGateway, withSession} from './_aggregate-helpers.mjs';

const stub = "import {writeFileSync} from \"node:fs\";\nconst args=process.argv.slice(2);\nif (args[0]===\"--help\") {\n  console.log(\"Usage: demo <command>\\n\\nCommands:\\n  draft_create  Preview a draft\");\n} else if (args.includes(\"--help\")) {\n  console.log(\"Usage: demo draft_create\\n\\nPreview an unpublished draft; omit confirm to preview.\\n\\nFlags:\\n  --title string    Draft title [required]\\n  --content string    Full HTML [required]\\n  --cover-media-id string    Permanent image ID [required]\\n  --author string    Optional byline\\n  --confirm string    Exact string from approved preview [mcp-confirm-token]\");\n} else {\n  writeFileSync(process.env.AUDIT_LOG,JSON.stringify(args));\n  console.log(JSON.stringify({ok:true, fixture:true}));\n}\n";

async function freePort() {
  const s=createServer();
  await new Promise((resolve,reject)=>s.once('error',reject).listen(0,'127.0.0.1',resolve));
  const port=s.address().port;
  await new Promise(resolve=>s.close(resolve));
  return port;
}

test('Normal wire tools/list documents draft arguments before any invocation', async () => {
  const tmp=mkdtempSync(join(tmpdir(),'cli2mcp-normal-wire-'));
  const fixture=join(tmp,'fixture.mjs'), audit=join(tmp,'audit.json'), box=join(tmp,'box.yaml');
  const port=await freePort();
  const token='synthetic-normal-fixture-token';
  writeFileSync(fixture,stub);
  writeFileSync(box,JSON.stringify({
    name:'normal-schema-test',
    services:{draft:{adapter:'cli',command:process.execPath,args:[fixture],tool_mode:'normal',env:{AUDIT_LOG:audit}}},
    transport:{type:'http',host:'127.0.0.1',port,path:'/mcp'}, auth:{mode:'bearer',token},
  }));
  const gateway=await startGateway({boxPath:box,port});
  try {
    await gateway.waitReady();
    await withSession(port,{token},async ({listTools,callTool})=>{
      const tool=(await listTools()).tools.find(x=>x.name.endsWith('_draft_create'));
      assert.ok(tool);
      assert.match(tool.description,/omit confirm to preview/);
      assert.deepEqual(tool.inputSchema.required,['title','content','cover-media-id']);
      assert.deepEqual(tool.inputSchema.properties.author,{type:'string',description:'Optional byline'});
      assert.deepEqual(tool.inputSchema.properties.confirm,{type:'string',description:'Exact string from approved preview'});
      assert.equal(existsSync(audit),false);
      const args={title:'Fixture',content:'<p>Fixture</p>','cover-media-id':'fixture-cover',author:'行研撰写助手'};
      const rejected=await callTool(tool.name,{...args,confirm:true});
      assert.ok(rejected.result?.isError || rejected.rpcError);
      assert.equal(existsSync(audit),false);
      const preview=await callTool(tool.name,args);
      assert.equal(preview.httpStatus,200);
      assert.ok(preview.result && !preview.result.isError);
      const argv=JSON.parse(readFileSync(audit,'utf8'));
      assert.deepEqual(argv,['draft_create','--title','Fixture','--content','<p>Fixture</p>','--cover-media-id','fixture-cover','--author','行研撰写助手']);
    });
  } finally {
    await gateway.stop();
    rmSync(tmp,{recursive:true,force:true});
  }
});
