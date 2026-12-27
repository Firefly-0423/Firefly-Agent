import { createHash } from "node:crypto";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createWorkspaceBindingOwner, type WorkspaceRestartPort, type WorkspaceBindingOwner } from "./workspace-binding-owner";
import { captureWorkspaceRestartSession } from "./chats-store";
import { createWorkspaceRestartRuntime, createWorkspaceRestartSnapshot } from "./workspace-restart-record";
import type { WorkspaceRestartCredentials } from "../../platform/security/workspace-restart-credentials";

/** Integrates the one existing workspace Owner, ordinary session store, and SQLite incarnation.
 * Used only by the explicitly enabled isolated Main candidate until OS lifetime verification. */
export function createWorkspaceRestartLifecycle(input:{root:string; credentials:WorkspaceRestartCredentials; transcript:ConversationTranscriptStore}) {
  const epoch=input.transcript.workspaceRestartEpoch();
  if(!epoch)throw Error("WORKSPACE_RESTART_EPOCH");
  const runtime=createWorkspaceRestartRuntime({...input.credentials,...createWorkspaceRestartSnapshot(input.root)},epoch);
  let entry:Parameters<WorkspaceRestartPort["register"]>[0]|undefined;
  let frozen:(()=>void)|undefined;
  let commit:(()=>void)|undefined;
  const witness=(id:string,mode:"work"|"code",establish:boolean):string|undefined=>{
    const session=captureWorkspaceRestartSession(owner,id,mode);
    if(!session)return undefined;
    const generation=input.transcript.workspaceSessionIncarnation(id,establish);
    if(!generation||!session.current())return undefined;
    return createHash("sha256").update(JSON.stringify([generation,session.account,mode])).digest("hex");
  };
  const owner:WorkspaceBindingOwner=createWorkspaceBindingOwner({
    register(lifecycle){entry=lifecycle;},
    consumeVerified:runtime.consume,
    admitSession:(id,mode)=>witness(id,mode,true),
    currentSession:(id,mode)=>witness(id,mode,false),
    seal(rows){commit=runtime.prepareSeal(rows);}
  });
  return {
    owner,
    restore(){entry!.restoreAtStartup();},
    freeze(){frozen=entry!.freezeForNormalQuit();},
    prepareCleanQuit(reason:string){
      if(reason!=="before-quit"||!frozen)return undefined;
      const capture=frozen;frozen=undefined;
      capture(); // SQLite is still open, Owner already irreversibly frozen.
      return commit;
    }
  };
}
