import { createHash } from "node:crypto";
import type { RunFinishedEvent } from "@ag-ui/core";
import { createBackgroundMemoryIngressIssuer, type BackgroundMemoryHost, type BackgroundMemoryPreparedRun } from "../../agent/memory-runtime/background-memory-ingress";
import type { WebContents } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import type { FireflyRunTerminalResult } from "../../../shared/run-terminal";
import type { PluginPromptMode, PluginTurnStatus } from "../../../shared/plugin-host-events";
import { AgentRuntimeError } from "../../model/errors/agent-runtime-error";
import { FireflyAgent, type FireflyRunOptions } from "../../agent/runtime/firefly-agent";
import type { LifecyclePublisher } from "../../agent/runtime/lifecycle-publisher";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { STRICT_WORKSPACE_AUTO_TOOL_IDS, type WorkspaceAutoRunPermit } from "../../tooling/registry/tool-context";
import { RETIRED_MEMORY_TOOL_IDS } from "../../tooling/registry/retired-memory-tools";
import { toastEvents } from "../../platform/interaction/toast-events";
import { filterToolsForTask } from "./tool-filter";
import { WORKSPACE_AUTO_CONTAINMENT_POLICY_VERSION, type RunReservationRequest, type RunReservationResult, type ScheduledRunContext, type ScheduledRunResult, type ScheduledTask, type ScheduledTaskHistoryEntry } from "../../platform/schedule/schedule-types";

/**
 * 第一期：scheduler 的 buildOptions 返回"传统"形式（包含 system 消息）。
 * FireflyAgent 暂时通过 fallback 兼容：检测 options.messages[0].role === "system" 时，
 * 用它作为 soulSystemBaseContent（重复一次），toolSystemContent 用同一个串（暂时不拆分）。
 *
 * 第二期：scheduler 同步迁移到 tool_system / soul_system 分阶段，buildOptions 改为返回
 * 带 toolSystemContent / soulSystemBaseContent 的 FireflyRunOptions。
 */
type LegacyRunOptions = Omit<FireflyRunOptions, "toolSystemContent" | "soulSystemBaseContent"> & { modelProfileId?: string };

type RunnerDeps = {
  /** 生命周期事件发布器；缺省时不发布（早期装配和纯策略测试会用到）。 */
  publishLifecycle?: LifecyclePublisher;
  now: () => Date;
  id: () => string;
  recordHistory: (entry: ScheduledTaskHistoryEntry) => void;
  reserveRun?: (request: RunReservationRequest) => RunReservationResult;
  /** Only workspace-auto tasks take the durable reservation path; every other task keeps the plain `running` history row. */
  usesRunReservation?: (task: ScheduledTask) => boolean;
  /** Test-only strict run permit issuer. Production assembly MUST NOT inject this in 1.2.0. */
  issueWorkspaceAutoPermit?: (input: { task: ScheduledTask; runId: string }) => WorkspaceAutoRunPermit | undefined;
  getChatWebContents: () => WebContents | null;
  buildOptions: (task: ScheduledTask, options?: { strictWorkspaceAuto?: boolean }) => Promise<LegacyRunOptions>;
  memoryHost?: BackgroundMemoryHost;
};

function validateStrictPermit(permit: WorkspaceAutoRunPermit, task: ScheduledTask, runId: string): void {
  if (permit.taskId !== task.id || permit.runId !== runId) {
    throw new Error("E_WORKSPACE_PERMIT_MISMATCH");
  }
  if (!permit.workspaceCanonicalPath.trim()) {
    throw new Error("E_WORKSPACE_BOUNDARY");
  }
  if (!/^[0-9a-f]{32}$/.test(permit.workspaceRootIdentity.deviceId) || !/^[0-9a-f]{32}$/.test(permit.workspaceRootIdentity.fileId)) {
    throw new Error("E_WORKSPACE_ROOT_MISMATCH");
  }
  if (permit.policyVersion !== WORKSPACE_AUTO_CONTAINMENT_POLICY_VERSION) {
    throw new Error("E_WORKSPACE_POLICY_VERSION");
  }
  if (!permit.tools.length || permit.tools.some(tool => !STRICT_WORKSPACE_AUTO_TOOL_IDS.has(tool.id))) {
    throw new Error("E_WORKSPACE_TOOL_NOT_ALLOWED");
  }
  if (!permit.isGrantActive()) {
    throw new Error("E_WORKSPACE_GRANT_REVOKED");
  }
}

