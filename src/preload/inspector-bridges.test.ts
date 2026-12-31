import { expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc-channels";
import { createSideChatApi, createWorkspaceTerminalApi } from "./inspector-bridges";

function fixture() {
  const subscriptions = new Map<string,Set<(...args:any[])=>void>>();
  return {
    invoke: vi.fn(async (_channel:string,..._args:unknown[])=>({ok:true})),
    on(channel:string, callback:(...args:any[])=>void) {
      const listeners=subscriptions.get(channel)??new Set();listeners.add(callback);subscriptions.set(channel,listeners);
    },
    removeListener(channel:string, callback:(...args:any[])=>void) { subscriptions.get(channel)?.delete(callback); },
    event(channel:string, message:unknown) { for(const listener of subscriptions.get(channel)??[]) listener({sender:"never expose actual Electron event"},message); },
    listeners(channel:string) { return subscriptions.get(channel)?.size??0; },
  };
}

it("only exposes the seven bounded terminal methods plus its metadata subscription; the private document key stays in preload", async () => {
  const ipc=fixture(), pageKey="main-document-key";
  const api=createWorkspaceTerminalApi(ipc,pageKey);
  expect(Object.keys(api).sort()).toEqual(["close","listJobs","onChanged","open","read","resize","stopJob","write"]);
  const terminalId="11111111-1111-4111-8111-111111111111";
  const openRequestToken="22222222-2222-4222-8222-222222222222";
  const open={sessionId:"parent",cols:80,rows:24,openRequestToken};
  const write={terminalId,dataBase64:"YQ=="};
  const resize={terminalId,cols:100,rows:30};
  const read={terminalId,afterSeq:0};
  const close={terminalId,displayClearedToken:"33333333-3333-4333-8333-333333333333"};
  const jobs={sessionId:"parent"};
  const stop={sessionId:"parent",jobToken:"job"};
  await api.open(open);await api.write(write);await api.resize(resize);await api.read(read);
  await api.close(close);await api.close({openRequestToken});await api.listJobs(jobs);await api.stopJob(stop);
  expect(ipc.invoke.mock.calls).toStrictEqual([
    [IPC.USER_TERMINAL_OPEN,pageKey,open],[IPC.USER_TERMINAL_WRITE,pageKey,write],
    [IPC.USER_TERMINAL_RESIZE,pageKey,resize],[IPC.USER_TERMINAL_READ,pageKey,read],
    [IPC.USER_TERMINAL_CLOSE,pageKey,close],[IPC.USER_TERMINAL_CLOSE,pageKey,{openRequestToken}],[IPC.USER_TERMINAL_LIST_JOBS,pageKey,jobs],
    [IPC.USER_TERMINAL_STOP_JOB,pageKey,stop],
  ]);
});

it("only exposes side-scoped chat and task controls plus the text event subscription; uses a separate private page key", async () => {
  const ipc=fixture(), pageKey="main-document-key";
  const api=createSideChatApi(ipc,pageKey);
  expect(Object.keys(api).sort()).toEqual(["cancel","close","configure","configureTask","onEvent","open","resolveApproval","send","status","taskStatus"]);
  const parent="parent", key={sideId:"side-1",generation:1};
  const send={...key,intentId:"intent",text:"private side-only question"};
  const cancel={...key,intentId:"intent",runId:"run"};
  const patch={...key,modelProfileId:'model-b'};
  const decision={...cancel,approvalId:"approval-1",allowed:false};
  const task={...key,taskId:'task-1',childRunId:'run-2'};
  await api.configure(patch);await api.taskStatus(task);await api.configureTask({...task,modelProfileId:'model-c'});
  await api.open(parent);await api.send(send);await api.status(key);await api.resolveApproval(decision);await api.cancel(cancel);await api.close(key);
  expect(ipc.invoke.mock.calls).toStrictEqual([
    [IPC.SIDE_CHAT_CONFIGURE,pageKey,patch],[IPC.SIDE_TASK_STATUS,pageKey,task],[IPC.SIDE_TASK_CONFIGURE,pageKey,{...task,modelProfileId:'model-c'}],
    [IPC.SIDE_CHAT_OPEN,pageKey,parent],[IPC.SIDE_CHAT_SEND,pageKey,send],
    [IPC.SIDE_CHAT_STATUS,pageKey,key],[IPC.SIDE_CHAT_APPROVAL_RESOLVE,pageKey,decision],[IPC.SIDE_CHAT_CANCEL,pageKey,cancel],[IPC.SIDE_CHAT_CLOSE,pageKey,key],
  ]);
});

it("does not relay raw IPC sender or extra terminal contents/side reasoning fields and removes exact listeners", () => {
  const ipc=fixture();
  const terminal=createWorkspaceTerminalApi(ipc,"page");
  const side=createSideChatApi(ipc,"page");
  const terminalNotices:unknown[]=[];
  const sideNotices:unknown[]=[];
  const offTerminal=terminal.onChanged(notice=>terminalNotices.push(notice));
  const offSide=side.onEvent(notice=>sideNotices.push(notice));
  const terminalNotice={terminalId:"11111111-1111-4111-8111-111111111111",phase:"closing",settled:false,lastSeq:2,exitCode:null,clearToken:"33333333-3333-4333-8333-333333333333",openRequestToken:"22222222-2222-4222-8222-222222222222"};
  const sideNotice={sideId:"side-44444444-4444-4444-8444-444444444444",generation:1,intentId:"side-intent-55555555-5555-4555-8555-555555555555",runId:"run",assistantTurnId:"turn",seq:1,type:"text-delta",text:"answer"};
  ipc.event(IPC.USER_TERMINAL_CHANGED,{...terminalNotice,rawOutput:"PRIVATE"});
  ipc.event(IPC.SIDE_CHAT_EVENT,{...sideNotice,reasoning:"PRIVATE",sessionId:"hidden-session",toolResult:"PRIVATE"});
  const revokedNotice={sideId:sideNotice.sideId,generation:1,seq:2,type:"revoked"};
  ipc.event(IPC.SIDE_CHAT_EVENT,{...revokedNotice,rawBody:"PRIVATE",sessionId:"hidden-session",runId:"never relay"});
  const {text:_discard, ...sideIdentity}=sideNotice;
  const safeError={...sideIdentity,type:"error",terminal:"runtime_error",seq:3};
  ipc.event(IPC.SIDE_CHAT_EVENT,{...safeError,safeCode:"RAW_PROVIDER_SECRET",text:"RAW_PROVIDER_SECRET"});
  const controlsNotice={...sideIdentity,type:"controls",seq:4};
  ipc.event(IPC.SIDE_CHAT_EVENT,{...controlsNotice,text:"PRIVATE",reasoning:"PRIVATE",safeCode:"SIDE_CHAT_FAILED",terminal:"success",profileId:"not-relayed"});
  const approvalNotice={...sideIdentity,type:"approval",seq:5};
  ipc.event(IPC.SIDE_CHAT_EVENT,{...approvalNotice,text:"PRIVATE",approvalId:"not-relayed",args:{path:"PRIVATE"}});
  ipc.event(IPC.SIDE_CHAT_EVENT,{...revokedNotice,seq:-1});
  ipc.event(IPC.SIDE_CHAT_EVENT,{...revokedNotice,sideId:"44444444-4444-4444-8444-444444444444"});
  ipc.event(IPC.SIDE_CHAT_EVENT,{...sideNotice,generation:0});
  ipc.event(IPC.SIDE_CHAT_EVENT,{...sideNotice,text:"x".repeat(16385)});
  ipc.event(IPC.USER_TERMINAL_CHANGED,{...terminalNotice,openRequestToken:"not-a-token"});
  const getter=vi.fn(()=>"not allowed");
  ipc.event(IPC.USER_TERMINAL_CHANGED,Object.defineProperty({...terminalNotice},"terminalId",{get:getter,enumerable:true}));
  expect(getter).not.toHaveBeenCalled();
  ipc.event(IPC.SIDE_CHAT_EVENT,null);
  ipc.event(IPC.USER_TERMINAL_CHANGED,null);
  expect(terminalNotices).toStrictEqual([terminalNotice]);
  expect(sideNotices).toStrictEqual([sideNotice,revokedNotice,safeError,controlsNotice,approvalNotice]);
  offTerminal();offTerminal();offSide();
  expect(ipc.listeners(IPC.USER_TERMINAL_CHANGED)).toBe(0);
  expect(ipc.listeners(IPC.SIDE_CHAT_EVENT)).toBe(0);
  ipc.event(IPC.USER_TERMINAL_CHANGED,terminalNotice);ipc.event(IPC.SIDE_CHAT_EVENT,sideNotice);
  expect(terminalNotices).toHaveLength(1);
  expect(sideNotices).toHaveLength(5);
});
