import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,expect,it} from "vitest";
import {createSmhFixture} from "../context/smh-fixture.test-support";
import {createMainFactSelector} from "../recall/main-fact-selector";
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
 expect(f.repo.current("scope-a")).toMatchObject([{factId:first.factId,revision:first.revision+1,assertion:"用户回复语言：en"}]);
 expect(await f.say("忘记我的回复语言")).toMatchObject({status:"forgotten"});
 expect(f.repo.current("scope-a")).toHaveLength(0);
 expect(await f.policy.applyExplicitCommand(f.actor,s.ref)).toMatchObject({status:"not-stored"});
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
 expect(await f.say("Remember: call me 123456789")).toMatchObject({status:"needs-confirmation"});
 const assistant=(await f.source("Remember: I prefer English",{role:"assistant",trust:"model"})).ref;
 await expect(f.policy.applyExplicitCommand(f.actor,assistant)).rejects.toThrow();
 expect(await f.say("忘掉那个")).toMatchObject({status:"needs-clarification"});
 expect(await f.say("Translate: Remember: I prefer English")).toMatchObject({status:"not-command"});
 expect(await f.say("I prefer English")).toMatchObject({status:"not-command"});
 expect(f.repo.current("scope-a")).toHaveLength(0);
});

it("honors everyday single-fact expressions without manufacturing evidence or selecting a different preference",async()=>{
 const f=fixture();
 expect(await f.say("请记住，以后回复简短一点")).toMatchObject({status:"recorded"});
 expect(await f.say("请把我的回复风格改成详细")).toMatchObject({status:"corrected"});
 expect(await f.say("Remember that I like tea")).toMatchObject({status:"recorded"});
 expect(await f.say("记住：我喜欢喝绿茶")).toMatchObject({status:"recorded"});
 expect(await f.say("记住我喜欢茶和咖啡")).toMatchObject({status:"needs-clarification"});
 expect(await f.say("忘记我喜欢喝红茶")).toMatchObject({status:"needs-clarification"});
 expect(await f.say("忘记我喜欢喝绿茶")).toMatchObject({status:"forgotten"});
 expect(f.repo.current("scope-a").map(row=>row.assertion).sort()).toEqual(["用户喜好：tea","用户回复风格：detailed"].sort());
});
it("cannot replay a stale observation or rebind one source into a second project's slot",async()=>{
 const f=fixture();let current=projectKeyForWorkspaceRoot("C:/alpha");
 const actor=f.actorAuthority.bindActor(f.access,f.adapter,f.identity,{project:()=>current});
 const s=await f.source("记住：我默认用 bash");
 expect(await f.policy.applyExplicitCommand(actor,s.ref)).toMatchObject({status:"recorded"});
 current=projectKeyForWorkspaceRoot("C:/beta");
 await expect(f.policy.applyExplicitCommand(actor,s.ref)).rejects.toThrow("MEMORY_COMMAND_CONFLICT");
 expect(f.repo.current("scope-a")).toHaveLength(1);
});

