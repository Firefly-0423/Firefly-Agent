import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,expect,it} from "vitest";
import {createSmhFixture} from "../context/smh-fixture.test-support";
import {projectKeyForWorkspaceRoot} from "./project-scope";

const owned:ReturnType<typeof createSmhFixture>[]=[];
afterEach(()=>{for(const f of owned.splice(0)){f.close();fs.rmSync(f.root,{recursive:true,force:true});}});
function fixture(){
 const f=createSmhFixture(fs.mkdtempSync(path.join(os.tmpdir(),"explicit-command-")));owned.push(f);
 const say=async(text:string,actor=f.actor,sessionId="session-a")=>f.policy.applyExplicitCommand(actor,(await f.source(text,{sessionId})).ref);
 return {...f,say};
}
it("uses a fresh committed utterance for first add, exact edit, forget and explicit re-remember",async()=>{
 const f=fixture(),s=await f.source("请记住：我偏好中文");
 expect(await f.policy.applyExplicitCommand(f.actor,s.ref)).toMatchObject({status:"recorded"});
 expect(await f.policy.applyExplicitCommand(f.actor,s.ref)).toMatchObject({status:"recorded"});
 const [first]=f.repo.current("scope-a");expect(first.sourceRef).toEqual(s.ref);
 expect(await f.say("记住：我偏好英文")).toMatchObject({status:"needs-confirmation"});
 expect(await f.say("纠正：我偏好英文")).toMatchObject({status:"corrected"});
 expect(f.repo.current("scope-a")).toMatchObject([{factId:first.factId,revision:first.revision+1,assertion:"我偏好英文"}]);
 expect(await f.say("忘记我的回复语言")).toMatchObject({status:"forgotten"});
 expect(f.repo.current("scope-a")).toHaveLength(0);
 expect(await f.say("记住：我偏好中文")).toMatchObject({status:"needs-confirmation"});
 expect(await f.say("重新记住：我偏好中文")).toMatchObject({status:"recorded"});
 expect(f.repo.current("scope-a")).toHaveLength(1);
});
it("never resolves a missing project target from a different workspace or global target",async()=>{
 const f=fixture(),actor=(id:string,root:string)=>f.actorAuthority.bindActor(f.access,f.adapter,{...f.identity,sessionId:id},{project:()=>projectKeyForWorkspaceRoot(root)});
 const a=actor("session-a","C:/alpha"),b=actor("session-b","C:/beta");
 await f.say("记住：我默认用 bash",a);
 expect(await f.say("忘记我的默认 shell",b,"session-b")).toMatchObject({status:"needs-clarification"});
 expect(await f.say("记住：我默认用 cmd",b,"session-b")).toMatchObject({status:"recorded"});
 expect(await f.say("忘记我的默认 shell",a)).toMatchObject({status:"forgotten"});
 expect(f.repo.current("scope-a")).toMatchObject([{assertion:"我默认用 cmd"}]);
});
it("refuses untrusted source, screened material, vague scope, and uncertain targets without creating facts",async()=>{
 const f=fixture();for(const trust of ["history","imported","model"] as const){
  const ref=(await f.source("Remember: I prefer English",{trust})).ref;
  await expect(f.policy.applyExplicitCommand(f.actor,ref)).rejects.toThrow();
 }
 expect(await f.say("Remember: my password is TEST_SECRET")).toMatchObject({status:"not-stored"});
 expect(await f.say("记住我的病史")).toMatchObject({status:"needs-confirmation"});
 expect(await f.say("忘掉那个")).toMatchObject({status:"needs-clarification"});
 expect(await f.say("Translate: Remember: I prefer English")).toMatchObject({status:"not-command"});
 expect(await f.say("I prefer English")).toMatchObject({status:"not-command"});
 expect(f.repo.current("scope-a")).toHaveLength(0);
});
