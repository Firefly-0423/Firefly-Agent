import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { ToolDispatchContext } from "../../../main/agent/loop/tool-dispatcher";
import type { LogicalInvocationInput } from "../../../main/agent/loop/execution-ledger";
import type { ToolExecutionOutcome } from "../../../main/tooling/registry/tool-call-types";
import type { PluginManifestV1 } from "../../../shared/plugin-manifest";
import { IPC } from "../../../shared/ipc-channels";
import { HOST_TO_PLUGIN_METHODS } from "../../../shared/plugin-protocol";

const ui=vi.hoisted(()=>({sent:[] as {channel:string;payload:unknown}[]}));
vi.mock("electron",()=>({
  app:{isPackaged:false,getPath:vi.fn(()=>"C:\\tmp\\firefly-plugin-tools-test")},
  BrowserWindow:{getAllWindows:()=>[{webContents:{send:(channel:string,payload:unknown)=>ui.sent.push({channel,payload})}}]},
  ipcMain:{handle:vi.fn(),removeHandler:vi.fn()},
}));
vi.mock("../../../main/platform/interaction/toast-events",()=>({toastEvents:{publishApprovalPending:vi.fn(),publishApprovalSettled:vi.fn()}}));
vi.mock("../../../main/platform/settings/governance-settings",()=>({getGovernanceSettings:()=>({autoModeClassifierEnabled:false})}));

import { answerApproval, setCurrentLevel } from "../../../main/platform/permission/permission";
import { createDisclosureCatalog } from "../../../main/tooling/registry/disclosure-catalog";
import { ToolRegistry } from "../../../main/tooling/registry/tool-registry";
import { prepareToolRuntime } from "../../../main/agent/runtime/adapter/tool-runtime";
import { dispatchToolCall } from "../../../main/agent/loop/tool-dispatcher";
import { ExecutionLedger } from "../../../main/agent/loop/execution-ledger";
import { createMailService,type Store } from "../../../main/features/mail/mail-service";
import { createPluginToolService,pluginToolId } from "./index";

const manifest:PluginManifestV1={
  schemaVersion:1,id:"dev.firefly.mail",name:"Mail fixture",version:"0.1.0",sdk:"^1.2.0",main:"index.cjs",
  tools:[{name:"compose",title:"Draft only",risk:["network","fs-read"],modes:["work","code"]}],
};
const id=pluginToolId(manifest.id,"compose");
const args={to:["reader@example.invalid"],cc:["copy@example.invalid"],subject:"Synthetic subject",body:"Draft only"};
const account={user:"sender@example.invalid",host:"smtp.invalid",port:465,imap:"",receive:false,auto:false,model:"",destination:"",password:"dummy-not-a-real-credential"};

beforeEach(()=>{ui.sent=[];setCurrentLevel("per-action");});
afterEach(()=>{setCurrentLevel("read-only");vi.restoreAllMocks();});

