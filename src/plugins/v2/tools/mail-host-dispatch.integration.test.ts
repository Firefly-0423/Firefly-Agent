import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { ToolDispatchContext } from "../../../main/agent/loop/tool-dispatcher";
import type { PluginManifestV1 } from "../../../shared/plugin-manifest";
import { IPC } from "../../../shared/ipc-channels";
import { HOST_TO_PLUGIN_METHODS } from "../../../shared/plugin-protocol";

const local=vi.hoisted(()=>({
  root: "", sent: [] as {channel:string;payload:unknown}[],
  confirm: vi.fn(async()=>({response:0})),
  send: vi.fn(async()=>{throw Error("NO SMTP");}),
  receive: vi.fn(async()=>{throw Error("NO IMAP");}),
  decrypt: vi.fn((raw:Buffer)=>raw.toString("utf8")),
}));
vi.mock("electron",()=>({
  app:{isPackaged:false,getPath:()=>local.root},
  BrowserWindow:{getAllWindows:()=>[{webContents:{send:(channel:string,payload:unknown)=>local.sent.push({channel,payload})}}]},
  ipcMain:{handle:vi.fn(),removeHandler:vi.fn()},
  dialog:{showMessageBox:local.confirm},
  safeStorage:{isEncryptionAvailable:()=>true,encryptString:(value:string)=>Buffer.from(value),decryptString:local.decrypt},
}));
vi.mock("../../../main/base/storage/storage-context",async original=>({
  ...(await original<typeof import("../../../main/base/storage/storage-context")>()),
  getStorageContext:()=>({ dataRoot:local.root,configRoot:local.root,cacheRoot:local.root,logsRoot:local.root }),
}));
vi.mock("../../../main/features/mail/mail-transport",()=>({send:local.send,receive:local.receive}));
vi.mock("../../../main/platform/interaction/toast-events",()=>({toastEvents:{publishApprovalPending:vi.fn(),publishApprovalSettled:vi.fn()}}));
vi.mock("../../../main/platform/settings/governance-settings",()=>({getGovernanceSettings:()=>({autoModeClassifierEnabled:false})}));
vi.mock("../../../main/model/config/model-settings",async original=>({
  ...(await original<typeof import("../../../main/model/config/model-settings")>()),loadModelSettings:()=>({modelProfiles:[]}),
}));

import { answerApproval, setCurrentLevel } from "../../../main/platform/permission/permission";
import { createDisclosureCatalog } from "../../../main/tooling/registry/disclosure-catalog";
import { ToolRegistry } from "../../../main/tooling/registry/tool-registry";
import { prepareToolRuntime } from "../../../main/agent/runtime/adapter/tool-runtime";
import { dispatchToolCall } from "../../../main/agent/loop/tool-dispatcher";
import { ExecutionLedger } from "../../../main/agent/loop/execution-ledger";
import { createMailHost } from "../../../main/features/mail/mail-host";
import { activeChatTargetRegistry } from "../../../main/platform/interaction/active-chat-target";
import { sessionRunOwners } from "../../../main/features/chat/session-run-owners";
import { setSettingsWindow } from "../../../main/platform/windows/window-state";
import { createPluginToolService,pluginToolId } from "./index";

const expectedDigest="faff7170605ef3317d49428ae870ef70f7b1210ddd475ef275488e293f9f2c3d";
const manifest:PluginManifestV1={
  schemaVersion:1,id:"dev.firefly.mail",name:"Mail fixture",version:"0.1.0",sdk:"^1.2.0",main:"index.cjs",
  tools:[{name:"compose",title:"Draft only",risk:["network","fs-read"],modes:["work","code"]}],
};
const id=pluginToolId(manifest.id,"compose");
const args={to:["reader@example.invalid"],cc:["copy@example.invalid"],subject:"Synthetic subject",body:"Draft only"};
const account={user:"sender@example.invalid",host:"smtp.invalid",port:465,imap:"",receive:false,auto:false,model:"",destination:"",password:"synthetic-fixture-password"};
let cleanup:(()=>void)|undefined;
beforeEach(()=>{
  local.root=fs.mkdtempSync(path.join(os.tmpdir(),"ff-mail-host-dispatch-"));
  local.sent=[];vi.clearAllMocks();setCurrentLevel("per-action");
});
afterEach(()=>{
  cleanup?.();cleanup=undefined;
  setCurrentLevel("read-only");setSettingsWindow(null);
  vi.useRealTimers();vi.restoreAllMocks();fs.rmSync(local.root,{recursive:true,force:true});local.root="";
});

