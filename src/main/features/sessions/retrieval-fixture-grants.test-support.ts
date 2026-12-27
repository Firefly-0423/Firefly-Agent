import path from "node:path";
import type {PendingChatAttachment} from "../../../shared/chat-types";
import {createMainAttachmentProjectionAuthority} from "../../memory/context/main-attachment-projection";
import {createWorkspaceBindingOwner,directoryKey} from "./workspace-binding-owner";

/** Exercise the actual Main owner and grant constructors, using only per-test files. */
export function fixtureWorkspace(session:string,mode:"work"|"code",root:string){
  const owner=createWorkspaceBindingOwner();
  owner.created(session,mode,false);
  const tx=owner.begin(session),key=directoryKey(root);
  if(!tx||!key)throw Error("missing fixture directory");
  const binding=tx.newBinding({workspaceRoot:root,displayName:path.basename(root),boundAt:1});
  if(!tx.publish(binding,{root,key}))throw Error("fixture root not admitted");
  const scope=owner.scope(session)!;
  return {binding,directoryCurrent:scope.directoryCurrent,observedDirectoryKey:scope.observedDirectoryKey};
}
export function fixtureAttachments(session:string,documents:()=>readonly PendingChatAttachment[]){
  const selected=documents();
  if(!selected.length)return undefined;
  const original=JSON.stringify(selected);
  const owner=createMainAttachmentProjectionAuthority();
  return owner.issue({sessionId:session,userTurnId:"fixture-selection",userRevision:1,userText:"Selected by fixture.",
    attachments:selected,assertCurrent(){if(JSON.stringify(documents())!==original)throw Error("fixture selection withdrawn");}});
}
