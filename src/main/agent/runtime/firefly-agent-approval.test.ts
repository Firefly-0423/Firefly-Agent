import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastValueFrom, toArray } from "rxjs";
import { EventType } from "@ag-ui/core";
import type { ApprovalRequest } from "../../../shared/permission-approval";
import { IPC } from "../../../shared/ipc-channels";

const host = vi.hoisted(() => ({ root: "", send: vi.fn(), handle: vi.fn(), llm: vi.fn() }));
vi.mock("electron", () => ({ app: { getPath: () => host.root, on: vi.fn(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: host.send } }] },
  ipcMain: { handle: host.handle } }));
vi.mock("../loop/agent-loop-llm", () => ({ callLLM: host.llm, summarizeHistory: vi.fn() }));
vi.mock("../../model/providers", async original => ({ ...await original<typeof import("../../model/providers")>(),
  getAdapterForConfig: () => ({ id: "g2-model" }) }));
vi.mock("../../base/storage/token-usage-store", () => ({ recordMessage: vi.fn(), recordPluginCall: vi.fn(),
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordRequest: vi.fn() }));

import { FireflyAgent, type FireflyRunOptions } from "./firefly-agent";
import { toolRegistry, type ToolDefinition } from "../../tooling/registry/tool-registry";
import { cancelPendingApprovalsForRun, registerPermissionIpc, setCurrentLevel } from "../../platform/permission/permission";
import { prepareAgentLoopRun } from "./adapter/run-preparation";
import { prepareToolRuntime } from "./adapter/tool-runtime";
import { runChildSession } from "./child-session-runtime";
import { AgentSessionRegistry } from "../tasks/agent-session-registry";
import { TaskSessionStore } from "../tasks/task-session-store";
import { answerApproval, getPendingApproval } from "../../platform/permission/permission";
import { createApprovalReview } from "../../platform/toast/approval-review";
import { getConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { getAgentRunStore } from "../loop/run-store";
import { createTranscriptSink } from "../loop/transcript-sink";
import { createDesktopControlOwner } from "./desktop-control-owner";
import { createDesktopControlTool } from "./desktop-control-tool";

const execute = vi.fn(async () => "g2 saved");
const tool: ToolDefinition = { id: "g2_save", name: "G2 save", description: "Synthetic approval probe", enabled: true,
  risk: "fs-write", effectKind: "read", inputSchema: { type: "object", properties: {} }, execute };
const call = { id: "g2-call", name: tool.id, arguments: "{}" };
const cards = () => host.send.mock.calls.filter(([channel]) => channel === IPC.PERMISSION_APPROVAL_REQUEST)
  .map(([, card]) => card as ApprovalRequest);
function options(mode: "chat" | "work" | "code", runId: string): FireflyRunOptions {
  return { runId, conversationId: `g2-${mode}`, conversationMode: mode, executionMode: mode === "chat" ? "chat" : "work",
    tools: [tool], settings: { provider: "custom", baseUrl: "https://fixture.invalid/v1", model: "fixture", apiKey: "", contextWindowTokens: 96_000 },
    messages: [{ role: "user", content: "Save synthetic note" }], toolSystemContent: "", soulSystemBaseContent: "Synthetic",
    timeoutMs: 0, maxToolRounds: 3 };
}
function expectedCard(runId: string, origin = {}) {
  return { id: expect.stringMatching(/^approve-/), toolId: tool.id, toolName: tool.name,
    toolDescription: tool.description, args: {}, risk: "fs-write", runId, toolCallId: call.id, ...origin };
}
beforeEach(() => {
  host.root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-g2-"));
  host.send.mockReset(); host.handle.mockReset(); host.llm.mockReset(); execute.mockClear();
  registerPermissionIpc();
  setCurrentLevel("per-action");
  toolRegistry.register(tool);
  host.llm.mockResolvedValueOnce({ text: "", toolCalls: [call], finishReason: "tool_calls", raw: {},
    assistantMessage: { role: "assistant", content: "", toolCalls: [call] } })
    .mockResolvedValue({ text: "Saved", toolCalls: [], finishReason: "stop", raw: {},
      assistantMessage: { role: "assistant", content: "Saved" } });
});
afterEach(() => {
  for (const card of cards()) if (card.runId) cancelPendingApprovalsForRun(card.runId);
  toolRegistry.unregister(tool.id);
  fs.rmSync(host.root, { recursive: true, force: true });
});

it.each([["chat", true], ["work", true], ["code", true], ["chat", false]] as const)(
  "%s with trusted desktop=%s sends a snapshot only when trusted", async (mode, trusted) => {
  const runId = "desktop-vision-" + mode + "-" + trusted;
  const config = options(mode, runId);
  const grant = { mode: "foreground" as const, grantedAt: 1, expiresAt: 2 };
  const control = new AbortController();
  const close = vi.fn().mockResolvedValue(undefined);
  const observe = vi.fn().mockResolvedValue({ snapshotId: "fixture-snapshot", nodes: [],
    image: { png: Buffer.from("VISION_FIXTURE"), width: 80, height: 40 } });
  const pick = vi.fn().mockResolvedValue({ hwnd: 33, pid: 321, processStart: "99", title: "Demo", app: "draft.exe", windowClass: "Fixture" });
  const owner = createDesktopControlOwner({ getGrant: () => grant, grantSignal: () => control.signal,
    isGrantCurrent: value => value === grant, pick, executor: () => ({ observe, act: vi.fn(), close }),
    getForegroundDisplay: () => ({ left: 0, top: 0, width: 80, height: 40 }),
    screenExecutor: () => ({ observe, act: vi.fn(), close }),
    beginForeground: () => ({ acting: vi.fn(), release: vi.fn() }) });
  const desktop = createDesktopControlTool(owner, () => true);
  toolRegistry.register(desktop);
  const calls = [{ id: "observe-call", name: desktop.id, arguments: '{"kind":"observe"}' }];
  host.llm.mockReset().mockResolvedValueOnce({
    text: "", toolCalls: calls, finishReason: "tool_calls", raw: {},
    assistantMessage: { role: "assistant", content: "", toolCalls: calls },
  }).mockResolvedValue({
    text: "Observed", toolCalls: [], finishReason: "stop", raw: {},
    assistantMessage: { role: "assistant", content: "Observed" },
  });
  try {
    await lastValueFrom(new FireflyAgent({ threadId: config.conversationId! }).runWithEvents({
      ...config, tools: [desktop], ...(trusted ? { isDesktopControlCurrent: () => true } : {}),
    }).pipe(toArray()));
    expect(pick).not.toHaveBeenCalled();
    if (!trusted) {
      expect(observe).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(host.llm.mock.calls.every(call => !call[2].some((m: { visibility?: string }) => m.visibility === "internal"))).toBe(true);
      return;
    }
    expect(observe).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(host.llm).toHaveBeenCalledTimes(2);
    expect(host.llm.mock.calls[0][2].some((m: { visibility?: string }) => m.visibility === "internal")).toBe(false);
    expect(host.llm.mock.calls[1][2].at(-1)).toMatchObject({ role: "user", visibility: "internal", content: [
      expect.objectContaining({ type: "text", text: expect.stringContaining("Save synthetic note") }), expect.objectContaining({ type: "image_url" }),
    ] });
    expect(cards()).toHaveLength(0);
  } finally {
    control.abort();
    toolRegistry.unregister(desktop.id);
    await owner.stop();
  }
});

describe("approval requests carry the run id (ChatPage G2)", () => {
  it("claims the pending desktop write once, stops before dispatch and pairs later calls", async () => {
    const write = { ...tool, id: "write_file", effectKind: "mutation" as const };
    const calls = [{ ...call, name: write.id, arguments: JSON.stringify({path:"SECRET", content:"SECRET"}) },
      { ...call, id: "later" }];
    host.llm.mockReset().mockResolvedValueOnce({ text: "", toolCalls: calls, finishReason: "tool_calls", raw: {},
      assistantMessage: { role: "assistant", content: "", toolCalls: calls } });
    toolRegistry.register(write);
    const config = options("work", "desktop");
    const transcript = getConversationTranscriptStore(host.root);
    config.transcriptSink = createTranscriptSink({ store: transcript, conversationId: "g2-work", runId: "desktop" });
    const controller = new AbortController();
    const pending = lastValueFrom(new FireflyAgent({threadId:"g2-work"}).runWithEvents({
      ...config, signal: controller.signal, tools: [write, tool],
      isDesktopApprovalCurrent: (senderId?: number) => senderId === undefined || senderId === 17,
    }).pipe(toArray())).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(cards()[0]?.canRejectAndStop).toBe(true));
      const resolve = host.handle.mock.calls.find(([channel]) => channel === IPC.PERMISSION_APPROVAL_RESOLVE)![1];
      const frame = {};
      const evt = { sender: { id: 17, mainFrame: frame }, senderFrame: frame };
      const answer = { id: cards()[0].id, intent: "reject-and-stop", sessionId:"g2-work", runId:"desktop", toolCallId:call.id };
      expect(resolve(evt, {...answer, sessionId:"other"})).toEqual({ok:false});
      expect(resolve({...evt,senderFrame:{}},answer)).toEqual({ok:false});
      expect(resolve(evt, answer)).toEqual({ok:true, summary:"write-file"});
      expect(resolve(evt, answer)).toEqual({ok:false});
      expect(answerApproval(answer.id, true)).toBe(false);
      await pending;
      expect(execute).not.toHaveBeenCalled();
      expect(host.llm).toHaveBeenCalledTimes(1);
      expect(cards()).toHaveLength(1);
      const journal = getAgentRunStore(host.root).get("desktop");
      expect(journal?.status).toBe("cancelled");
      expect(journal?.toolCalls.map(item => item.status)).toEqual(["not_executed", "not_executed"]);
      const {entries} = await transcript.read("g2-work");
      expect(entries.filter(entry => entry.kind === "tool_result").map(entry => entry.payload.toolCallId))
        .toEqual([call.id, "later"]);
    } finally {
      controller.abort();
      toolRegistry.unregister(write.id);
      await pending;
    }
  });

  it.each(["work", "code", "chat"] as const)("%s tool run sends exactly its run id to approval before executing", async mode => {
    const runId = `g2-run-${mode}`;
    const controller = new AbortController();
    const pending = lastValueFrom(new FireflyAgent({ threadId: `g2-${mode}` }).runWithEvents({ ...options(mode, runId), signal: controller.signal }).pipe(toArray()));
    void pending.catch(() => {});
    try {
      // 先看到挂起的审批卡，再经真实的权限宿主放行。
      await vi.waitFor(() => expect(cards()).toEqual([expectedCard(runId)]));
      expect(execute).not.toHaveBeenCalled();
      const resolve = host.handle.mock.calls.find(([channel]) => channel === IPC.PERMISSION_APPROVAL_RESOLVE)![1];
      expect(resolve({}, { id: cards()[0].id, allowed: true })).toEqual({ ok: true });
      const events = await pending;
      expect(execute).toHaveBeenCalledTimes(1);
      expect(events.filter(event => event.type === EventType.RUN_STARTED).map(event => event.runId)).toEqual([runId]);
      expect(events.filter(event => event.type === EventType.RUN_FINISHED).map(event => event.runId)).toEqual([runId]);
      expect(cards()).toEqual([expectedCard(runId)]);
    } finally {
      controller.abort();
      await pending.catch(() => {});
    }
  });

  it("child approval uses the parent run id and child origin and is cancelled with the parent run", async () => {
    const parentRunId = "g2-parent";
    const config = options("code", parentRunId);
    const controller = new AbortController();
    const signal = controller.signal;
    const prepared = await prepareAgentLoopRun(config, signal);
    const runtime = prepareToolRuntime({ options: config, signal, prepared, sendBaseEvent: vi.fn() });
    const store = new TaskSessionStore(host.root);
    const session = new AgentSessionRegistry(store).acquire({ agentId: "g2-agent", modelProfile: "coding",
      savedModelProfileId: "g2-model", parentConversationId: config.conversationId!, parentRunId,
      mode: "code", resolvedWorkspaceRoot: host.root, description: "G2 child", prompt: "Save synthetic note" });
    const pending = runChildSession({ session, store, prompt: "Save synthetic note", description: "G2 child",
      systemPrompt: "Synthetic", tools: [tool], lease: null, config: { totalTimeoutMs: 0, maxRounds: 3 },
      parent: { parentConversationId: config.conversationId!, parentRunId, mode: "code", systemPrompt: "Synthetic",
        vendorConfig: prepared.vendorConfig, tools: [tool], signal: runtime.signal,
        fileAccessLevel: "per-action", checkPermission: runtime.checkPermission } });
    try {
      await vi.waitFor(() => expect(cards()).toEqual([expectedCard(parentRunId, {
        agentId: session.agent.id, childRunId: session.childRunId,
      })]));
      expect(execute).not.toHaveBeenCalled();
      cancelPendingApprovalsForRun(parentRunId);
      expect(host.send.mock.calls.filter(([channel]) => channel === IPC.PERMISSION_APPROVAL_SETTLED).map(([, payload]) => payload))
        .toEqual([{ id: cards()[0].id, runId: parentRunId, reason: "cancelled" }]);
      controller.abort();
      const result = await pending;
      expect(result.status).toBe("cancelled");
      expect(execute).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      for (const card of cards()) if (card.runId) cancelPendingApprovalsForRun(card.runId);
      await pending;
    }
  });
});