async function fixture(){
  let enabled=true,persisted:Store|undefined;
  const grant=()=>enabled?"installation-1:2":undefined;
  const send=vi.fn(async()=>{throw Error("No transport in approval fixture");});
  const receive=vi.fn(async()=>{throw Error("No transport in approval fixture");});
  const mail=createMailService({grant,load:()=>persisted,save:s=>{persisted=structuredClone(s);},models:()=>[],
    send,receive,generate:vi.fn(async()=>{throw Error("No model");}),confirm:vi.fn(async()=>false)});
  await mail.command({op:"save",account});
  const registry=new ToolRegistry();
  const compose=vi.fn(async (original:Record<string,unknown>,ctx:import("../../../main/tooling/registry/tool-context").ToolContext)=>{
    mail.compose(original,[],JSON.stringify([ctx.runId,ctx.toolCallId]),grant()!);return "draft only";
  });
  const service=createPluginToolService({registry,composeMail:compose,canExecute:()=>enabled});
  const hostCall=vi.fn(async (_pluginId:string,method:string)=>{
    if(method===HOST_TO_PLUGIN_METHODS.toolDescribeApproval)return {summary:"Draft only; actual send is separate"};
    if(method===HOST_TO_PLUGIN_METHODS.toolExecute)return {status:"succeeded",output:"firefly.mail.draft.v1"};
    throw Error("Unexpected fixture method");
  });
  const registration={name:"compose",description:"Draft only",parameters:{type:"object",additionalProperties:false,required:["to","cc","subject","body"],properties:{
    to:{type:"array",items:{type:"string"}},cc:{type:"array",items:{type:"string"}},subject:{type:"string"},body:{type:"string"},
  }}};
  const register=()=>service.registerTool({manifest,registration,host:{call:hostCall}});
  register();
  const definition=registry.getById(id)!;
  const runId="run-"+randomUUID(),sessionId="session-"+randomUUID(),callId="call-"+randomUUID(),controller=new AbortController();
  const messages=[{role:"user" as const,content:"Prepare an offline draft, never send"}];
  const vendor={provider:"OpenAI",baseUrl:"https://offline.invalid",model:"fixture",apiKey:""};
  const runtime=prepareToolRuntime({
    signal:controller.signal,sendBaseEvent:()=>{},
    options:{conversationId:sessionId,runId,conversationMode:"work",executionMode:"work",permissionMode:"normal",approvals:"prompt",
      foregroundPublicQuery:true,settings:vendor,messages,tools:[definition]} as never,
    prepared:{threadId:sessionId,runId,systemPrompt:"fixture",vendorConfig:vendor,tools:[definition],runStore:{}} as never,
  });
  const catalog=createDisclosureCatalog([definition],{local:false,frontier:false,mode:"work",
    currentScopedTools:()=>{const current=registry.getById(id);return current?[current]:[];}});
  const started=vi.fn();
  const ledger=new ExecutionLedger();
  const call={name:id,id:callId,arguments:JSON.stringify(args)};
  const ctx:ToolDispatchContext={tools:[definition],state:{todoItems:[],uncertainEffects:[]},toolContext:runtime.toolContext,
    executionLedger:ledger,isExternalAdmitted:d=>catalog.available(d.id)===d,onExecutionStarted:started,
    checkPermission:(toolId,a,signal)=>runtime.checkPermission(toolId,a,signal,{toolCallId:call.id})};
  const requests=()=>ui.sent.filter(e=>e.channel===IPC.PERMISSION_APPROVAL_REQUEST).map(e=>e.payload as {id:string;toolId:string;declaredBy?:string;risks?:string[];runId?:string;toolCallId?:string});
  const approve=async(index:number,allowed=true)=>{
    await vi.waitFor(()=>expect(requests().length).toBeGreaterThan(index));const req=requests()[index];
    expect(req.toolId).toBe(id);expect(req.declaredBy).toBe(manifest.name);
    expect(req.risks).toEqual(["network","fs-read"]);answerApproval(req.id,allowed);return req;
  };
  const dispatch=(overrides:Partial<ToolDispatchContext>={})=>dispatchToolCall(call,{...ctx,...overrides});
  return {dispatch,ctx,call,controller,approve,requests,compose,hostCall,started,mail,send,receive,registry,runtime,definition,
    revoke:()=>{enabled=false;mail.changed();},replace:()=>{service.unregisterTool(manifest.id,"compose");register();},
    drafts:async()=>((await mail.command({op:"list"})).drafts)};
}

it("a real force-ask receipt authorizes exactly one external compose through the ledger and stages one actual host draft",async()=>{
  const f=await fixture();
  expect(f.definition.effectKind).toBe("external_side_effect");
  const request=f.dispatch();await f.approve(0);
  const result=await request;
  expect(result.outcome).toBe("success");
  expect(f.started).toHaveBeenCalledTimes(1);
  expect(f.compose).toHaveBeenCalledTimes(1);
  expect(f.hostCall.mock.calls.filter(c=>c[1]===HOST_TO_PLUGIN_METHODS.toolExecute)).toHaveLength(1);
  expect(await f.drafts()).toMatchObject([{...args,account:account.user}]);
  expect(f.send).not.toHaveBeenCalled();expect(f.receive).not.toHaveBeenCalled();
});

it.each(["denied","revoked","replaced","cancelled","mutated-args","different-call","changed-run","changed-caller","changed-session"] as const)(
  "does not execute an external compose when the actual approval cannot authorize the current %s",async situation=>{
    const f=await fixture();
    const check=f.ctx.checkPermission!;
    const permission:NonNullable<ToolDispatchContext["checkPermission"]>=async(tool,a,signal)=>{
      const decision=await (situation==="different-call"?f.runtime.checkPermission(tool,a,signal,{toolCallId:"different-call-id"}):check(tool,a,signal));
      if(situation==="revoked")f.revoke();
      if(situation==="replaced")f.replace();
      if(situation==="mutated-args")a.subject="Different, unapproved subject";
      if(situation==="changed-run")f.runtime.toolContext.runId="different-actual-child-run";
      if(situation==="changed-caller")f.runtime.toolContext.caller={partnerId:"different-actor",partnerName:"Fixture"};
      if(situation==="changed-session")f.runtime.toolContext.conversationId="different-conversation";
      return decision;
    };
    const request=f.dispatch({checkPermission:permission});
    if(situation==="cancelled"){
      await vi.waitFor(()=>expect(f.requests()).toHaveLength(1));f.controller.abort();
    }else await f.approve(0,situation!=="denied");
    const result=await request;
    expect(result.outcome).not.toBe("success");
    expect(f.started).not.toHaveBeenCalled();expect(f.compose).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();expect(f.receive).not.toHaveBeenCalled();
  },
);