it("selects explicit facts in the next real selector call, with exact revision and independent source support",async()=>{
 const f=fixture(),selector=createMainFactSelector(f);
 const next=f.actorAuthority.bindActor(f.access,f.adapter,{...f.identity,sessionId:"session-b"});
 const select=async(text:string)=>selector.selectFactRefs(next,(await f.source(text,{sessionId:"session-b"})).ref,{maxFacts:10});
 const store=async(text:string)=>{const s=await f.source(text);expect(await f.policy.applyExplicitCommand(f.actor,s.ref)).toMatchObject({status:"recorded"});return s.ref};
 const style=await store("请记住，以后回复简短一点"),drink=await store("Remember that I like tea");
 const all=f.repo.current("scope-a"), styleFact=all.find(f=>f.sourceRef.sourceId===style.sourceId)!,drinkFact=all.find(f=>f.sourceRef.sourceId===drink.sourceId)!;
 expect(await select("继续讲讲数学")).toEqual([{factId:styleFact.factId,revision:1,sourceRefs:[style]}]);
 expect(await select("我的喜好是什么？")).toEqual([
  {factId:drinkFact.factId,revision:1,sourceRefs:[drink]},
  {factId:styleFact.factId,revision:1,sourceRefs:[style]}
 ]);
 const edit=(await f.source("请把我的回复风格改成详细")).ref;expect(await f.policy.applyExplicitCommand(f.actor,edit)).toMatchObject({status:"corrected"});
 expect(await select("继续讲讲数学")).toEqual([{factId:styleFact.factId,revision:2,sourceRefs:[edit]}]);
 expect(await f.say("忘记我的回复风格")).toMatchObject({status:"forgotten"});
 expect(await select("继续讲讲数学")).toEqual([]);
 expect(await select("tea")).toEqual([{factId:drinkFact.factId,revision:1,sourceRefs:[drink]}]);
 expect(await f.say("忘记我喜欢喝茶")).toMatchObject({status:"needs-clarification"});
 expect(await f.say("Forget that I like tea")).toMatchObject({status:"forgotten"});
 expect(await select("tea")).toEqual([]);
 const fresh=await store("Remember again: I like tea"),[again]=f.repo.current("scope-a");expect(again.factId).not.toBe(drinkFact.factId);
 expect(await select("tea")).toEqual([{factId:again.factId,revision:1,sourceRefs:[fresh]}]);
});
it("recalls project label facts only in the bound workspace",async()=>{
 const f=fixture(),selector=createMainFactSelector(f);
 const a=f.actorAuthority.bindActor(f.access,f.adapter,f.identity,{project:()=>projectKeyForWorkspaceRoot("C:/alpha")});
 const b=f.actorAuthority.bindActor(f.access,f.adapter,{...f.identity,sessionId:"session-b"},{project:()=>projectKeyForWorkspaceRoot("C:/beta")});
 const s=(await f.source("记住我的默认 shell 是 bash")).ref;
 expect(await f.policy.applyExplicitCommand(a,s)).toMatchObject({status:"recorded"});
 const [fact]=f.repo.current("scope-a");
 expect(await selector.selectFactRefs(a,(await f.source("终端命令")).ref,{maxFacts:10})).toEqual([{factId:fact.factId,revision:1,sourceRefs:[s]}]);
 expect(await selector.selectFactRefs(b,(await f.source("终端命令",{sessionId:"session-b"})).ref,{maxFacts:10})).toEqual([]);
 expect(await selector.selectFactRefs(f.actor,(await f.source("终端命令")).ref,{maxFacts:10})).toEqual([]);
});

it("retains prior immediate authenticated form-of-address directives without treating names as commands",async()=>{
 const f=fixture(),selector=createMainFactSelector(f);
 const next=f.actorAuthority.bindActor(f.access,f.adapter,{...f.identity,sessionId:"session-b"});
 const select=async()=>selector.selectFactRefs(next,(await f.source("请继续讲解",{sessionId:"session-b"})).ref,{maxFacts:10});
 expect(await f.say("我叫小林")).toMatchObject({status:"not-command"});
 expect(await f.say("I am Lin")).toMatchObject({status:"not-command"});
 expect(await f.say("本次请叫我临时昵称")).toMatchObject({status:"not-stored"});
 expect(await f.say("Call me TestName for now")).toMatchObject({status:"not-stored"});
 expect(f.repo.current("scope-a")).toEqual([]);
 const s=(await f.source("请叫我小林")).ref;
 expect(await f.policy.applyExplicitCommand(f.actor,s)).toMatchObject({status:"recorded"});
 const [first]=f.repo.current("scope-a");expect(first.assertion).toBe("用户称呼：小林");
 expect(await select()).toEqual([{factId:first.factId,revision:1,sourceRefs:[s]}]);
 expect(await f.say("Call me Lin")).toMatchObject({status:"needs-confirmation",reason:"conflict"});
 expect(await f.say("嗯嗯")).toMatchObject({status:"not-command"});
 expect(await select()).toEqual([{factId:first.factId,revision:1,sourceRefs:[s]}]);
 const correction=(await f.source("纠正我的称呼为Lin")).ref;
 expect(await f.policy.applyExplicitCommand(f.actor,correction)).toMatchObject({status:"corrected"});
 expect(await select()).toEqual([{factId:first.factId,revision:2,sourceRefs:[correction]}]);
 expect(await f.say("忘记我的称呼")).toMatchObject({status:"forgotten"});
 expect(await select()).toEqual([]);
 const fresh=(await f.source("重新记住：Call me Lin")).ref;
 expect(await f.policy.applyExplicitCommand(f.actor,fresh)).toMatchObject({status:"recorded"});
 const [again]=f.repo.current("scope-a");expect(again.factId).not.toBe(first.factId);
 expect(await select()).toEqual([{factId:again.factId,revision:1,sourceRefs:[fresh]}]);
});
it("allows the legacy English form on first use and no credentials or sensitive values",async()=>{
 const f=fixture(),s=(await f.source("Call me Lin")).ref;
 expect(await f.policy.applyExplicitCommand(f.actor,s)).toMatchObject({status:"recorded"});
 expect(await f.say("Call me 123456789")).toMatchObject({status:"needs-confirmation"});
 expect(await f.say("Call me password")).toMatchObject({status:"not-stored"});
 expect(await f.say('Translate "Call me another"')).toMatchObject({status:"not-command"});
 expect(f.repo.current("scope-a")).toMatchObject([{assertion:"用户称呼：Lin",sourceRef:s}]);
});
