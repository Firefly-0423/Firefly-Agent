import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FireflyRunOptions } from "./firefly-agent";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ChatResponse } from "../../model/providers/types";

const fixture = vi.hoisted(() => {
  const adapter = { id: "fixture", buildRequest: (request: unknown) => ({
    url: "https://harness.invalid/chat", method: "POST" as const, headers: {}, body: JSON.stringify(request),
  }), parseResponse: (raw: unknown) => raw };
  return { adapter, root: "", stream: vi.fn(), approve: vi.fn(), execute: vi.fn() };
});
vi.mock("electron", () => ({ app: { getPath: () => fixture.root } }));
vi.mock("../../model/providers", () => ({ getAdapterForConfig: () => fixture.adapter, streamChatWithSdk: fixture.stream, resolveTransport: () => "openai" }));
vi.mock("../../platform/permission/permission", () => ({ checkPermission: fixture.approve, getCurrentLevel: () => "per-action" }));
vi.mock("../../base/storage/token-usage-store", () => ({ recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordRequest: vi.fn() }));
vi.mock("../../base/prompts/prompt-loader", () => ({ loadPromptFile: () => "Local fixture. Follow the selected task." }));
import { runAgentLoopWithAdapter } from "./agent-loop-adapter";
import { getAgentRunStore } from "../loop/run-store";
import { AgentRuntimeError } from "../../model/errors/agent-runtime-error";

const shell: ToolDefinition = {
  id: "run_shell", name: "Fixture Shell", description: "Memory-only fake tool; never starts a process",
  enabled: true, risk: "shell", effectKind: "unknown",
  inputSchema: { type: "object", properties: { command: { type: "string" }, timeout_ms: { type: "number" } }, required: ["command"] },
  execute: fixture.execute,
};
function format(command?: string, id = "", timeout_ms?: number): ChatResponse {
  const text = command ? "" : "All steps finished";
  const toolCalls = command ? [{ id, name: "run_shell", arguments: JSON.stringify({ command, timeout_ms }) }] : [];
  return { text, toolCalls, finishReason: command ? "tool_calls" : "stop", raw: {},
    assistantMessage: { role: "assistant", content: text, ...(toolCalls.length ? { toolCalls } : {}) } };
}
function options(mode: "work" | "code", runId: string, resumeFromRunId?: string) {
  return {
    conversationId: "fixture-task", conversationMode: mode, executionMode: "work", runId,
    settings: { provider: "custom", baseUrl: "https://harness.invalid", apiKey: "", model: "fixture", contextWindowTokens: 96000 },
    messages: [{ role: "user", content: resumeFromRunId ? "continue" : "Run both steps" }],
    soulSystemBaseContent: "Fixture task", toolSystemContent: "", tools: [shell], timeoutMs: 45000,
    ...(resumeFromRunId ? { resumeFromRunId } : {}),
  } as FireflyRunOptions;
}
beforeEach(() => {
  vi.resetAllMocks();
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-work-code-continuity-"));
  fixture.approve.mockResolvedValue({ allowed: true });
  fixture.execute.mockResolvedValue('{"success":true,"exitCode":0}');
});
afterEach(() => { fs.rmSync(fixture.root, { recursive: true, force: true }); });