it("never dispatches an external compose without an approval service",async()=>{
  const f=await fixture();const result=await f.dispatch({checkPermission:undefined});
  expect(result.outcome).toBe("not_executed");expect(f.requests()).toHaveLength(0);
  expect(f.started).not.toHaveBeenCalled();expect(f.compose).not.toHaveBeenCalled();
});

it("rechecks fresh external ownership after pre-lookup validation while the ledger owns execution",async()=>{
  const f=await fixture();
  class RevokingLedger extends ExecutionLedger{
    async execute(input:LogicalInvocationInput,run:()=>Promise<ToolExecutionOutcome>){
      return super.execute(input,()=>{f.revoke();return run();});
    }
  }
  const request=f.dispatch({executionLedger:new RevokingLedger()});await f.approve(0);
  expect((await request).outcome).not.toBe("success");
  expect(f.started).not.toHaveBeenCalled();expect(f.compose).not.toHaveBeenCalled();
});

it("a matching freshly approved cached replay cannot dispatch twice; revocation during cached lookup blocks disclosure",async()=>{
  const f=await fixture();
  let revokeOnCached=false;
  class CacheLedger extends ExecutionLedger{
    async execute(input:LogicalInvocationInput,run:()=>Promise<ToolExecutionOutcome>){
      const result=await super.execute(input,run);
      if(result.cached&&revokeOnCached)f.revoke();
      return result;
    }
  }
  const ledger=new CacheLedger();
  const first=f.dispatch({executionLedger:ledger});await f.approve(0);
  expect((await first).outcome).toBe("success");
  const replay=f.dispatch({executionLedger:ledger});await f.approve(1);
  expect((await replay).outcome).toBe("success");
  expect(f.compose).toHaveBeenCalledTimes(1);expect(f.started).toHaveBeenCalledTimes(1);
  const unapproved=await f.dispatch({executionLedger:ledger,checkPermission:async()=>true});
  expect(unapproved.outcome).toBe("not_executed");expect(JSON.stringify(unapproved)).not.toContain("draft only");
  revokeOnCached=true;
  const revoked=f.dispatch({executionLedger:ledger});await f.approve(2);
  const result=await revoked;
  expect(result.outcome).toBe("not_executed");expect(JSON.stringify(result)).not.toContain("draft only");
  expect(f.compose).toHaveBeenCalledTimes(1);expect(f.started).toHaveBeenCalledTimes(1);
});

it("an abandoned approved preflight cannot lend its receipt to a later newly parsed invocation",async()=>{
  const f=await fixture();
  class AbandoningLedger extends ExecutionLedger{
    async execute(_input:LogicalInvocationInput,_run:()=>Promise<ToolExecutionOutcome>):Promise<{outcome:ToolExecutionOutcome;cached:boolean}>{
      throw Error("synthetic ledger rejection before final dispatch");
    }
  }
  const first=f.dispatch({executionLedger:new AbandoningLedger()});await f.approve(0);
  await expect(first).rejects.toThrow("synthetic ledger rejection");
  const second=await f.dispatch({checkPermission:async()=>true});
  expect(second.outcome).toBe("not_executed");
  expect(f.compose).not.toHaveBeenCalled();expect(f.started).not.toHaveBeenCalled();
});

it("preserves the real non-idempotent external ledger in-flight fence",async()=>{
  const f=await fixture();
  let released!:()=>void,entered!:()=>void;
  const release=new Promise<void>(r=>{released=r;});
  const inFlight=new Promise<void>(r=>{entered=r;});
  class PausingLedger extends ExecutionLedger{
    async execute(input:LogicalInvocationInput,run:()=>Promise<ToolExecutionOutcome>){
      return super.execute(input,async()=>{entered();await release;return run();});
    }
  }
  const ledger=new PausingLedger();
  const first=f.dispatch({executionLedger:ledger});await f.approve(0);await inFlight;
  try{
    const duplicate=f.dispatch({executionLedger:ledger});await f.approve(1);
    await expect(duplicate).rejects.toThrow("External invocation is already in progress");
  }finally{released();}
  expect((await first).outcome).toBe("success");
  expect(f.compose).toHaveBeenCalledTimes(1);expect(f.started).toHaveBeenCalledTimes(1);
  expect(f.send).not.toHaveBeenCalled();
});
