import type { ChatMessageItem } from "../components/ChatMessageList";
import type { TaskDelegationDisplayRecord, ToolExecutionRecord, ToolFileChange } from "../../../../../shared/chat-types";
import { normalizeToolTaskResult } from "../../../../../shared/task-result-evidence";
export interface WorkspaceChangedFile { toolId: string; change: ToolFileChange }
export interface WorkspaceRunOutput { id: string; sessionId: string; runId: string; messageId: string; tools: ToolExecutionRecord[]; files: WorkspaceChangedFile[]; tasks: TaskDelegationDisplayRecord[] }
/** Uses run/tool/lifecycle records only; assistant prose is never an artifact or completion signal. */
export function collectWorkspaceOutputs(sessionId: string, messages: readonly ChatMessageItem[]): WorkspaceRunOutput[] {
  if (!sessionId) return [];
  const runs = new Map<string, {
    messageId: string;
    tools: Map<string, ToolExecutionRecord>;
    tasks: Map<string, TaskDelegationDisplayRecord>;
  }>();
  for (const message of messages) {
    if (!message.runId || message.role !== "assistant") continue;
    const tools = (message.toolExecutions ?? []).filter(tool => tool.status !== "running").map(tool => ({
      ...tool, taskResult: tool.name === "delegate_agent" ? normalizeToolTaskResult(tool.taskResult, message.runId) : undefined,
    }));
    const tasks = message.taskDelegations ?? [];
    if (!tools.length && !tasks.length) continue;
    const run = runs.get(message.runId) ?? { messageId: message.id, tools: new Map(), tasks: new Map() };
    run.messageId = message.id;
    // A later assistant segment may repeat a complete tool record or task lifecycle update.
    for (const tool of tools) run.tools.set(tool.id, tool);
    for (const task of tasks) run.tasks.set(task.invocationId, task);
    runs.set(message.runId, run);
  }
  return [...runs].map(([runId, run]) => {
    const tools = [...run.tools.values()];
    return { id: `results:${sessionId}:${runId}`, sessionId, runId, messageId: run.messageId, tools, tasks: [...run.tasks.values()],
      files: tools.flatMap(tool => (tool.changes ?? []).map(change => ({ toolId: tool.id, change }))) };
  });
}
/** Pick the visible task first: an earlier task with files must not fill an empty current one. */
export function latestTaskChanges(
  sessionId: string | null | undefined,
  messages: readonly ChatMessageItem[],
  outputs: readonly WorkspaceRunOutput[],
  visibleRun?: { assistantId: string; runId?: string },
): WorkspaceRunOutput | null {
  if (!sessionId) return null;
  const turn = visibleRun
    ? messages.findLast(message => message.role === "assistant" && message.id === visibleRun.assistantId && message.runId === visibleRun.runId)
    : messages.findLast(message => message.role !== "system");
  if (turn?.role !== "assistant" || !turn.runId) return null;
  return outputs.findLast(output => output.sessionId === sessionId && output.runId === turn.runId && output.files.length > 0) ?? null;
}

export function workspaceFileRevision(sessionId: string, messages: readonly ChatMessageItem[]): string {
  return JSON.stringify([sessionId, ...collectWorkspaceOutputs(sessionId, messages).flatMap(output =>
    [...output.files.map(file => [output.runId, file.toolId, file.change]),
      ...output.tools.flatMap(tool => (tool.taskResult?.writes ?? []).map(write => [output.runId, tool.id, write]))])]);
}
/** Presentation convenience, never a security boundary: workspaceFiles still validates realpath in Main. */
export function workspaceRelativePath(file: string, root?: string): string | null {
  let path = file.replace(/\\/g, "/");
  if (!path || /[\0\r\n]/.test(path) || /^[a-z][a-z\d+.-]*:\/\//i.test(path)) return null;
  if (path.startsWith("/") || /^[a-z]:/i.test(path)) {
    const prefix = root?.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
    if (!root || !( /^[a-z]:/i.test(prefix) ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix))) return null;
    path = path.slice(prefix.length);
  }
  const parts = path.split("/").filter(part => part !== "." && part !== "");
  return parts.length && !parts.includes("..") ? parts.join("/") : null;
}
export function createWorkspaceResultRevealer() {
  const seen = new Set<string>();
  return (sessionId: string, runId: string | undefined, tools: readonly ToolExecutionRecord[], activeSessionId: string | undefined): string | null => {
    if (!runId || !tools.some(tool => tool.status !== "running" && (tool.changes?.length || tool.taskResult))) return null;
    const id = `results:${sessionId}:${runId}`;
    if (seen.has(id)) return null;
    seen.add(id);
    return sessionId === activeSessionId ? id : null;
  };
}

/** A run's changed files open in a panel of their own; its tab id is derived from the run output's id. */
export const CHANGES_TAB_PREFIX = "changes:";
export const changesTabId = (outputId: string) => `${CHANGES_TAB_PREFIX}${outputId}`;
