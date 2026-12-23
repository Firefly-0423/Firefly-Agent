import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import type { AgentRuntimeDeps } from "../../agent/runtime/agent-runtime";
import type { LocalRetrievalAccess,SearchDisclosureBudget,SearchPolicyState } from "../../tooling/registry/tool-context";

// Only the Electron host location and ancillary providers are fixtures. The store writes
// an actual binding ID, notifies real listeners, and the real runtime issues the reader.
const shellHost=vi.hoisted(()=>({profile:""}));
vi.mock("electron",()=>({app:{getPath:()=>shellHost.profile},shell:{openPath:vi.fn()}}));
let base="",workspace="",home="",ruleRoot="";
beforeEach(()=>{
 vi.resetModules();
 base=fs.mkdtempSync(path.join(os.tmpdir(),"ff-just-read-"));
 workspace=path.join(base,"library");home=path.join(base,"test-home");shellHost.profile=path.join(base,"test-profile");
 for(const p of [workspace,home,shellHost.profile])fs.mkdirSync(p);
 vi.stubEnv(process.platform==="win32"?"USERPROFILE":"HOME",home);
 expect(os.homedir()).toBe(home);
 ruleRoot=path.join(home,".ssh"); // Empty synthetic directory only; never operate on the real home.
 fs.writeFileSync(path.join(workspace,"notes.md"),"ordinary cobalt booking");
});
afterEach(()=>{
 vi.unstubAllEnvs();vi.restoreAllMocks();
 if(path.dirname(base)!==path.resolve(os.tmpdir())||!path.basename(base).startsWith("ff-just-read-"))throw Error("not a test root");
 fs.rmSync(base,{recursive:true,force:true});
});
type Ticket={current(b:SearchDisclosureBudget):SearchPolicyState};
type Planned=LocalRetrievalAccess&{captureWorkspaceReadAuthority?(id:"search_text"):Ticket|undefined};
async function prepare(){
 const {initializeStorageContext}=await import("../../base/storage/storage-context");
 const logs=path.join(shellHost.profile,"logs"),sessions=path.join(shellHost.profile,"session");
 fs.mkdirSync(logs);fs.mkdirSync(sessions);
 initializeStorageContext({kind:"test",applicationName:"Firefly-test",appData:base,userData:shellHost.profile,logs,sessionData:sessions,isolationRoot:base});
 const store=await import("./chats-store");store.initialize();
 const session=store.createSession({mode:"work"});const binding={workspaceRoot:workspace,displayName:"Library",boundAt:100};
 const bind=()=>{expect(store.setWorkspaceBinding(session.id,binding)).not.toBeNull();};bind();
 const {toolRegistry}=await import("../../tooling/registry/tool-registry");
 const {registerSearchTextTool}=await import("../../agent/tools/search-code-tools");registerSearchTextTool({native:"off"});
 const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime");
 const {loadGeneralSettings}=await import("../../platform/settings/settings-facade");
 const profile={id:"w1",provider:"OpenRouter",model:"offline-test",baseUrl:"https://unit.invalid/v1",apiKey:"test-only",explicitTransport:"openai"};
 const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadGeneralSettings,loadModelSettings:()=>({...profile,modelProfiles:[profile],defaultModelProfileId:profile.id}),loadUserProfile:()=>({}),
  skillRegistry:{getEnabled:()=>[],getEnabledForMode:()=>[],getBody:()=>null},socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},
  getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",
  defaultMemory:{openRun:()=>{throw Error("W1 does not open a model or memory run");}}} as unknown as AgentRuntimeDeps);
 const {createMainAttachmentProjectionAuthority}=await import("../../memory/context/main-attachment-projection");
 const main=createMainAttachmentProjectionAuthority();
 const grant=(file:string)=>main.issue({sessionId:session.id,userTurnId:"user-w1",userRevision:1,userText:"Find cobalt",
  attachments:[{kind:"document",filePath:file,name:"exact.md"}],assertCurrent(){if(store.getSessionKind(session.id)?.mode!=="work")throw Error("closed");}});
 const open=async(selection?:ReturnType<typeof grant>)=>{
  const {options}=await runtime.buildOptions({sessionId:session.id,mode:"work",executionMode:"work",userTurnId:"user-w1",messages:[{role:"user",content:"Find cobalt"}]},selection?{attachmentGrant:selection}:undefined);
  expect(options.localRetrieval).toBeDefined();
  return options.localRetrieval! as Planned;
 };
 const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher");
 const {ExecutionLedger}=await import("../../agent/loop/execution-ledger");
 const query=async(lease:Planned)=>{
  const r=await dispatchToolCall({id:"call-w1",name:"search_text",arguments:JSON.stringify({query:"cobalt",response_format:"concise"})},{
    tools:[toolRegistry.getById("search_text")!],state:{uncertainEffects:[],todoItems:[]},executionLedger:new ExecutionLedger(),
    toolContext:{mode:"work",userQuery:"Find cobalt",resolvedWorkspaceRoot:workspace,conversationId:session.id,runId:"run-w1",localRetrieval:lease}});
  expect(r.outcome,r.message).toBe("success");return JSON.parse(r.output!) as {matches:{path:string}[]};
 };
 const {createSearchSendFrame}=await import("../../agent/loop/search-observation");
 const status=(t:Ticket|undefined)=>{
  const frame=createSearchSendFrame({});
  return frame.atFinal(()=>t?t.current(frame.budget!):"not-issued");
 };
 return {open,bind,grant,store,session,query,status};
}
it("existing production reader returns an actual ordinary hit and the store rejects a cleared root",async()=>{
 const f=await prepare(),lease=await f.open();
 expect((await f.query(lease)).matches.map(m=>m.path)).toEqual(["notes.md"]);
 f.store.clearWorkspaceBinding(f.session.id);
 expect(lease.workspaceRoot("search_text")).toBeUndefined();
 expect(lease.assertCandidate("search_text",path.join(workspace,"notes.md"))).toBe(false);
});
it("an independently selected document can outlive the root, without becoming a workspace",async()=>{
 const f=await prepare(),file=path.join(base,"exact.md");fs.writeFileSync(file,"only the independently selected document");
 const lease=await f.open(f.grant(file));f.store.clearWorkspaceBinding(f.session.id);
 expect(lease.current("search_text")).toBe(true);expect(lease.assertCandidate("search_text",file)).toBe(true);
 expect(lease.workspaceRoot("search_text")).toBeUndefined();expect(lease.captureWorkspaceReadAuthority?.("search_text")).toBeUndefined();
});
it("a genuine workspace observation stays usable only for the original desktop binding",async()=>{
 const f=await prepare(),lease=await f.open();expect((await f.query(lease)).matches.map(m=>m.path)).toEqual(["notes.md"]);
 const ticket=lease.captureWorkspaceReadAuthority?.("search_text");const first=f.status(ticket);
 const oldId=f.store.getWorkspaceBinding(f.session.id)!.bindingId;f.store.clearWorkspaceBinding(f.session.id);f.bind();
 expect(f.store.getWorkspaceBinding(f.session.id)!.bindingId).not.toEqual(oldId);
 expect(lease.workspaceRoot("search_text")).toBeUndefined();
 const newer=await f.open();expect((await f.query(newer)).matches.map(m=>m.path)).toEqual(["notes.md"]);
 expect([first,f.status(ticket),f.status(newer.captureWorkspaceReadAuthority?.("search_text"))]).toEqual(["allowed","invalid","allowed"]);
});
it("observation of a newly present protected root permanently retires siblings; new lawful searches work",async()=>{
 const f=await prepare();const a=await f.open(),b=await f.open();
 const t=a.captureWorkspaceReadAuthority?.("search_text"),sibling=b.captureWorkspaceReadAuthority?.("search_text");
 const before=f.status(t);fs.mkdirSync(ruleRoot);
 const changed=f.status(t);fs.rmdirSync(ruleRoot);
 const after=f.status(t),siblingAfter=f.status(sibling);
 const fresh=await f.open();expect((await f.query(fresh)).matches.map(m=>m.path)).toEqual(["notes.md"]);
 expect([before,changed,after,siblingAfter,f.status(fresh.captureWorkspaceReadAuthority?.("search_text"))]).toEqual(["allowed","invalid","invalid","invalid","allowed"]);
});
it("an unobserved external round trip of a synthetic protected root is not a host revocation",async()=>{
 const f=await prepare(),lease=await f.open();expect((await f.query(lease)).matches.map(m=>m.path)).toEqual(["notes.md"]);
 const ticket=lease.captureWorkspaceReadAuthority?.("search_text");fs.mkdirSync(ruleRoot);fs.rmdirSync(ruleRoot);
 expect(f.status(ticket)).toBe("allowed");
});

it("a committed tool disable and re-enable cannot revive the old workspace grant",async()=>{
 const f=await prepare(),lease=await f.open();expect((await f.query(lease)).matches.map(m=>m.path)).toEqual(["notes.md"]);
 const ticket=lease.captureWorkspaceReadAuthority?.("search_text");const initial=f.status(ticket);
 const {loadGeneralSettings,saveGeneralSettings}=await import("../../platform/settings/settings-facade");
 const original=loadGeneralSettings().toolModeOverrides??{};
 saveGeneralSettings({toolModeOverrides:{...original,search_text:{...original.search_text,work:false}}});
 expect(lease.current("search_text")).toBe(false);
 saveGeneralSettings({toolModeOverrides:original});expect(lease.current("search_text")).toBe(false);
 const fresh=await f.open();expect((await f.query(fresh)).matches.map(m=>m.path)).toEqual(["notes.md"]);
 expect([initial,f.status(ticket),f.status(fresh.captureWorkspaceReadAuthority?.("search_text"))]).toEqual(["allowed","invalid","allowed"]);
});