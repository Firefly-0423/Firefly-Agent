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
import { getPlanState, getPlanPath, enterPlanDiscussing, markPlanWritten, moveToReview, approvePlan, initPlanPaths, resetPlanSessionsForTest } from "../tools/plan-mode";
import { AgentRuntimeError } from "../../model/errors/agent-runtime-error";

const shell: ToolDefinition = {
  id: "run_shell", name: "Fixture Shell", description: "Memory-only fake tool; never starts a process",
  enabled: true, risk: "shell", effectKind: "unknown",
  inputSchema: { type: "object", properties: { command: { type: "string" }, timeout_ms: { type: "number" } }, required: ["command"] },
  execute: (args, context) => {
    context?.guardShellTaskEffect?.({ command: String(args.command).trim(), cwd: fs.realpathSync(process.cwd()), shell: "cmd" });
    return fixture.execute(args, context);
  },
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
  resetPlanSessionsForTest();
  initPlanPaths(fixture.root);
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
      ["before-break", "step-A"], ["after-break", "step-A"], ["after-break", "step-B"],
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

function updateTodo(status: "pending" | "completed", id: string): ChatResponse {
  const toolCalls = [{ id, name: "update_todo", arguments: JSON.stringify({ todos: [{ id: "verify-item", content: "Run verification", status }] }) }];
  return { text: "", toolCalls, finishReason: "tool_calls", raw: {}, assistantMessage: { role: "assistant", content: "", toolCalls } };
}
function writePlanInReview() {
  expect(enterPlanDiscussing("fixture-task").ok).toBe(true);
  const plan = getPlanPath("fixture-task");
  fs.mkdirSync(path.dirname(plan), { recursive: true });
  fs.writeFileSync(plan, "# Approved fixture\n- Run verification");
  markPlanWritten("fixture-task");
  expect(moveToReview("fixture-task")).toBe(true);
}
it("keeps an approved Code plan executing across unfinished work, then archives its true completion", async () => {
  writePlanInReview();
  expect(approvePlan("fixture-task")).toBe(true);
  fixture.stream.mockResolvedValueOnce(updateTodo("pending", "notebook-pending")).mockResolvedValueOnce(format());
  const send = vi.fn();
  await runAgentLoopWithAdapter(options("code", "plan-unfinished"), new AbortController().signal, send);
  expect(getPlanState("fixture-task")).toBe("EXECUTING");
  expect(send.mock.calls.flat().some(event => event.name === "firefly.plan.completed")).toBe(false);
  fixture.stream.mockResolvedValueOnce(format("verify", "verify-step"))
    .mockResolvedValueOnce(updateTodo("completed", "notebook-complete")).mockResolvedValueOnce(format());
  await runAgentLoopWithAdapter(options("code", "plan-complete", "plan-unfinished"), new AbortController().signal, send);
  expect(getPlanState("fixture-task")).toBe("NORMAL");
  expect(send.mock.calls.flat().filter(event => event.name === "firefly.plan.completed")).toHaveLength(1);
  expect(fixture.approve.mock.calls.map(([request]) => [request.runId, request.args.command])).toEqual([["plan-complete", "verify"]]);
});

it("rejects an incompatible resume before touching an existing plan in review", async () => {
  writePlanInReview();
  const journal = getAgentRunStore(fixture.root);
  journal.create({ conversationId: "fixture-task", runId: "taken", messages: [],
    request: { mode: "code", provider: "custom", model: "fixture", contextWindowTokens: 96000, promptFingerprint: "", toolSchemaFingerprint: "", workspaceRoot: fixture.root } });
  journal.markTerminal("taken", "interrupted", "timeout");
  await expect(runAgentLoopWithAdapter(options("code", "wrong-binding", "taken"), new AbortController().signal, vi.fn())).rejects.toThrow("AGENT_RUN_RECOVERY_WORKSPACE_MISMATCH");
  expect(getPlanState("fixture-task")).toBe("PLAN_REVIEW");
  expect(journal.get("wrong-binding")).toBeNull();
  expect(journal.getLatestInterrupted("fixture-task")?.runId).toBe("taken");
});

it("admits only one of two attempts to continue the same latest task", async () => {
  fixture.stream.mockRejectedValueOnce(new AgentRuntimeError("E_MODEL_CONNECTION_LOST", "fixture connection closed"));
  await runAgentLoopWithAdapter(options("code", "latest"), new AbortController().signal, vi.fn());
  fixture.stream.mockResolvedValue(format());
  const results = await Promise.allSettled(["window-one", "window-two"].map(runId =>
    runAgentLoopWithAdapter(options("code", runId, "latest"), new AbortController().signal, vi.fn())));
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(result => result.status === "rejected")).toEqual([expect.objectContaining({
    reason: expect.objectContaining({ message: "AGENT_RUN_RECOVERY_NOT_CURRENT" }),
  })]);
  expect(fixture.stream).toHaveBeenCalledTimes(2);
});

