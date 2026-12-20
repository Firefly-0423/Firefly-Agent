import { describe, expect, it } from "vitest";
import type { ToolExecutionRecord } from "../../../../../shared/chat-types";
import { advanceAgentBrowserActivity } from "./agent-browser-activity";

const context = { sessionId: "s", assistantId: "a", runId: "r", mode: "work" as const };
const browser = (id: string, status: ToolExecutionRecord["status"]): ToolExecutionRecord =>
  ({ id, name: "browser_workspace", status });

describe("agent browser presentation", () => {
  it("ignores ordinary tool text and disallows the Agent focus signal in Chat", () => {
    const unrelated = { ...browser("other", "running"), name: "fetch_url", displayName: "browser_workspace", result: "browser_workspace" };
    expect(advanceAgentBrowserActivity(undefined, { ...context, tools: [unrelated] })).toBeUndefined();
    expect(advanceAgentBrowserActivity(undefined, { ...context, mode: "chat", tools: [browser("open", "running")] })).toBeUndefined();
  });

  it("requests focus only on the first live browser tool in a run", () => {
    const first = advanceAgentBrowserActivity(undefined, { ...context, tools: [browser("open", "running")] });
    expect(first).toEqual({ focus: true, activity: { sessionId: "s", assistantId: "a", runId: "r", toolId: "open", status: "running" } });
    const second = advanceAgentBrowserActivity(first!.activity, { ...context, tools: [browser("open", "success"), browser("observe", "running")] });
    expect(second).toEqual({ focus: false, activity: { sessionId: "s", assistantId: "a", runId: "r", toolId: "observe", status: "running" } });
    expect(advanceAgentBrowserActivity(second!.activity, { ...context, tools: [browser("open", "success"), browser("observe", "running")] })).toBeUndefined();
    const close = advanceAgentBrowserActivity(second!.activity, { ...context, tools: [browser("open", "success"), browser("observe", "error")] });
    expect(close).toEqual({ focus: false, activity: { sessionId: "s", assistantId: "a", runId: "r", toolId: "observe", status: "error" } });
    expect(advanceAgentBrowserActivity(second!.activity, { ...context, mode: "code", runId: "next", tools: [browser("open", "running")] })?.focus).toBe(true);
  });

  it("does not request focus on a terminal-only result", () => {
    expect(advanceAgentBrowserActivity(undefined, { ...context, tools: [browser("open", "error")] })?.focus).toBe(false);
  });
});
