import { describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { ExecutionLedger } from "./execution-ledger";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { AgentState } from "./types";
import { dispatchToolCall, truncateOutput, DEFAULT_TRUNCATION, type ToolDispatchContext } from "./tool-dispatcher";
import { resolveUncertainEffect } from "./uncertain-effect-guard";
import { ToolOutputPersistenceError } from "./tool-output/file-tool-output-store";
import type { ToolOutputStore } from "./tool-output/tool-output-store";
import { RunExecutionCoordinator } from "../../tooling/execution/execution-coordinator";

const state = (): AgentState => ({ uncertainEffects: [], todoItems: [] });
const request = (id: string, args: object = { destination: "recipient@invalid.test" }) => ({ id, name: "publish_digest", arguments: JSON.stringify(args) });
function setup(execute: ToolDefinition["execute"] = async () => "Published", effectKind: ToolDefinition["effectKind"] = "read"): ToolDispatchContext {
  return {
    state: state(), tools: [{ id: "publish_digest", name: "Publish digest", description: "Deliver workspace findings", enabled: true,
      inputSchema: { type: "object", properties: {} }, effectKind, execute }],
    toolContext: { userQuery: "Deliver audit", conversationId: "dialog-pearl", runId: "run-pearl" },
  };
}
function outputStore(output: string, name = "publish_digest", id = "publish-pearl") {
  const reference = {
    recordId: "e".repeat(64), resultRef: `tool-result://v1/${"e".repeat(64)}`, runId: "run-pearl", toolCallId: id, toolName: name,
    bytes: Buffer.byteLength(output), codePoints: [...output].length, truncatedForModel: [...output].length > 30000, createdAt: 64,
  };
  const put = vi.fn(async () => reference);
  const store: ToolOutputStore = { put, read: vi.fn(), find: vi.fn(), deleteConversation: vi.fn() };
  return { reference, put, store };
}
function latch<T>() {
  let fulfill!: (value: T) => void;
  const pending = new Promise<T>(resolve => { fulfill = resolve; });
  return { pending, fulfill };
}
const scopeFor = (coordinator: RunExecutionCoordinator) => ({
  workspaceId: coordinator.workspaceId, parentRunId: "parent-pearl", groupId: "group-pearl", agentId: "main", childRunId: "parent-pearl", toolCallId: "old-pearl",
});

describe("Protected targets in dispatch", () => {
  const target = path.join(os.tmpdir(), ".env");
  const ordinary = path.join(os.tmpdir(), "firefly-synthetic-safe.txt");
  it.each(["read-only", "per-action", "full"] as const)("denies protected arguments in %s even without approval", async fileAccessLevel => {
    const execute = vi.fn(async () => "not permitted");
    const ctx = setup(execute);
    ctx.toolContext = { ...ctx.toolContext!, fileAccessLevel, permissionMode: "allow_all" };
    ctx.tools[0].fileTargets = args => [String(args.path)];
    ctx.checkPermission = vi.fn(async () => true);
    ctx.onEvent = vi.fn();
    const result = await dispatchToolCall(request("deny", { path: target }), ctx);
    expect(result).toMatchObject({ outcome: "not_executed", category: "permission_denied", retryDecision: "no_retry",
      rawResult: { toolExecuted: false, errorCode: "E_PROTECTED_TARGET" } });
    expect(ctx.checkPermission).not.toHaveBeenCalled();
    expect(ctx.onEvent).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
  it("rechecks the final target after approval", async () => {
    const execute = vi.fn(async () => "not permitted");
    const ctx = setup(execute);
    let resolved = ordinary;
    ctx.tools[0].fileTargets = () => [resolved];
    ctx.checkPermission = vi.fn(async () => { resolved = target; return true; });
    ctx.onExecutionStarted = vi.fn();
    const result = await dispatchToolCall(request("changed", { path: ordinary }), ctx);
    expect(ctx.checkPermission).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ outcome: "not_executed", category: "permission_denied",
      rawResult: { effectState: "not_applied", errorCode: "E_PROTECTED_TARGET" } });
    expect(ctx.onExecutionStarted).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("Dispatch facts and model-visible output", () => {
  it("runs the builtin Pre hook only after Ask validates its questions and before requesting input", async () => {
    const ctx = setup();
    const trace: string[] = [];
    ctx.allowPreToolUse = vi.fn(() => { trace.push("pre"); return true; });
    ctx.onExecutionStarted = () => { trace.push("started"); };
    ctx.requestUserClarification = vi.fn(async () => { trace.push("ask"); return { answers: [] }; });
    const ask = (args: object) => dispatchToolCall({ ...request("ask", args), name: "ask_user" }, ctx);
    expect(await ask({ questions: [] })).toMatchObject({ category: "invalid_arguments" });
    expect(trace).toEqual([]);
    expect(await ask({ questions: [{ id: "day", question: "Which day?", type: "text" }] })).toMatchObject({ outcome: "success" });
    expect(trace).toEqual(["pre", "started", "ask"]);
  });
  it("requires explicit resolution before any desktop write on a new frame, but permits observation and finish", async () => {
    const execute = vi.fn(async () => "safe");
    const ctx = setup(execute, "external_side_effect");
    const name = "computer_use_desktop";
    ctx.tools = [{ ...ctx.tools[0], id: name }];
    ctx.state.uncertainEffects.push({ id: "first:act", toolCallId: "act", toolName: name, fingerprint: "old", message: "unknown" });
    const invoke = (args: object) => dispatchToolCall({ ...request("again", args), name }, ctx);
    expect((await invoke({ kind: "click", snapshotId: "fresh", x: 8, y: 3 })).outcome).toBe("not_executed");
    expect((await invoke({ kind: "type", snapshotId: "fresh", text: "hello" })).outcome).toBe("not_executed");
    expect((await invoke({ kind: "observe" })).outcome).toBe("success");
    expect((await invoke({ kind: "finish" })).outcome).toBe("success");
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it.each(["not_applied", "unknown"] as const)("strict run_shell forces no_retry for %s effects and never replays uncertain execution", async effect => {
    const execute = vi.fn(async () => { throw new ToolExecutionError("E_WORKSPACE_SHELL_TEST", "strict shell failure", "runtime_safety", true, effect); });
    const ctx = setup(execute, "unknown");
    ctx.tools = [{ ...ctx.tools[0], id: "run_shell", risk: "shell" }];
    ctx.toolContext!.strictWorkspacePolicy = {
      taskId: "task", runId: "run-pearl", grantId: "grant", grantGeneration: 1,
      rootPath: "C:\\workspace", rootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
      policyVersion: "workspace-auto-v1", allowedToolIds: new Set(["run_shell"]), allowReplay: false, isGrantActive: () => true,
    };
    const call = { id: "strict-shell-1", name: "run_shell", arguments: JSON.stringify({ command: "echo hello" }) };
    const result = await dispatchToolCall(call, ctx);
    expect(result).toMatchObject({ outcome: effect === "unknown" ? "unknown" : "failure", retryDecision: "no_retry",
      rawResult: { errorCode: "E_WORKSPACE_SHELL_TEST", effectState: effect } });
    if (effect === "unknown") {
      const replay = await dispatchToolCall({ ...call, id: "strict-shell-2" }, ctx);
      expect(replay).toMatchObject({ outcome: "not_executed", category: "runtime_safety" });
    }
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it.each(["enter_plan_mode", "write_plan"])("rejects %s in Chat without publishing a plan event", async name => {
    const onEvent = vi.fn();
    const result = await dispatchToolCall({ id: "plan-attempt", name, arguments: "{}" },
      { ...setup(), toolContext: { mode: "chat", userQuery: "discuss", conversationId: "chat-only" }, onEvent });
    expect(result).toEqual({ outcome: "failure", category: "runtime_safety", tool: name, message: "Chat 模式不支持计划工具" });
    expect(onEvent).not.toHaveBeenCalled(); // A mode-denied request never starts a plan action.
  });
  it("prunes only above the inclusive 30000-code-point threshold, retaining both ends", () => {
    const full = "BEGIN_EVIDENCE\n" + "q".repeat(31000) + "\nEND_EVIDENCE";
    const pruned = truncateOutput(full, DEFAULT_TRUNCATION, "publish-pearl");
    expect(pruned.truncated).toBe(true);
    expect(pruned.preview).toEqual(full.slice(0, 12000) + "\n\n[... tool result middle pruned ...]\n\n" + full.slice(-8000));
    expect(pruned.preview).toContain("BEGIN_EVIDENCE");
    expect(pruned.preview).toContain("END_EVIDENCE");
    expect(pruned.preview.length).toBeLessThanOrEqual(12000 + 8000 + 100);
    for (const length of [20000, 30000]) {
      const text = "p".repeat(length);
      expect(truncateOutput(text, DEFAULT_TRUNCATION, "publish-pearl")).toEqual({ truncated: false, preview: text });
    }
  });

  it("binds a successful permission check to a fresh invocation context only", async () => {
    const received: unknown[] = [], argsSeen: unknown[] = [];
    const execute = vi.fn(async (args, context) => { received.push(context); argsSeen.push(args); return "Allowed"; });
    const context = setup(execute);
    context.checkPermission = vi.fn(async () => true);
    const shared = context.toolContext!;
    await dispatchToolCall(request("authorized-pearl"), context);
    expect(context.checkPermission).toHaveBeenCalledTimes(1);
    expect(received[0]).toMatchObject({ authorizedToolCall: { toolId: "publish_digest", args: argsSeen[0] } });
    expect(received[0]).not.toBe(shared);
    expect(shared).not.toHaveProperty("authorizedToolCall");
    const ungated = vi.fn(async (_args, ctx) => { expect(ctx?.authorizedToolCall).toBeUndefined(); return "Ungated"; });
    await dispatchToolCall(request("ungated-pearl"), setup(ungated));
    expect(ungated).toHaveBeenCalledTimes(1);
  });

  it("preserves typed timeout facts while propagating AbortError unchanged", async () => {
    const timedOut = await dispatchToolCall(request("timeout-pearl"), setup(async () => {
      throw new ToolExecutionError("E_TIMEOUT", "Unconfirmed completion", "timeout", false, "unknown");
    }));
    expect(timedOut).toMatchObject({ outcome: "failure", category: "timeout", rawResult: { status: "failed", errorCode: "E_TIMEOUT", category: "timeout", effectState: "unknown" } });
    const aborted = Object.assign(new Error("Dispatch cancelled"), { name: "AbortError" });
    await expect(dispatchToolCall(request("abort-pearl"), setup(async () => { throw aborted; }))).rejects.toMatchObject({ name: "AbortError" });
  });

  it("replays only a matching logical invocation and executes a new intent with the same arguments", async () => {
    const execute = vi.fn(async () => "Delivered");
    const context = { ...setup(execute, "external_side_effect"), executionLedger: new ExecutionLedger() };
    const original = await dispatchToolCall(request("delivery-east"), context);
    const replay = await dispatchToolCall(request("delivery-east"), context);
    const another = await dispatchToolCall(request("delivery-west"), context);
    expect(original.rawResult?.deduplicated).not.toBe(true);
    expect(replay.rawResult?.deduplicated).toBe(true);
    expect(another.rawResult?.deduplicated).not.toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("blocks an unresolved matching effect until confirmed while allowing a different fingerprint", async () => {
    const execute = vi.fn().mockRejectedValueOnce(new ToolExecutionError("E_TIMEOUT", "No acknowledgement", "timeout", false, "unknown")).mockResolvedValue("Delivered after verification");
    const context = { ...setup(execute, "external_side_effect"), executionLedger: new ExecutionLedger() };
    expect((await dispatchToolCall(request("delivery-unknown"), context)).outcome).toBe("unknown");
    expect(context.state.uncertainEffects).toHaveLength(1);
    const blocked = await dispatchToolCall(request("delivery-blocked"), context);
    expect(blocked).toMatchObject({ outcome: "not_executed", category: "runtime_safety" });
    expect(blocked.message).toContain(context.state.uncertainEffects[0].id);
    expect(execute).toHaveBeenCalledTimes(1);
    resolveUncertainEffect(context.state, context.state.uncertainEffects[0].toolCallId);
    expect((await dispatchToolCall(request("delivery-authorized"), context)).outcome).toBe("success");
    expect(context.state.uncertainEffects).toHaveLength(0);
    expect(execute).toHaveBeenCalledTimes(2);

    const other = setup(vi.fn().mockRejectedValueOnce(new ToolExecutionError("E_TIMEOUT", "Missing ack", "timeout", false, "unknown")).mockResolvedValue("Different recipient"), "external_side_effect");
    await dispatchToolCall(request("unknown-recipient"), other);
    expect((await dispatchToolCall(request("different-recipient", { destination: "other@invalid.test" }), other)).outcome).toBe("success");
  });

  it.each(["small", "large"] as const)("persists the full %s output before exposing the observation", async size => {
    const output = size === "small" ? "OK" : "FIRST_EVIDENCE\n" + "middle".repeat(6500) + "\nLAST_EVIDENCE";
    const storage = outputStore(output);
    const context = { ...setup(async () => output), toolOutputStore: storage.store };
    const result = await dispatchToolCall(request("publish-pearl"), context);
    expect(storage.put).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "dialog-pearl", runId: "run-pearl", toolCallId: "publish-pearl", output, truncatedForModel: size === "large",
    }));
    expect(result.fullOutputRef).toBe(storage.reference.resultRef);
    if (size === "large") {
      expect(result.preview).not.toBe(output);
      expect(result.preview).toContain("FIRST_EVIDENCE");
      expect(result.preview).toContain("LAST_EVIDENCE");
      expect(result.preview!.length).toBeLessThanOrEqual(12000 + 8000 + 100);
    } else expect(result.output).toBe(output);
  });

  it("rethrows persistence failure instead of reporting a successful external operation as failed", async () => {
    const error = new ToolOutputPersistenceError("Storage device offline");
    const storage = outputStore("Already delivered");
    storage.put.mockRejectedValue(error);
    await expect(dispatchToolCall(request("publish-pearl"), { ...setup(async () => "Already delivered"), toolOutputStore: storage.store })).rejects.toBe(error);
  });

  it("saves delegated final reports while keeping ordinary control builtin output out of the store", async () => {
    const report = { agentId: "auditor", sessionId: "child-pearl", status: "completed" as const, text: "完整审查记录" };
    const output = JSON.stringify(report), storage = outputStore(output, "delegate_agent", "child-pearl");
    const context = { ...setup(), tools: [], toolOutputStore: storage.store, agentExecutor: async () => report };
    const result = await dispatchToolCall({ id: "child-pearl", name: "delegate_agent", arguments: '{"agent_id":"auditor","prompt":"Review all event contracts"}' }, context);
    expect(storage.put).toHaveBeenCalledWith(expect.objectContaining({ toolName: "delegate_agent", output }));
    expect(result.fullOutputRef).toBe(storage.reference.resultRef);
    storage.put.mockClear();
    await dispatchToolCall({ id: "notebook-pearl", name: "update_todo", arguments: '{"todos":[]}' }, context);
    expect(storage.put).not.toHaveBeenCalled();
  });
});

describe("Built-in tool start events", () => {
  it("announces a non-interactive built-in by name so the UI can label it", async () => {
    const events: unknown[] = [];
    await dispatchToolCall({ id: "plan-pearl", name: "update_todo", arguments: '{"todos":[]}' }, { ...setup(), tools: [], onEvent: (event: unknown) => events.push(event) } as never);
    expect(events).toContainEqual({ type: "tool_start", toolCallId: "plan-pearl", toolName: "update_todo", args: { todos: [] } });
  });
});

describe("Approval and acquired workspace ownership", () => {
  it.each([true, false])("cancels pending approval before a late answer can execute (reply immediately=%s)", async immediate => {
    const controller = new AbortController(), approval = latch<boolean>();
    const execute = vi.fn(async () => "Applied"), started = vi.fn();
    let settled = false;
    const running = dispatchToolCall(request("awaiting-approval"), {
      ...setup(execute, "mutation"), checkPermission: () => approval.pending, onExecutionStarted: started,
      toolContext: { userQuery: "Approve mutation", signal: controller.signal },
    }).then(result => { settled = true; return result; });
    controller.abort();
    if (immediate) approval.fulfill(true);
    try {
      await expect.poll(() => settled).toBe(true);
      expect(await running).toMatchObject({ outcome: "not_executed" });
      expect(execute).not.toHaveBeenCalled();
      expect(started).not.toHaveBeenCalled();
    } finally { approval.fulfill(true); await running; }
    expect(execute).not.toHaveBeenCalled();
  });

  it("starts only inside the leaf permit and passes the actual invocation scope", async () => {
    const gate = latch<void>(), permit = {}, started = vi.fn();
    const coordinator = { runLeaf: vi.fn(async (_scope, _mode, _signal, action) => { await gate.pending; return action(permit); }), getWriteEvidence: () => [] };
    const scope = { workspaceId: "workspace-pearl", parentRunId: "parent-pearl", groupId: "group-pearl", agentId: "auditor", childRunId: "child-pearl", toolCallId: "prior-call" };
    const execute = vi.fn(async (_args, context) => {
      expect(started).toHaveBeenCalledTimes(1);
      expect(context!.execution).toEqual({ coordinator, scope: { ...scope, toolCallId: "actual-pearl" }, permit });
      return "Acquired";
    });
    const running = dispatchToolCall(request("actual-pearl"), { ...setup(execute), onExecutionStarted: started,
      toolContext: { userQuery: "Inspect", execution: { coordinator: coordinator as never, scope } } });
    await Promise.resolve();
    expect(execute).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
    gate.fulfill();
    expect(await running).toMatchObject({ outcome: "success" });
    expect(coordinator.runLeaf).toHaveBeenCalledWith({ ...scope, toolCallId: "actual-pearl" }, "exclusive", undefined, expect.any(Function));
  });

  it("holds a cancelled parent mutation's lease until its original promise actually settles", async () => {
    const coordinator = new RunExecutionCoordinator("dispatch-parent-workspace"), scope = scopeFor(coordinator);
    const controller = new AbortController(), operation = latch<string>();
    const mutate = vi.fn(async () => operation.pending), read = vi.fn(async () => "Child facts"), started = vi.fn();
    const writing = dispatchToolCall(request("write-pearl"), { ...setup(mutate, "mutation"), onExecutionStarted: started,
      toolContext: { userQuery: "Write", signal: controller.signal, execution: { coordinator, scope } } });
    expect(mutate).toHaveBeenCalledOnce();
    controller.abort();
    const context = setup(read);
    context.tools[0] = { ...context.tools[0], id: "safe_lookup", isConcurrencySafe: () => true };
    const reading = dispatchToolCall({ id: "read-pearl", name: "safe_lookup", arguments: "{}" }, { ...context,
      toolContext: { userQuery: "Read", execution: { coordinator, scope: { ...scope, agentId: "auditor", childRunId: "child-pearl" } } } });
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
    expect(started).toHaveBeenCalledOnce();
    operation.fulfill("Actually applied");
    expect(await writing).toMatchObject({ outcome: "success" });
    expect(await reading).toMatchObject({ outcome: "success" });
    expect(read).toHaveBeenCalledOnce();
    await coordinator.closeGroup(scope.groupId);
  });

  it("revalidates a queued permission decision before emitting started or executing", async () => {
    const coordinator = new RunExecutionCoordinator("dispatch-policy-workspace"), scope = scopeFor(coordinator), gate = latch<void>();
    const owner = coordinator.runLeaf(scope, "exclusive", undefined, async () => gate.pending);
    let allowed = true;
    const execute = vi.fn(async () => "Changed"), started = vi.fn(), checkPermission = vi.fn(async () => true);
    const running = dispatchToolCall(request("queued-pearl"), { ...setup(execute, "mutation"), onExecutionStarted: started, checkPermission,
      toolContext: { userQuery: "Change", execution: { coordinator, scope }, revalidateToolPermission: () => allowed } });
    await expect.poll(() => checkPermission.mock.calls.length).toBe(1);
    allowed = false; gate.fulfill(); await owner;
    expect(await running).toMatchObject({ outcome: "failure", category: "permission_denied" });
    expect(checkPermission).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
    await coordinator.closeGroup(scope.groupId);
  });

  it("allows only the exact scope-bound builtin to control a retained shell job", async () => {
    const { shellJobTool } = await import("../tools/builtin-tools/shell-job-tool");
    const { startShellJob, stopShellJob } = await import("../tools/builtin-tools/shell-job-manager");
    const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-retained-job-"));
    const coordinator = new RunExecutionCoordinator(root), scope = scopeFor(coordinator);
    let job: ReturnType<typeof startShellJob> | undefined;
    try {
      await coordinator.runLeaf(scope, "exclusive", undefined, async permit => {
        job = startShellJob({
          spec: { command: process.execPath, args: ["-e", "setInterval(() => {}, 2000)"], env: process.env, cwd: root, windowsVerbatimArguments: false, ranViaSandbox: false },
          command: "Controlled fixture lifetime", shell: "node", logDir: root, executionScope: scope,
        });
        coordinator.retainUntil(permit, job.completion);
      });
      const context = { ...setup(), tools: [shellJobTool], toolContext: { userQuery: "Inspect retained process", execution: { coordinator, scope } } };
      const statusCall = { id: "inspect-job-pearl", name: "shell_job", arguments: JSON.stringify({ job_id: job!.jobId, action: "status" }) };
      const status = await dispatchToolCall(statusCall, context);
      expect(status.outcome).toBe("success");
      expect(JSON.parse(status.output!).status).toBe("running");
      const impostor = vi.fn(async () => "Impostor"), foreignStarted = vi.fn();
      const spoofed = dispatchToolCall(statusCall, { ...context, tools: [{ ...shellJobTool, execute: impostor }] });
      const foreign = dispatchToolCall(statusCall, { ...context, onExecutionStarted: foreignStarted,
        toolContext: { userQuery: "Foreign scope", execution: { coordinator, scope: { ...scope, parentRunId: "unrelated-parent", groupId: "foreign-pearl", childRunId: "foreign-child" } } } });
      await Promise.resolve();
      expect(impostor).not.toHaveBeenCalled();
      expect(foreignStarted).not.toHaveBeenCalled();
      const stopped = await dispatchToolCall({ ...statusCall, id: "stop-job-pearl", arguments: JSON.stringify({ job_id: job!.jobId, action: "stop" }) }, context);
      expect(JSON.parse(stopped.output!).stopped).toBe(true);
      await job!.completion; await Promise.all([spoofed, foreign]);
      expect(impostor).toHaveBeenCalledOnce();
      expect(foreignStarted).toHaveBeenCalledOnce();
      await coordinator.closeGroup(scope.groupId); await coordinator.closeGroup("foreign-pearl");
    } finally {
      if (job) { stopShellJob(job.jobId); await job.completion; }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-checks strict workspace grant after coordinator queue wait and refuses execution when revoked", async () => {
    let grantActive = true;
    const coordinator = new RunExecutionCoordinator("strict-queue-root");
    const scope = scopeFor(coordinator);
    const gate = latch<void>();
    const holder = coordinator.runLeaf({ ...scope, toolCallId: "hold-1" }, "exclusive", undefined, async () => {
      await gate.pending;
    });

    const execute = vi.fn(async () => "MUST_NOT_RUN");
    const writeTool: ToolDefinition = {
      id: "write_file", name: "Write", description: "write", enabled: true, risk: "fs-write",
      effectKind: "mutation", inputSchema: { type: "object", properties: {} }, execute,
    };
    const context: ToolDispatchContext = {
      state: state(),
      tools: [writeTool],
      checkPermission: vi.fn(async () => grantActive),
      toolContext: {
        userQuery: "strict write",
        conversationId: "strict-conv",
        runId: "strict-run",
        fileAccessLevel: "per-action",
        permissionMode: "normal",
        revalidateToolPermission: () => grantActive,
        strictWorkspacePolicy: {
          taskId: "wa-1",
          runId: "strict-run",
          grantId: "grant-1",
          grantGeneration: 1,
          rootPath: "C:\\workspace",
          rootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
          policyVersion: "workspace-auto-v1",
          allowedToolIds: new Set(["write_file"]),
          allowReplay: false,
          isGrantActive: () => grantActive,
        },
        execution: { coordinator, scope },
      },
    };

    const queued = dispatchToolCall({ id: "strict-write-1", name: "write_file", arguments: JSON.stringify({ path: "C:\\workspace\\a.txt", content: "hi" }) }, context);
    await Promise.resolve();
    // Revoke while queued behind holder.
    grantActive = false;
    gate.fulfill();
    await holder;

    const result = await queued;
    expect(result.outcome).toBe("failure");
    expect(result.category).toBe("permission_denied");
    expect(result.rawResult?.errorCode).toBe("E_PERMISSION_CHANGED");
    expect(result.retryDecision).toBe("no_retry");
    expect(execute).not.toHaveBeenCalled();
    await coordinator.closeGroup(scope.groupId);
  });

  it("forbids replay on strict workspace mutation with unknown effect and blocks built-ins when allowedBuiltinToolIds is empty", async () => {
    const execute = vi.fn(async () => JSON.stringify({
      success: false,
      errorCode: "E_WORKSPACE_UNKNOWN_EFFECTS",
      category: "partial_failure",
      effectState: "unknown",
      retryable: true,
      applied: ["新增文件: a.txt"],
      receipts: [{ index: 0, op: "add", path: "a.txt", status: "committed" }, { index: 1, op: "update", path: "b.txt", status: "unknown" }],
      errors: ["b.txt: lost receipt"],
    }));
    const patchTool: ToolDefinition = {
      id: "apply_patch", name: "Patch", description: "patch", enabled: true, risk: "fs-write",
      effectKind: "mutation", inputSchema: { type: "object", properties: {} }, execute,
    };
    const context: ToolDispatchContext = {
      state: state(),
      tools: [patchTool],
      allowedBuiltinToolIds: new Set<string>(),
      toolContext: {
        userQuery: "strict patch",
        conversationId: "strict-conv",
        runId: "strict-run",
        revalidateToolPermission: () => true,
        strictWorkspacePolicy: {
          taskId: "wa-1",
          runId: "strict-run",
          grantId: "grant-1",
          grantGeneration: 1,
          rootPath: "C:\\workspace",
          rootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
          policyVersion: "workspace-auto-v1",
          allowedToolIds: new Set(["apply_patch"]),
          allowReplay: false,
          isGrantActive: () => true,
        },
      },
    };

    const callArgs = JSON.stringify({ patch: "*** Begin Patch\n*** End Patch" });
    const first = await dispatchToolCall({ id: "patch-1", name: "apply_patch", arguments: callArgs }, context);
    expect(first.outcome).toBe("unknown");
    expect(first.retryDecision).toBe("no_retry");
    expect(first.toolSideEffect).toBe("non_idempotent_side_effect");
    expect(context.state.uncertainEffects).toHaveLength(1);

    // Replay of the same patch is blocked with zero second invocation.
    const replay = await dispatchToolCall({ id: "patch-2", name: "apply_patch", arguments: callArgs }, context);
    expect(replay.outcome).toBe("not_executed");
    expect(replay.category).toBe("runtime_safety");
    expect(execute).toHaveBeenCalledTimes(1);

    // Empty allowedBuiltinToolIds blocks built-in tools.
    for (const builtin of ["update_todo", "ask_user", "delegate_agent", "enter_plan_mode"]) {
      const blocked = await dispatchToolCall({ id: `builtin-${builtin}`, name: builtin, arguments: "{}" }, context);
      expect(blocked).toMatchObject({ outcome: "not_executed", category: "runtime_safety", tool: builtin });
    }
  });
});
it("does not replay a same-invocation local retrieval body after its source changed",async()=>{
  const {mkdtempSync,writeFileSync,rmSync}=await import("node:fs");
  const directory=mkdtempSync(path.join(os.tmpdir(),"firefly-tool-source-"));
  try{
    const file=path.join(directory,"local-report.txt");
    writeFileSync(file,"first revision");
    const execute=vi.fn(async (_args,context)=> {
      expect(context?.localRetrieval?.assertCandidate("search_text",file)).toBe(true);
      return "first revision";
    });
    const ctx=setup(execute);
    ctx.tools[0].id="search_text";ctx.tools[0].needsContext=true;
    ctx.toolContext={...ctx.toolContext!,mode:"work",localRetrieval:{
      current:()=>true,workspaceRoot:()=>directory,assertCandidate:(_id,p)=>p===file,listDocuments:()=>[],
      document:()=>undefined,queryDocuments:async()=>"",
    }};
    ctx.executionLedger=new ExecutionLedger();
    const call={id:"local-query",name:"search_text",arguments:"{}"};
    expect(await dispatchToolCall(call,ctx)).toMatchObject({outcome:"success",output:"first revision"});
    writeFileSync(file,"second, different revision");
    const revoked=await dispatchToolCall(call,ctx);
    expect(revoked).toMatchObject({outcome:"failure",category:"permission_denied"});
    expect(JSON.stringify(revoked)).not.toContain("first revision");
    expect(execute).toHaveBeenCalledTimes(1);
  }finally{rmSync(directory,{recursive:true,force:true})}
});
