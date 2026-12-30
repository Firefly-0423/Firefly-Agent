import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,expect,it} from "vitest";
import {createSmhFixture} from "../context/smh-fixture.test-support";
import {projectKeyForWorkspaceRoot} from "./project-scope";
import {createMainSourceProvider} from "../core/main-source-provider";
import {randomUUID} from "node:crypto";
import {canonicalJson} from "../core/repository-types";
import {createMainPolicy} from "./main-policy";
import {workspacePersonalAttribute} from "./workspace-personal-preference";
import {naturalConsentStatement} from "./natural-job-repository";

const roots: ReturnType<typeof createSmhFixture>[]=[];
function fixture(){const f=createSmhFixture(fs.mkdtempSync(path.join(os.tmpdir(),"f1c-preference-")));roots.push(f);return f;}
afterEach(()=>{for(const f of roots.splice(0)){f.close();fs.rmSync(f.root,{recursive:true,force:true})}});
async function consent(f: ReturnType<typeof fixture>, language:boolean,responseStyle:boolean) {
  const revision = 0, sourceText = naturalConsentStatement(revision,language,responseStyle), id = { providerId: "synthetic", sessionId: "memory-settings-user-events-v1", messageId: randomUUID() };
  f.write(id, { text: sourceText, role: "user", trust: "direct-user-event" });
  const adapter = createMainSourceProvider({ providerId: "synthetic", authorize: (scope, identity) => scope === "scope-a" && identity.sessionId === id.sessionId, withLease: async (identity, run) => run(async () => JSON.parse(fs.readFileSync(path.join(f.root, "synthetic-provider.json"), "utf8"))[canonicalJson(identity)]) });
  f.repo.policyCommand({kind:"naturalJob",scopeKey:"scope-a",commandId:randomUUID(),body:{actorKey:"actor-a",operation:"configure",expectedRevision:revision,language,responseStyle,sourceText,sourceRef:await f.registry.capture(f.access,adapter,id)}});
}
it("default-off direct preferences only create a confirmation candidate and replay it",async()=>{
 const f=fixture(),s=await f.source("I prefer English");
 const result=await f.policy.integrate(f.actor,s.ref,undefined,{desktopPreference:true});
 expect(result.items[0]).toMatchObject({status:"candidate",reason:"confirmation-required"});
 expect(await f.policy.integrate(f.actor,s.ref,undefined,{desktopPreference:true})).toEqual(result);
 expect(await f.policy.recall(f.actor)).toHaveLength(0);
});
it("applies only the enabled personal category and holds conflicts for user confirmation",async()=>{
 const f=fixture();await consent(f,true,false);
 const run=async(t:string)=>f.policy.integrate(f.actor,(await f.source(t,{occurredAt:1699999999000})).ref,undefined,{desktopPreference:true});
 expect((await run("I prefer English")).items[0].status).toBe("active");
 expect((await run("I prefer concise responses")).items[0].status).toBe("candidate");
 expect((await run("Call me Kiwi")).items[0].status).toBe("candidate");
 expect((await run("I prefer Chinese")).items[0].status).toBe("candidate");
 expect((await f.policy.recall(f.actor)).map(x=>x.assertion)).toHaveLength(1);
});
it("keeps repo tool preferences review-only and scoped, and does not turn a project request into a personal candidate",async()=>{
 const f=fixture();const project=projectKeyForWorkspaceRoot("C:/synthetic-A");
 const a=f.actorAuthority.bindActor(f.access,f.adapter,f.identity,{project:()=>project});
 const run=async(t:string)=>f.policy.integrate(a,(await f.source(t)).ref,undefined,{desktopPreference:true});
 expect((await run("I use PowerShell")).items[0].status).toBe("candidate");
 expect((await run("Review repo behavior")).items).toHaveLength(0);
 expect((await f.policy.candidates(a,{limit:10})).items).toMatchObject([{projectKey:project,attribute:"shell"}]);
 expect(await f.policy.recall(a)).toHaveLength(0);
});

it.each(["work","code"] as const)("binds a %s queue receipt to the original workspace; a rebind cannot apply it",async mode=>{
 const f=fixture(),project=projectKeyForWorkspaceRoot("C:/synthetic-A");
 let origin=mode+"-"+"a".repeat(64);
 const a=f.actorAuthority.bindActor(f.access,f.adapter,f.identity,{project:()=>project});
 const policy=createMainPolicy({registry:f.registry,transport:f.transport,actorAuthority:f.actorAuthority,resolveActor:()=>"actor-a",workspaceNaturalContext:t=>t===a?origin:undefined});
 const profile={id:"synthetic",revision:1},capture={runId:"run-a",incarnation:"original-a",workspaceContext:origin};
 const captureText=async(t:string)=>policy.naturalCommand<import("../../../shared/memory-automation-contracts").NaturalJobView>(a,"capture",{sourceRef:(await f.source(t,{occurredAt:1699999999000})).ref,profile,capture});
 const job=await captureText("I always prefer English for our chats");
 expect(job.capture).toEqual(capture);
 expect((await captureText("I use PowerShell")).id).toBeNull();
 const commit=await policy.prepareNaturalSettlement(a,job); origin=mode+"-"+"b".repeat(64);
 await expect(commit({assistantEntryId:"assistant-a",settlementSeq:3},()=>{})).rejects.toThrow("MEMORY_POLICY_NATURAL_SCOPE_DENIED");
 await expect(policy.naturalCommand(a,"dispatch",{jobId:job.id,profile,token:randomUUID(),limits:{requestBytes:300,outputTokens:20}})).rejects.toThrow("MEMORY_POLICY_NATURAL_SCOPE_DENIED");
 await expect(policy.naturalCommand(a,"get",{jobId:job.id})).rejects.toThrow("MEMORY_POLICY_NATURAL_SCOPE_DENIED");
 await expect(policy.naturalCommand(a,"block",{jobId:job.id,reason:"cancelled"})).rejects.toThrow("MEMORY_POLICY_NATURAL_SCOPE_DENIED");
 expect((await policy.naturalCommand<{budget:{requests:number}}>(a,"state")).budget.requests).toBe(0);
});
it("never promotes a repository or multi-clause sentence to the global preference queue",()=>{
 expect(workspacePersonalAttribute("I always prefer English for our chats")).toBe("language");
 expect(workspacePersonalAttribute("I always prefer concise replies")).toBe("response-style");
 expect(workspacePersonalAttribute("I prefer PowerShell")).toBeNull();
 expect(workspacePersonalAttribute("I use English in this repository")).toBeNull();
 expect(workspacePersonalAttribute("I always prefer English for our chats; repository constraints follow")).toBeNull();
});