describe("usage attribution for plugin runs", () => {
  it("counts a run with usagePluginId as that plugin's call, not a user message, while keeping the session id", async () => {
    const usage = await import("../../base/storage/token-usage-store");
    vi.mocked(usage.recordMessage).mockClear();
    vi.mocked(usage.recordPluginCall).mockClear();
    await lastValueFrom(new FireflyAgent({ threadId: "usage-plugin" })
      .runWithEvents({ ...options("work", "usage-run"), tools: [], usagePluginId: "dev.example.helper" }).pipe(toArray())).catch(() => []);
    expect(vi.mocked(usage.recordPluginCall).mock.calls).toEqual([["dev.example.helper"]]);
    expect(usage.recordMessage).not.toHaveBeenCalled();
  });
});

describe("runs that refuse approvals (plugin model.run)", () => {
  it("refuses an action that needs approval without sending a card and still finishes the run", async () => {
    const runId = "g2-refuse";
    const events = await lastValueFrom(new FireflyAgent({ threadId: "g2-refuse" })
      .runWithEvents({ ...options("work", runId), approvals: "refuse" }).pipe(toArray()));
    expect(cards()).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(events.filter(event => event.type === EventType.RUN_FINISHED).map(event => event.runId)).toEqual([runId]);
  });
});