/**
 * 定时任务是无人值守的 Work Harness：不询问、不审批，直接执行已分配工具。
 * 会话模式来自任务冻结的 mode 字段（旧任务默认 work）；执行循环沿用现有
 * 映射：chat 走 chat loop，其余模式走 work harness。
 * 当传入严格工作区许可时，进入独立严格分支：不使用 allow_all，不开放内建工具与委派，
 * 仅开放许可中审阅过的工具并强制拒绝审批提示与插件钩子。
 */
export function applyScheduledExecutionPolicy(
  options: FireflyRunOptions,
  mode: PluginPromptMode = "work",
  strictPermit?: WorkspaceAutoRunPermit,
): FireflyRunOptions {
  if (strictPermit) {
    const strictMode: PluginPromptMode = mode === "code" ? "code" : "work";
    const {
      collectTurnPluginContext: _dropPluginContext,
      onToolFinished: _dropToolFinished,
      requestUserClarification: _dropClarification,
      capabilities: _dropCapabilities,
      workReadScopes: _dropWorkReadScopes,
      ...rest
    } = options;
    return {
      ...rest,
      executionMode: "work",
      conversationMode: strictMode,
      resolvedWorkspaceRoot: strictPermit.workspaceCanonicalPath,
      tools: [...strictPermit.tools],
      permissionMode: "normal",
      approvals: "refuse",
      interactiveTools: false,
      allowDelegation: false,
      allowedBuiltinToolIds: new Set<string>(),
      workspaceAutoPermit: strictPermit,
    };
  }
  const executionMode = mode === "chat" ? "chat" : "work";
  return { ...options, executionMode, conversationMode: mode, interactiveTools: false, permissionMode: "allow_all" };
}

