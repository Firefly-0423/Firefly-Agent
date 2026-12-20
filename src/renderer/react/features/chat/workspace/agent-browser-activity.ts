import type { ConversationMode, ToolExecutionRecord } from "../../../../../shared/chat-types";

export interface AgentBrowserActivity {
  sessionId: string;
  assistantId: string;
  runId: string;
  toolId: string;
  status: ToolExecutionRecord["status"] | "interrupted";
}

/** Project only the registered tool's lifecycle, never a URL, prompt or returned page content. */
export function advanceAgentBrowserActivity(
  previous: AgentBrowserActivity | undefined,
  input: { sessionId: string; assistantId: string; runId: string; mode: ConversationMode; tools: readonly ToolExecutionRecord[] },
): { activity: AgentBrowserActivity; focus: boolean } | undefined {
  if (input.mode === "chat") return;
  const tool = input.tools.findLast(entry => entry.name === "browser_workspace");
  if (!tool) return;
  const sameRun = previous?.sessionId === input.sessionId && previous.assistantId === input.assistantId && previous.runId === input.runId;
  if (sameRun && previous?.toolId === tool.id && previous.status === tool.status) return;
  return {
    activity: { sessionId: input.sessionId, assistantId: input.assistantId, runId: input.runId, toolId: tool.id, status: tool.status },
    // Once per live run: background results or later tool steps must not retake focus.
    focus: !sameRun && tool.status === "running",
  };
}
