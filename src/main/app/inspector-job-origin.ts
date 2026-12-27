import type { ConversationMode } from "../../shared/chat-types";

interface WorkspaceProof {
  readonly binding: {readonly workspaceRoot: string; readonly bindingId?: string};
  directoryCurrent(): boolean;
}
interface Origin {
  readonly sessionId: string;
  readonly runId: string;
  readonly mode: ConversationMode;
  readonly workspaceAuthority: WorkspaceProof;
}
interface Ports {
  storageIdentity(): object | undefined;
  findActiveConversationForRun(id: string): string | undefined;
  captureWorkspace(id: string, mode: "work" | "code"): WorkspaceProof | null | undefined;
}

/** Corroborate the original host receipt; never classify a running job by a replacement workspace grant. */
export function createInspectorJobOriginCapture(ports: Ports) {
  return (origin: Origin) => {
    try {
      const {sessionId,runId,mode,workspaceAuthority: original} = origin;
      if (!sessionId || !runId || (mode !== "work" && mode !== "code")) return null;
      const account = ports.storageIdentity();
      const {workspaceRoot:root,bindingId} = original.binding;
      if (!account || !bindingId || !root ||
          ports.findActiveConversationForRun(runId) !== sessionId || !original.directoryCurrent()) return null;
      const corroborating = ports.captureWorkspace(sessionId,mode);
      if (!corroborating || corroborating.binding.bindingId !== bindingId ||
          corroborating.binding.workspaceRoot !== root || !corroborating.directoryCurrent() ||
          !original.directoryCurrent() || ports.findActiveConversationForRun(runId) !== sessionId ||
          ports.storageIdentity() !== account) return null;
      return Object.freeze({sessionId,mode,root,bindingId,storageIdentity:account});
    } catch { return null; }
  };
}