describe("approval answered from the toast review", () => {
  it("lets the original run finish and records its tool result and answer once", async () => {
    const runId = "review-run";
    const config: FireflyRunOptions = { ...options("work", runId), conversationId: "review-session" };
    const store = getConversationTranscriptStore(host.root);
    config.transcriptSink = createTranscriptSink({ store, conversationId: "review-session", runId });
    // The renderer that started the run is gone; only Main's run registry still knows its session.
    const review = createApprovalReview({ getPendingApproval, answerApproval,
      findActiveSessionForRun: id => id === runId ? "review-session" : undefined });
    const pending = lastValueFrom(new FireflyAgent({ threadId: "review-session" }).runWithEvents(config).pipe(toArray()));
    await vi.waitFor(() => expect(cards()).toEqual([expectedCard(runId)]));
    const id = cards()[0].id;
    expect(review.inspect(id)).toMatchObject({ state: "pending", session: { id: "review-session" } });
    expect(review.answer(id, true)).toEqual({ ok: true });
    expect(review.answer(id, true)).toEqual({ ok: false });
    const events = await pending;
    expect(events.filter(event => event.type === EventType.RUN_FINISHED).map(event => event.runId)).toEqual([runId]);
    expect(execute).toHaveBeenCalledTimes(1);
    const { entries } = await store.read("review-session");
    // One assistant turn that called the tool, one tool result, one final answer: nothing replayed or duplicated.
    expect(entries.map(entry => entry.kind)).toEqual(["assistant", "tool_result", "assistant"]);
    expect(entries.filter(entry => entry.kind === "tool_result").map(entry => entry.payload.toolCallId)).toEqual([call.id]);
    expect(entries.at(-1)).toMatchObject({ kind: "assistant", payload: { role: "assistant", content: "Saved" } });
    expect(entries.every(entry => entry.runId === runId)).toEqual(true);
  });
});