describe("Work/Code Main adapter continuation", () => {
  it.each(["work", "code"] as const)("reopens the %s checkpoint, skips the finished Shell call and freshly approves the next step", async mode => {
    fixture.stream.mockResolvedValueOnce(format("step-A", "original-A")).mockRejectedValueOnce(
      new AgentRuntimeError("E_MODEL_CONNECTION_LOST", "fixture connection closed"),
    );
    const original = await runAgentLoopWithAdapter(options(mode, "before-break"), new AbortController().signal, vi.fn());
    expect(original.terminal).toMatchObject({ status: "runtime_error", reason: "E_MODEL_CONNECTION_LOST" });
    const journal = getAgentRunStore(fixture.root);
    expect(journal.getLatestInterrupted("fixture-task", mode)).toMatchObject({ runId: "before-break", recoveryReason: "model_interrupted" });
    expect(fixture.execute).toHaveBeenCalledOnce();
    fixture.stream.mockResolvedValueOnce(format("step-A", "duplicate-A", 120000))
      .mockResolvedValueOnce(format("step-B", "fresh-B")).mockResolvedValueOnce(format());
    const resumed = await runAgentLoopWithAdapter(options(mode, "after-break", "before-break"), new AbortController().signal, vi.fn());
    expect(resumed.terminal).toMatchObject({ status: "success" });
    expect(fixture.execute.mock.calls.map(([args]) => args.command)).toEqual(["step-A", "step-B"]);
    expect(fixture.approve.mock.calls.map(([request]) => [request.runId, request.args.command])).toEqual([
      ["before-break", "step-A"], ["after-break", "step-B"],
    ]);
    expect(journal.get("after-break")).toMatchObject({ status: "completed", resumedFromRunId: "before-break" });
    expect(journal.getLatestInterrupted("fixture-task", mode)).toBeNull();
  });

  it.each(["work", "code"] as const)("feeds each normal %s Shell result into the next round of the same run", async mode => {
    fixture.stream.mockResolvedValueOnce(format("first", "first"))
      .mockResolvedValueOnce(format("second", "second")).mockResolvedValueOnce(format());
    const actual = await runAgentLoopWithAdapter(options(mode, "normal"), new AbortController().signal, vi.fn());
    expect(actual.terminal).toEqual({ status: "success", externalEffectsMayContinue: false });
    expect(fixture.stream.mock.calls[1][0].request.messages).toContainEqual(expect.objectContaining({ role: "tool", toolCallId: "first" }));
    expect(fixture.stream.mock.calls[2][0].request.messages).toContainEqual(expect.objectContaining({ role: "tool", toolCallId: "second" }));
    expect(fixture.approve.mock.calls.map(([request]) => [request.runId, request.args.command])).toEqual([
      ["normal", "first"], ["normal", "second"],
    ]);
    expect(getAgentRunStore(fixture.root).getLatestInterrupted("fixture-task")).toBeNull();
  });

  it("holds later Shell calls when the last result was unknown even if the model stopped normally", async () => {
    fixture.execute.mockResolvedValueOnce('{"success":false,"errorCode":"E_TOOL_TIMEOUT","category":"timeout","effectState":"unknown","retryable":false}');
    fixture.stream.mockResolvedValueOnce(format("incomplete", "incomplete")).mockResolvedValueOnce(format());
    const first = await runAgentLoopWithAdapter(options("work", "uncertain"), new AbortController().signal, vi.fn());
    expect(first.terminal).toEqual({ status: "success", externalEffectsMayContinue: true });
    expect(getAgentRunStore(fixture.root).getLatestInterrupted("fixture-task")).toMatchObject({ recoveryReason: "unconfirmed_effect" });
    fixture.stream.mockResolvedValueOnce(format("incomplete", "duplicate")).mockResolvedValueOnce(format("next-step", "unexpected"))
      .mockResolvedValueOnce(format());
    await runAgentLoopWithAdapter(options("work", "after-hold", "uncertain"), new AbortController().signal, vi.fn());
    expect(fixture.execute).toHaveBeenCalledOnce();
    expect(fixture.approve).toHaveBeenCalledOnce();
  });

  it("does not auto-revive a stopped Work task or accept a wrong-mode checkpoint", async () => {
    fixture.stream.mockRejectedValueOnce(new AgentRuntimeError("E_MODEL_CONNECTION_LOST", "fixture connection closed"));
    await runAgentLoopWithAdapter(options("work", "disconnected"), new AbortController().signal, vi.fn());
    await expect(runAgentLoopWithAdapter(options("code", "wrong-mode", "disconnected"),
      new AbortController().signal, vi.fn())).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
    const cancel = new AbortController();
    fixture.stream.mockImplementationOnce(async () => { cancel.abort(); throw new Error("aborted"); });
    await runAgentLoopWithAdapter(options("work", "stopped", "disconnected"), cancel.signal, vi.fn());
    const journal = getAgentRunStore(fixture.root);
    expect(journal.get("stopped")?.status).toBe("cancelled");
    expect(journal.getLatestInterrupted("fixture-task")).toBeNull();
    await expect(runAgentLoopWithAdapter(options("work", "stale", "disconnected"),
      new AbortController().signal, vi.fn())).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
    expect(fixture.execute).not.toHaveBeenCalled();
  });
});