export function createSchedulerRunner(deps: RunnerDeps) {
  let closed = false;
  const active = new Map<object, AbortController>();
  const pending = new Set<Promise<ScheduledRunResult>>();
  const issuer = createBackgroundMemoryIngressIssuer({ entry: "scheduler", isCurrent: source => !closed && active.has(source) });
  const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
  function deliver(action: () => void): void {
    try { action(); }
    catch (error) {
      try { console.error("[SchedulerRunner] notification failed:", error); }
      catch { /* Delivery and logging cannot rewrite the execution outcome. */ }
    }
  }
  function runScheduledTask(task: ScheduledTask, scheduledFireAt: Date, manual: boolean, context?: ScheduledRunContext): Promise<ScheduledRunResult> {
    if (closed) return Promise.reject(Error("MEMORY_CONTEXT_RUNTIME_CLOSED"));
    const source = {}, controller = new AbortController(); active.set(source, controller);
    const operation = execute(task, scheduledFireAt, manual, source, controller.signal, context).finally(() => { active.delete(source); pending.delete(operation); });
    pending.add(operation); return operation;
  }
  async function execute(task: ScheduledTask, scheduledFireAt: Date, manual: boolean, source: object, signal: AbortSignal, context?: ScheduledRunContext): Promise<ScheduledRunResult> {
    const historyId = context?.reservedRunId ?? deps.id();
    const startedAt = deps.now();
    // Select strict workspace-auto branch BEFORE building prompt or collecting plugin context.
    const strictPermit = deps.issueWorkspaceAutoPermit?.({ task, runId: historyId });
    const allTools = strictPermit ? [] : toolRegistry.getAllTools();
    const effectiveTools = strictPermit
      ? [...strictPermit.tools]
      : filterToolsForTask(task, deps.memoryHost ? allTools.filter(tool => !RETIRED_MEMORY_TOOL_IDS.has(tool.id)) : allTools);
    const effectiveToolIds = effectiveTools.map(t => t.id);

    const send = (event: unknown): void => {
      deliver(() => {
        const wc = deps.getChatWebContents();
        if (wc && !wc.isDestroyed()) wc.send(IPC.SCHEDULER_EVENT, event);
      });
    };
    let prepared: BackgroundMemoryPreparedRun | undefined;
    let finishedEvent: RunFinishedEvent | undefined;
    let terminalResult: FireflyRunTerminalResult | undefined;
    let status: PluginTurnStatus = "success", reply = "", failure: string | undefined, errorCode: string | undefined;
    let historyWritable = true;
    try {
      let reservedAlready = Boolean(context?.reservedRunId);
      if (!reservedAlready && deps.reserveRun && deps.usesRunReservation?.(task) === true) {
        const executionGeneration = task.executionGeneration ?? task.approvalFingerprint ?? "legacy";
        let reservation: RunReservationResult;
        try {
          reservation = deps.reserveRun({
            taskId: task.id,
            taskTitle: task.title,
            executionGeneration,
            appointmentAt: (scheduledFireAt ?? startedAt).toISOString(),
            kind: manual ? "manual" : "scheduled",
            ...(manual ? { manualInvocationId: historyId } : {}),
            runId: historyId,
            effectiveToolIds,
            ...(manual ? { reason: "manual fireNow" } : {}),
          });
        } catch (error) { historyWritable = false; throw error; }
        if (!reservation.reserved) {
          return { ok: false, error: "run already reserved", historyId: reservation.existingRunId, effectiveToolIds: [] };
        }
        reservedAlready = true;
      }
      if (!reservedAlready) {
        try {
          deps.recordHistory({ id: historyId, taskId: task.id, taskTitle: task.title, firedAt: startedAt.toISOString(),
            status: "running", reason: manual ? "manual fireNow" : undefined, effectiveToolIds });
        } catch (error) { historyWritable = false; throw error; }
      }
      send({ type: "CUSTOM", name: "scheduler.started", schedulerRunId: historyId, schedulerTaskId: task.id,
        value: { taskId: task.id, title: task.title, manual, firedAt: startedAt.toISOString(), runId: historyId } });
      // Scheduler turns have no desktop conversation; publish only their real task/run identity.
      deliver(() => deps.publishLifecycle?.publishTurnStarted({ source: "scheduler", runId: historyId,
        mode: task.mode ?? "work", taskId: task.id, schedulerRunId: historyId }));
      if (strictPermit) {
        validateStrictPermit(strictPermit, task, historyId);
      }
      const legacyOptions = strictPermit
        ? await deps.buildOptions(task, { strictWorkspaceAuto: true })
        : await deps.buildOptions(task);
      legacyOptions.tools = effectiveTools;

      // 第一期兼容：把 messages 里的 system 消息拆出来，作为 soulSystemBaseContent。
      // toolSystemContent 暂时与它保持同一份内容，留到第二期再分开。
      const systemIndex = legacyOptions.messages.findIndex((m) => m.role === "system");
      const systemMessage = systemIndex >= 0 ? legacyOptions.messages[systemIndex] : undefined;
      const soulSystemBaseContent = systemMessage && typeof systemMessage.content === "string" ? systemMessage.content : "";
      const messages = systemIndex >= 0 ? legacyOptions.messages.filter((_, i) => i !== systemIndex) : legacyOptions.messages;
      const toolSystemContent = soulSystemBaseContent;

      if (deps.memoryHost) {
        if (!legacyOptions.modelProfileId) throw Error("MEMORY_RUN_PROFILE_DENIED");
        const key = createHash("sha256").update(task.id).digest("hex");
        const ingress = issuer.capture({ source, sessionId: `scheduler-${key}`, sourceKey: `scheduler-task-${key}`, instructionText: task.prompt, signal });
        prepared = await deps.memoryHost.prepareBackgroundRun({ ingress, prepareRunEvidence:legacyOptions.prepareRunEvidence,modelProfileId: legacyOptions.modelProfileId,
          runId: historyId, userTurnId: `${historyId}-instruction`, assistantTurnId: `${historyId}-assistant`, instructionText: task.prompt, signal });
      }
      const runSignal = prepared?.signal ?? signal;
      const options = applyScheduledExecutionPolicy({
        ...legacyOptions, messages, toolSystemContent, soulSystemBaseContent, signal: runSignal, runId: historyId,
        ...(prepared ? { conversationId: prepared.sessionId, transcriptSink: prepared.transcriptSink,
          openMemoryRun: prepared.openMemoryRun, backgroundMemory: deps.memoryHost } : {}),
      }, task.mode ?? "work", strictPermit);

      const agent = new FireflyAgent({ threadId: `scheduler-${task.id}`, description: `Scheduled task: ${task.title}` });

      await new Promise<void>((resolve, reject) => {
        const sub = agent.runWithEvents(options).subscribe({
          next: (event) => {
            // The renderer removes its stream at the first terminal. Settle only after cleanup/history.
            if (event.type === "RUN_FINISHED") { finishedEvent = event as RunFinishedEvent; return; }
            send({ ...event, schedulerRunId: historyId, schedulerTaskId: task.id });
          },
          error: (err) => {
            sub.unsubscribe();
            reject(err instanceof Error ? err : Error(String(err)));
          },
          complete: () => {
            sub.unsubscribe();
            resolve(undefined);
          },
        });
      });

      reply = agent.lastResult?.reply ?? "";
      // Normal completion can still represent timeout/cancellation. Keep legacy no-terminal fallback.
      terminalResult = finishedEvent?.result ?? agent.lastResult?.terminal;
      status = terminalResult?.status ?? "success";
      if (status !== "success") failure = `Scheduled run ended with ${status}`;
    } catch (err) {
      status = "runtime_error";
      failure = messageOf(err);
      errorCode = err instanceof AgentRuntimeError ? err.code : undefined;
    } finally {
      try { await prepared?.close(); }
      catch (error) {
        status = "runtime_error";
        failure = [failure, `Cleanup failed; execution may already have taken effect: ${messageOf(error)}`].filter(Boolean).join("; ");
      }
    }

    const finishedAt = deps.now(), durationMs = finishedAt.getTime() - startedAt.getTime();
    if (historyWritable) {
      try {
        deps.recordHistory({ id: historyId, taskId: task.id, taskTitle: task.title, firedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(), durationMs, status: status === "success" ? "success" : "failed",
          ...(status !== "success" ? { reason: status, errorMessage: failure } : {}), outputPreview: reply.slice(0, 160), effectiveToolIds });
      } catch (error) {
        // A failed writer cannot reliably persist a second failure record either.
        status = "runtime_error";
        failure = [failure, `History write failed; execution may already have taken effect: ${messageOf(error)}`].filter(Boolean).join("; ");
      }
    }
    deliver(() => deps.publishLifecycle?.publishTurnFinished({ source: "scheduler", runId: historyId,
      mode: task.mode ?? "work", taskId: task.id, schedulerRunId: historyId, status, durationMs }));
    deliver(() => deps.publishLifecycle?.publishSchedulerFinished({ taskId: task.id, schedulerRunId: historyId, status, durationMs }));
    if (status === "success") {
      send({ ...finishedEvent, type: "RUN_FINISHED", threadId: finishedEvent?.threadId ?? `scheduler-${task.id}`,
        runId: finishedEvent?.runId ?? historyId, result: terminalResult ?? { status, externalEffectsMayContinue: false },
        schedulerRunId: historyId, schedulerTaskId: task.id });
      deliver(() => toastEvents.publishSchedulerFinished({ schedulerRunId: historyId, taskId: task.id,
        taskTitle: task.title, status, outputPreview: reply.slice(0, 160) }));
    } else {
      send({ type: "RUN_ERROR", message: failure, code: errorCode, threadId: `scheduler-${task.id}`,
        runId: historyId, schedulerRunId: historyId, schedulerTaskId: task.id });
    }
    return { ok: status === "success", historyId, reply, ...(failure ? { error: failure } : {}), effectiveToolIds };
  }

  return { runScheduledTask, async close(): Promise<void> {
    closed = true;
    for (const controller of active.values()) controller.abort(Error("MEMORY_CONTEXT_CANCELLED"));
    await Promise.allSettled([...pending]);
  } };
}
