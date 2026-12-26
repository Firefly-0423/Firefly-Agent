import type { TaskWorkspace } from "./new-task-state";
import type { WorkspaceSetResult } from "../../../../../shared/chat-types";
type Host = {
  store(): { setWorkspace(id: string, path: string, selectionRef?: string): Promise<WorkspaceSetResult> } | undefined;
  bound(name: string | undefined): void;
  clear(): void;
};

/** A failed binding leaves the name alone but still consumes the pending choice. */
export async function bindPendingWorkspace(sessionId: string, workspace: TaskWorkspace | undefined, host: Host): Promise<WorkspaceSetResult | undefined> {
  if (!workspace) return;
  try {
    // Inherited grants are admitted by Main at create, not re-signed from a display path.
    if (workspace.inheritWorkspaceFrom && workspace.selectionRef === undefined) return;
    const store = host.store();
    const result = workspace.selectionRef === undefined
      ? await store?.setWorkspace(sessionId, workspace.path)
      : await store?.setWorkspace(sessionId, workspace.path, workspace.selectionRef);
    if (result?.ok && (workspace.selectionRef === undefined || result.binding?.bindingId)) host.bound(workspace.displayName);
    return result;
  } finally {
    host.clear();
  }
}