async function fixture(){
  let enabled=true,digest=expectedDigest,controllerReady=false;
  const grant=()=>enabled;
  const stored=()=>({installationId:"test-install",revision:2,approvedStart:{contentSha256:digest},enabled,reapprovalRequired:false});
  const plugin={stateStore:{get:stored,isToolGranted:grant},status:()=>enabled?"enabled":"disabled"};
  const llm={chatNonStream:vi.fn(async()=>{throw Error("NO MODEL");})};
  // The host exists before the controller, exactly as default assembly now does.
  const mail=createMailHost(()=>controllerReady?plugin as never:undefined,llm as never);
  cleanup=()=>mail.close();
  const getAccountFile=()=>path.join(local.root,"mail-accounts.json");
  expect(fs.existsSync(getAccountFile())).toBe(false);
  await expect(mail.compose(args,{caller:"firefly"} as never)).rejects.toThrow("MAIL_REVOKED");
  expect(fs.existsSync(getAccountFile())).toBe(false);
  controllerReady=true;
  mail.changed();
  // This is the same actual Settings command port and same instance used by plugin registration.
  const settingsCommand=mail.command;
  await settingsCommand({op:"save",account});
  const registry=new ToolRegistry();
  const compose=vi.spyOn(mail,"compose");
  const service=createPluginToolService({registry,composeMail:mail.compose,canExecute:grant});
  const hostCall=vi.fn(async (_pluginId:string,method:string)=>{
    if(method===HOST_TO_PLUGIN_METHODS.toolDescribeApproval)return {summary:"Draft only; actual send is separate"};
    if(method===HOST_TO_PLUGIN_METHODS.toolExecute)return {status:"succeeded",output:"firefly.mail.draft.v1"};
    throw Error("Unexpected fixture method");
  });
  const registration={name:"compose",description:"Draft only",parameters:{type:"object",additionalProperties:false,required:["to","cc","subject","body"],properties:{
    to:{type:"array",items:{type:"string"}},cc:{type:"array",items:{type:"string"}},subject:{type:"string"},body:{type:"string"},
  }}};
  service.registerTool({manifest,registration,host:{call:hostCall}});
  const definition=registry.getById(id)!;
  const runId="run-"+randomUUID(),sessionId="session-"+randomUUID(),callId="call-"+randomUUID(),controller=new AbortController();
  const contents=Object.assign(new EventEmitter(),{id:1721,isDestroyed:()=>false});
  activeChatTargetRegistry.setActive({sender:contents as never,sessionId,mode:"work",rendererTargetId:"test-real-owner"});
  sessionRunOwners.set(sessionId,{runId,abort:()=>controller.abort(),settled:Promise.resolve()});
  setSettingsWindow({isDestroyed:()=>false,isFocused:()=>true} as never);
  cleanup=()=>{
    mail.close();sessionRunOwners.delete(sessionId);activeChatTargetRegistry.clearActive(contents as never);contents.emit("destroyed");
  };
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
  const requests=()=>local.sent.filter(e=>e.channel===IPC.PERMISSION_APPROVAL_REQUEST).map(e=>e.payload as {id:string;toolId:string;risks?:string[]});
  const approve=async(allowed=true)=>{
    await vi.waitFor(()=>expect(requests()).toHaveLength(1));
    const req=requests()[0];expect(req.toolId).toBe(id);expect(req.risks).toEqual(["network","fs-read"]);
    answerApproval(req.id,allowed);
  };
  const dispatch=()=>dispatchToolCall(call,ctx);
  return {dispatch,approve,started,compose,settingsCommand,getAccountFile,llm,hostCall,
    revoke:()=>{enabled=false;mail.changed();},
    wrongDigest:()=>{digest="incorrect-digest";mail.changed();},
    wrongOwner:()=>sessionRunOwners.delete(sessionId),
  };
}

it("real force-ask approval reaches the actual host, Settings reads one draft, native Cancel retains it without transport",async()=>{
  const f=await fixture();
  const task=f.dispatch();await f.approve();
  const result=await task;
  expect(result.outcome).toBe("success");
  expect(f.started).toHaveBeenCalledTimes(1);
  expect(f.compose).toHaveBeenCalledTimes(1);
  const view=await f.settingsCommand({op:"list"});
  expect(view.drafts).toHaveLength(1);
  const draft=view.drafts[0];expect(draft).toMatchObject({...args,account:account.user});
  expect(JSON.stringify(view)).not.toContain(account.password);
  const edited="Edited locally before cancellation";
  local.confirm.mockResolvedValueOnce({response:0});
  const cancelled=await f.settingsCommand({op:"send",id:draft.id,body:edited});
  expect(local.confirm).toHaveBeenCalledExactlyOnceWith(expect.anything(),expect.objectContaining({
    detail:expect.stringContaining(edited),defaultId:0,cancelId:0,
  }));
  expect(cancelled.drafts).toHaveLength(1);
  expect(cancelled.drafts[0].id).toBe(draft.id);
  expect(local.send).not.toHaveBeenCalled();expect(local.receive).not.toHaveBeenCalled();expect(f.llm.chatNonStream).not.toHaveBeenCalled();
});

it.each(["denied","revoked","digest-mismatch","wrong-owner"] as const)("real compose cannot leave drafts or transports after %s",async situation=>{
  const f=await fixture();
  const task=f.dispatch();
  if(situation==="revoked")f.revoke();
  if(situation==="digest-mismatch")f.wrongDigest();
  if(situation==="wrong-owner")f.wrongOwner();
  // The real request is answered, including after revocation; its grant checks remain authoritative.
  await f.approve(situation!=="denied");
  const result=await task;
  expect(result.outcome).not.toBe("success");
  expect((await f.settingsCommand({op:"list"})).drafts).toEqual([]);
  expect(local.confirm).not.toHaveBeenCalled();expect(local.send).not.toHaveBeenCalled();expect(local.receive).not.toHaveBeenCalled();
});

it("without a granted controller, the early host timer and compose cannot read the synthetic account or call transports",async()=>{
  vi.useFakeTimers();
  // This is a deliberately unreadable synthetic record; no existing user account is accessed.
  fs.writeFileSync(path.join(local.root,"mail-accounts.json"), '{"payload":{"bogus":"synthetic"}}');
  const host=createMailHost(()=>undefined,{chatNonStream:vi.fn()} as never);
  cleanup=()=>host.close();
  await vi.advanceTimersByTimeAsync(120000);
  await expect(host.compose(args,{caller:"firefly"} as never)).rejects.toThrow("MAIL_REVOKED");
  expect(local.decrypt).not.toHaveBeenCalled();expect(local.receive).not.toHaveBeenCalled();expect(local.send).not.toHaveBeenCalled();
});