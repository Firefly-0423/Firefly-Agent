import { app } from "electron";
import type { SideControlPatch } from "../../../shared/side-session-controls";
import { getLiveChildControls } from "../../agent/tasks/live-child-controls";
import { getTaskSessionStore } from "../../agent/tasks/task-session-store";
import { isLiveSideChatLease, type SideChatLease } from "../../platform/interaction/side-chat-owner";
import { getCurrentLevel } from "../../platform/permission/permission";
import { getWorkspaceBinding } from "../sessions/chats-store";

function admitted(lease:SideChatLease){
  if (!isLiveSideChatLease(lease)) throw Error("SIDE_TASK_UNAVAILABLE");
  const binding=getWorkspaceBinding(lease.parentSessionId);
  if (!binding?.bindingId || !isLiveSideChatLease(lease)) throw Error("SIDE_TASK_UNAVAILABLE");
  const controls=getLiveChildControls(getTaskSessionStore(app.getPath("userData")));
  const scope={parentSessionId:lease.parentSessionId,workspaceRoot:binding.workspaceRoot,bindingId:binding.bindingId,
    parentFileAccessLevel:getCurrentLevel()};
  return {controls,scope};
}
export function inspectLiveChildTask(lease:SideChatLease,key:{taskId:string;childRunId:string}){
  const {controls,scope}=admitted(lease);
  return controls.status(scope,key);
}
export function configureLiveChildTask(lease:SideChatLease,key:{taskId:string;childRunId:string},patch:SideControlPatch){
  const {controls,scope}=admitted(lease);
  return controls.configure(scope,key,patch);
}
