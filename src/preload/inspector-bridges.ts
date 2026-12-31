import { IPC } from "../shared/ipc-channels";
import type { TerminalChanged, WorkspaceTerminalAPI } from "../shared/user-terminal-types";
import type { SideChatApi, SideEvent, SideTerminal } from "../shared/side-chat";

interface InspectorIpcRenderer {
  invoke(channel:string,...args:unknown[]):Promise<any>;
  on(channel:string,listener:(event:unknown,payload:unknown)=>void):unknown;
  removeListener(channel:string,listener:(event:unknown,payload:unknown)=>void):unknown;
}
function record(value:unknown):Record<string,unknown>|null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const result: Record<string,unknown> = Object.create(null);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!descriptor.enumerable || !("value" in descriptor)) return null;
      result[key] = descriptor.value;
    }
    return result;
  } catch { return null; }
}
const id = (value:unknown):value is string => typeof value==="string" && value.length>0 && value.length<=256 && !/[\u0000-\u001f\u007f]/.test(value);
const uuidV4 = (value:unknown):value is string => typeof value==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const sideKey = (value:unknown):value is string => typeof value==="string" && value.startsWith("side-") && uuidV4(value.slice(5));
const sideIntent = (value:unknown):value is string => typeof value==="string" && value.startsWith("side-intent-") && uuidV4(value.slice(12));
const safeSideCode = (value:unknown):value is string => typeof value==="string" && ["SIDE_CHAT_UNAVAILABLE","SIDE_CHAT_OUTPUT_LIMIT","SIDE_CHAT_TIMEOUT","SIDE_CHAT_FAILED"].includes(value);
const sequence = (value:unknown):value is number => typeof value==="number" && Number.isSafeInteger(value) && value>=0;
function terminalChanged(value:unknown):TerminalChanged|null {
  const notice=record(value);
  if(!notice)return null;
  const {terminalId,phase,settled,lastSeq,exitCode,clearToken,openRequestToken}=notice;
  if(!uuidV4(terminalId) || (phase!=="starting"&&phase!=="running"&&phase!=="closing"&&phase!=="closed"&&phase!=="failed") ||
     typeof settled!=="boolean" || !sequence(lastSeq) ||
     (exitCode!==null&&(typeof exitCode!=="number"||!Number.isSafeInteger(exitCode))) ||
     (clearToken!==undefined&&!uuidV4(clearToken)) || (openRequestToken!==undefined&&!uuidV4(openRequestToken))) return null;
  return {terminalId,phase,settled,lastSeq,exitCode,...(clearToken!==undefined?{clearToken}:{}),
    ...(openRequestToken!==undefined?{openRequestToken}:{})};
}
function sideTerminal(value:unknown):value is SideTerminal {
  return value==="success"||value==="cancelled"||value==="timeout"||value==="runtime_error";
}
function sideEvent(value:unknown):SideEvent|null {
  const notice=record(value);
  if(!notice)return null;
  const {sideId,generation,seq,type}=notice;
  if(!sideKey(sideId)||!sequence(generation)||generation<1||!sequence(seq)||seq<1) return null;
  // A retired owner can invalidate the old pane without granting a run or carrying any old content.
  if(type==="revoked") return {sideId,generation,seq,type};
  const {intentId,runId,assistantTurnId,text,terminal,safeCode}=notice;
  if(!sideIntent(intentId)||!id(runId)||!id(assistantTurnId)||
      (type!=="started"&&type!=="text-delta"&&type!=="finished"&&type!=="error"&&type!=="controls"&&type!=="approval")||
      (type==="text-delta"&&(typeof text!=="string" || text.length>16*1024 || new TextEncoder().encode(text).byteLength>16*1024))||
      (terminal!==undefined&&!sideTerminal(terminal)))return null;
  if(type==="controls"||type==="approval")return {sideId,generation,intentId,runId,assistantTurnId,seq,type};
  return {sideId,generation,intentId,runId,assistantTurnId,seq,type,
    ...(type==="text-delta"&&typeof text==="string"?{text}:{}),
    ...(terminal!==undefined?{terminal}:{}),...(safeSideCode(safeCode)?{safeCode}:{})};
}

export function createWorkspaceTerminalApi(ipcRenderer:InspectorIpcRenderer,pageTargetKey:string):WorkspaceTerminalAPI {
  return {
    open:request=>ipcRenderer.invoke(IPC.USER_TERMINAL_OPEN,pageTargetKey,request),
    write:request=>ipcRenderer.invoke(IPC.USER_TERMINAL_WRITE,pageTargetKey,request),
    resize:request=>ipcRenderer.invoke(IPC.USER_TERMINAL_RESIZE,pageTargetKey,request),
    read:request=>ipcRenderer.invoke(IPC.USER_TERMINAL_READ,pageTargetKey,request),
    close:request=>ipcRenderer.invoke(IPC.USER_TERMINAL_CLOSE,pageTargetKey,request),
    listJobs:request=>ipcRenderer.invoke(IPC.USER_TERMINAL_LIST_JOBS,pageTargetKey,request),
    stopJob:request=>ipcRenderer.invoke(IPC.USER_TERMINAL_STOP_JOB,pageTargetKey,request),
    onChanged(listener) {
      let live=true;
      const receive=(_event:unknown,payload:unknown)=>{
        if(!live)return;
        const notice=terminalChanged(payload);
        if(notice)listener(notice);
      };
      ipcRenderer.on(IPC.USER_TERMINAL_CHANGED,receive);
      return ()=>{if(live){live=false;ipcRenderer.removeListener(IPC.USER_TERMINAL_CHANGED,receive);}};
    },
  };
}
export function createSideChatApi(ipcRenderer:InspectorIpcRenderer,pageTargetKey:string):SideChatApi {
  return {
    configure:request=>ipcRenderer.invoke(IPC.SIDE_CHAT_CONFIGURE,pageTargetKey,request),
    resolveApproval:request=>ipcRenderer.invoke(IPC.SIDE_CHAT_APPROVAL_RESOLVE,pageTargetKey,request),
    taskStatus:request=>ipcRenderer.invoke(IPC.SIDE_TASK_STATUS,pageTargetKey,request),
    configureTask:request=>ipcRenderer.invoke(IPC.SIDE_TASK_CONFIGURE,pageTargetKey,request),
    open:(parentSessionId, expectedWorkspaceBindingId)=>expectedWorkspaceBindingId === undefined
      ? ipcRenderer.invoke(IPC.SIDE_CHAT_OPEN,pageTargetKey,parentSessionId)
      : ipcRenderer.invoke(IPC.SIDE_CHAT_OPEN,pageTargetKey,parentSessionId,expectedWorkspaceBindingId),
    send:request=>ipcRenderer.invoke(IPC.SIDE_CHAT_SEND,pageTargetKey,request),
    status:request=>ipcRenderer.invoke(IPC.SIDE_CHAT_STATUS,pageTargetKey,request),
    cancel:request=>ipcRenderer.invoke(IPC.SIDE_CHAT_CANCEL,pageTargetKey,request),
    close:request=>ipcRenderer.invoke(IPC.SIDE_CHAT_CLOSE,pageTargetKey,request),
    onEvent(listener) {
      let live=true;
      const receive=(_event:unknown,payload:unknown)=>{
        if(!live)return;
        const notice=sideEvent(payload);
        if(notice)listener(notice);
      };
      ipcRenderer.on(IPC.SIDE_CHAT_EVENT,receive);
      return ()=>{if(live){live=false;ipcRenderer.removeListener(IPC.SIDE_CHAT_EVENT,receive);}};
    },
  };
}
