import type { WorkspaceInheritanceRef } from "../../../../../shared/chat-types";
export type ProjectTaskIntent = { selectionRef: string } | { sourceSessionId: string };
export type TaskWorkspace = { path: string; displayName?: string; selectionRef?: string; inheritWorkspaceFrom?: WorkspaceInheritanceRef };
type Binding = { workspaceRoot: string; displayName?: string; sessionId?: string; bindingId?: string };

export function inheritedTaskWorkspace(explicit: TaskWorkspace | undefined, binding: Binding | undefined, pending: TaskWorkspace | undefined): TaskWorkspace | undefined {
  if (explicit) return { path: explicit.path, displayName: explicit.displayName, ...(explicit.selectionRef !== undefined ? { selectionRef: explicit.selectionRef } : explicit.inheritWorkspaceFrom ? { inheritWorkspaceFrom: explicit.inheritWorkspaceFrom } : {}) };
  if (binding?.workspaceRoot) return { path: binding.workspaceRoot, displayName: binding.displayName, ...(binding.sessionId && binding.bindingId ? { inheritWorkspaceFrom: { sessionId: binding.sessionId, bindingId: binding.bindingId } } : {}) };
  return pending;
}

export function withoutKey<T extends object>(state: T, key: keyof T): T {
  const next = { ...state };
  delete next[key];
  return next;
}