it("keeps an owned job's missing status unknown, preserves read-only polling, and never restarts it", async () => {
  const query = vi.fn().mockResolvedValueOnce('{"jobId":"job-test","status":"running","processSettled":false}')
    .mockResolvedValueOnce('{"success":false,"errorCode":"JOB_NOT_FOUND","category":"not_found","effectState":"unknown","retryable":false}');
  const write = vi.fn(async () => "unexpected");
  const job = { ...shell, id: "shell_job", name: "Background fixture", risk: "safe", effectResolver: () => "read", execute: query } satisfies ToolDefinition;
  const writeFile = { ...shell, id: "write_file", name: "File fixture", risk: "fs-write", effectKind: "mutation", execute: write } satisfies ToolDefinition;
  const reply = (name: string, id: string, args: Record<string, unknown>): ChatResponse => {
    const toolCalls = [{ id, name, arguments: JSON.stringify(args) }];
    return { text: "", toolCalls, finishReason: "tool_calls", raw: {}, assistantMessage: { role: "assistant", content: "", toolCalls } };
  };
  fixture.execute.mockResolvedValueOnce('{"success":true,"jobId":"job-test","ranInBackground":true,"status":"running"}');
  fixture.stream.mockResolvedValueOnce(reply("run_shell", "launch", { command: "start-example", run_in_background: true }))
    .mockResolvedValueOnce(reply("shell_job", "initial-status", { job_id: "job-test", action: "status" }))
    .mockRejectedValueOnce(new AgentRuntimeError("E_MODEL_CONNECTION_LOST", "fixture connection closed"));
  const begin = options("work", "background-before");
  await runAgentLoopWithAdapter({ ...begin, tools: [shell, job, writeFile] }, new AbortController().signal, vi.fn());
  fixture.stream.mockResolvedValueOnce(reply("shell_job", "next-status", { job_id: "job-test", action: "status" }))
    .mockResolvedValueOnce(reply("run_shell", "would-relaunch", { command: "start-example", run_in_background: true }))
    .mockResolvedValueOnce(reply("write_file", "unsafe-next", { path: "depends-on-job.txt" }))
    .mockResolvedValueOnce(format());
  const result = await runAgentLoopWithAdapter({ ...options("work", "background-resumed", "background-before"), tools: [shell, job, writeFile] },
    new AbortController().signal, vi.fn());
  expect(query).toHaveBeenCalledTimes(2);
  expect(fixture.execute).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
  expect(result.terminal).toMatchObject({ status: "runtime_error", reason: "E_BACKGROUND_JOB_UNCONFIRMED" });
  const saved = getAgentRunStore(fixture.root).getLatestInterrupted("fixture-task");
  expect(saved).toMatchObject({ recoveryReason: "unconfirmed_effect", state: { pendingShellJobIds: ["job-test"],
    uncertainEffects: [expect.objectContaining({ backgroundJobId: "job-test" })] } });
});

it("rechecks the live Main workspace immediately before consuming the Code checkpoint", async () => {
  writePlanInReview();
  expect(approvePlan("fixture-task")).toBe(true);
  const journal = getAgentRunStore(fixture.root);
  const originalWorkspace = path.join(fixture.root, "original");
  const otherWorkspace = path.join(fixture.root, "other");
  fs.mkdirSync(originalWorkspace);
  fs.mkdirSync(otherWorkspace);
  journal.create({ conversationId: "fixture-task", runId: "to-continue", messages: [],
    request: { mode: "code", provider: "custom", model: "fixture", contextWindowTokens: 96000,
      promptFingerprint: "", toolSchemaFingerprint: "", workspaceRoot: originalWorkspace } });
  journal.markTerminal("to-continue", "interrupted", "timeout");
  let binding = { root: originalWorkspace, boundAt: 1 };
  const capture = binding;
  const isResumeWorkspaceCurrent = vi.fn(() => binding.root === capture.root && binding.boundAt === capture.boundAt);
  const claimResumeWorkspace = vi.fn();
  fixture.stream.mockResolvedValue(format());
  const attempted = runAgentLoopWithAdapter({ ...options("code", "moving-window", "to-continue"),
    resolvedWorkspaceRoot: originalWorkspace, isResumeWorkspaceCurrent, claimResumeWorkspace }, new AbortController().signal, vi.fn());
  // Initial validation reads the original scope. Reading the approved plan awaits disk.
  const firstCheckCount = isResumeWorkspaceCurrent.mock.calls.length;
  binding = { root: otherWorkspace, boundAt: 2 };
  await expect(attempted).rejects.toThrow("AGENT_RUN_RECOVERY_WORKSPACE_MISMATCH");
  expect(firstCheckCount).toBe(1);
  expect(isResumeWorkspaceCurrent).toHaveBeenCalledTimes(2);
  expect(claimResumeWorkspace).not.toHaveBeenCalled();
  expect(fixture.stream).not.toHaveBeenCalled();
  expect(fixture.execute).not.toHaveBeenCalled();
  expect(journal.get("moving-window")).toBeNull();
  expect(journal.getLatestInterrupted("fixture-task")?.runId).toBe("to-continue");
  expect(getPlanState("fixture-task")).toBe("EXECUTING");
});
