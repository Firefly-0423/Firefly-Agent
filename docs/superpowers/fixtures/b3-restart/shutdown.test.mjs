import { strict as assert } from "node:assert";
import test from "node:test";
import { registerHooks } from "node:module";
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error.code==="ERR_MODULE_NOT_FOUND"&&specifier.startsWith("."))return next(specifier+".ts",context);throw error;}}});
const {createShutdownCoordinator}=await import("../../../../src/main/base/lifecycle/shutdown.ts");
const {createStartupReadiness}=await import("../../../../src/main/base/lifecycle/readiness.ts");
function make(kind, allow=true){
  const events=[];
  const shutdown=createShutdownCoordinator({readiness:createStartupReadiness(), timeoutMs:30, log(){},
    beforeShutdown:async()=>allow,
    prepareCleanShutdown(reason){events.push("prepare:"+reason);return ()=>events.push("commit");}});
  shutdown.register({id:"workspace",phase:"quiesce",dispose(){events.push("freeze");}});
  shutdown.register({id:"transcript",phase:"flushPersistence",dispose(){
    events.push("sqlite-close");if(kind==="failure")throw Error("failure");
    if(kind==="timeout")return new Promise(()=>{});
  }});
  return {events,shutdown};
}
test("prepares while SQLite is available and commits only after successful ordinary shutdown",async()=>{
  const f=make("normal");
  await f.shutdown.requestControlledShutdown({reason:"before-quit",finalAction:()=>f.events.push("exit")});
  assert.deepEqual(f.events,["freeze","prepare:before-quit","sqlite-close","commit","exit"]);
});
for(const kind of ["timeout","failure"])test("an unsuccessful shutdown never publishes a seal: "+kind,async()=>{
  const f=make(kind);await f.shutdown.requestControlledShutdown({reason:"before-quit",finalAction:()=>f.events.push("exit")});
  assert.ok(f.events.includes("exit"));assert.ok(!f.events.includes("commit"));
});
test("a veto never freezes; an emergency never prepares or commits",async()=>{
  const veto=make("normal",false);
  assert.equal(await veto.shutdown.requestControlledShutdown({reason:"before-quit",finalAction(){}}),false);
  assert.deepEqual(veto.events,[]);
  const f=make("normal");f.shutdown.emergencyFlush();
  await f.shutdown.requestControlledShutdown({reason:"before-quit",finalAction:()=>f.events.push("exit")});
  assert.deepEqual(f.events,["freeze","sqlite-close","exit"]);
});
