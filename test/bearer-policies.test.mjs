import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addBearerPolicy, loadBearerPolicies, matchBearerPolicy } from "../src/bearer-policies.mjs";

test("scoped token issuance is private, independent and revocable", () => {
  const dir=mkdtempSync(join(tmpdir(),"mcp-bearer-test-"));
  try {
    const file=join(dir,"policy.json"), ro=join(dir,"ro.env"), rw=join(dir,"rw.env");
    const all=new Map([["list",{}],["update",{}]]);
    addBearerPolicy(file,"ro",["list"],ro);
    addBearerPolicy(file,"rw",["list","update"],rw);
    assert.equal(statSync(file).mode&0o777,0o600);
    assert.equal(statSync(ro).mode&0o777,0o600);
    const read=p=>readFileSync(p,"utf8").trim().split("=")[1];
    const a=read(ro), b=read(rw);
    assert.notEqual(a,b);
    assert.ok(!readFileSync(file,"utf8").includes(a));
    assert.ok(!readFileSync(file,"utf8").includes(b));
    const x=matchBearerPolicy(file,a,all), y=matchBearerPolicy(file,b,all);
    assert.deepEqual([...x.tools],["list"]);
    assert.deepEqual([...y.tools],["list","update"]);
    assert.notEqual(x.sessionKey,y.sessionKey);
    assert.equal(matchBearerPolicy(file,"wrong",all),null);
    assert.equal(matchBearerPolicy(file,b,new Map([["list",{}]])),null);
    assert.throws(()=>addBearerPolicy(file,"ro",["update"],join(dir,"duplicate.env")));
    writeFileSync(file,JSON.stringify([...loadBearerPolicies(file).values()].filter(p=>p.name!=="ro")));
    assert.equal(matchBearerPolicy(file,a,all),null);
    assert.equal(matchBearerPolicy(file,b,all).sessionKey,y.sessionKey);
    writeFileSync(file,"[{}]");
    assert.throws(()=>matchBearerPolicy(file,b,all));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
