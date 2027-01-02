import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EventType, type BaseEvent } from "@ag-ui/core";
import type { ConversationMode, ChatSession } from "../../../shared/chat-types";
import {
  CLI_HOST_PROTOCOL_VERSION,
  createCliHostErrorResponse,
  createCliHostEvent,
  createCliHostOkResponse,
  parseCliHostRequestLine,
  type CliHostAccessLevel,
  type CliHostOutboundFrame,
  type CliHostRequest,
} from "../../../shared/cli-host-protocol";
import { publicRunFailure } from "../../../shared/run-failure";
import { isContextUsageSnapshot } from "../../../shared/context-usage";
import {
  normalizeReasoningPreference,
  type ReasoningEffort,
  type ReasoningPreference,
} from "../../../shared/reasoning";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createTranscriptSink } from "../../agent/loop/transcript-sink";
import type { MainCliReadonlyMemory } from "../../agent/memory-runtime/main-cli-readonly-memory";
import type { AgentRuntime } from "../../agent/runtime/agent-runtime";
import { FireflyAgent, type FireflyRunOptions } from "../../agent/runtime/firefly-agent";
import type { ModelSettings } from "../../model/config/model-settings";
import { modelChoiceRows } from "../../model/config/model-catalog";
import { logger, LogTag } from "../../base/logging/logger";
import {
  answerApproval,
  cancelPendingApprovalsForRun,
  getCurrentLevel,
  registerHeadlessApprovalTransport,
  setCurrentLevel,
  type ApprovalRequest,
  type ApprovalSettledPayload,
} from "../../platform/permission/permission";
import * as chatsStore from "../sessions/chats-store";
import {
  directoryKey,
  type WorkspaceBindingOwner,
  type WorkspaceDirectoryProof,
} from "../sessions/workspace-binding-owner";

export interface CliHostControllerDeps {
  readonly hostVersion: string;
  readonly profileKind: string;
  readonly isPrimaryLockOwned: () => boolean;
  readonly transcriptStore: ConversationTranscriptStore;
  readonly workspaceBindingOwner: WorkspaceBindingOwner;
  readonly runtime: AgentRuntime;
  readonly memory: MainCliReadonlyMemory;
  readonly loadModelSettings: () => ModelSettings;
  readonly sendFrame: (frame: CliHostOutboundFrame) => void;
  readonly onShutdownRequested: () => void | Promise<void>;
  readonly createAgent?: () => Pick<FireflyAgent, "runWithEvents" | "lastResult">;
}

interface ActiveRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly controller: AbortController;
  readonly releaseMemory: () => void;
  settled: boolean;
  unsubscribe?: () => void;
}

const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>(["minimal", "low", "medium", "high", "xhigh", "max"]);

function parseCliReasoningOverride(
  raw: string | undefined,
): { ok: true; value?: ReasoningPreference } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true };
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return { ok: false, message: "思考强度参数不能为空。" };
  if (trimmed === "off") return { ok: true, value: normalizeReasoningPreference({ mode: "off" }) };
  if (trimmed === "auto") return { ok: true, value: normalizeReasoningPreference({ mode: "auto" }) };
  if (VALID_REASONING_EFFORTS.has(trimmed as ReasoningEffort)) {
    return { ok: true, value: normalizeReasoningPreference({ mode: "on", effort: trimmed as ReasoningEffort }) };
  }
  return { ok: false, message: `不支持的思考强度参数: ${raw}` };
}

function sanitizeErrorMessage(code: string, fallback: string): string {
  if (code === "E_RUN_CANCELLED") return "运行已取消。";
  if (code === "MEMORY_CLI_SESSION_DENIED") return "当前 CLI 会话授权已失效或单写者锁已释放。";
  if (code === "WORKSPACE_AUTHORITY_REVOKED") return "当前会话的工作区授权已失效，请重新绑定工作区。";
  return fallback;
}

function buildWorkspaceProof(rawRoot: string): { resolvedRoot: string; proof: WorkspaceDirectoryProof } | null {
  try {
    const resolvedRoot = path.resolve(fs.realpathSync.native(path.resolve(rawRoot)));
    const stat = fs.statSync(resolvedRoot);
    if (!stat.isDirectory()) return null;
    const key = directoryKey(resolvedRoot);
    if (!key) return null;
    return { resolvedRoot, proof: Object.freeze({ root: resolvedRoot, key }) };
  } catch {
    return null;
  }
}

function projectSessionSummary(session: ChatSession, availableProfileIds: ReadonlySet<string>) {
  const modelAvailable =
    session.modelProfileId === undefined
      ? true
      : availableProfileIds.has(session.modelProfileId);
  return {
    id: session.id,
    title: session.title,
    mode: session.mode,
    modelProfileId: session.modelProfileId,
    ...(session.modelProfileId !== undefined ? { modelAvailable } : {}),
    workspaceRoot: session.workspaceBinding?.workspaceRoot,
    workspaceDisplayName: session.workspaceBinding?.displayName,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
}

/**
 * CLI-0 受信无窗口宿主控制器（L5 features）。
 * 负责解析 JSONL 请求、驱动真实 AgentRuntime / FireflyAgent / F1-B 只读记忆与无窗口审批往返，
 * 保证每笔 run 严格单终态、H-1 零原始 reasoning 泄漏、H-3 仅输出元数据。
 */
export function createCliHostController(deps: CliHostControllerDeps) {
  const activeRunsById = new Map<string, ActiveRun>();
  const activeRunIdBySession = new Map<string, string>();
  const lastApprovalToolByRun = new Map<string, string>();
  const sessionGrants = new Map<string, object>();
  let disposed = false;

  const unregisterApproval = registerHeadlessApprovalTransport({
    onRequest: (card: ApprovalRequest) => {
      if (disposed) return;
      if (card.runId && card.toolId) lastApprovalToolByRun.set(card.runId, card.toolId);
      deps.sendFrame(
        createCliHostEvent("approval.requested", {
          requestId: card.id,
          ...(card.runId ? { runId: card.runId } : {}),
          toolId: card.toolId,
          toolName: card.toolName,
          toolDescription: card.toolDescription,
          risk: card.risk,
          ...(card.risks ? { risks: [...card.risks] } : {}),
          ...(card.approvalTarget ? { approvalTarget: card.approvalTarget } : {}),
          args: card.args,
        }),
      );
    },
    onSettled: (payload: ApprovalSettledPayload) => {
      if (disposed) return;
      deps.sendFrame(
        createCliHostEvent("approval.settled", {
          requestId: payload.id,
          ...(payload.runId ? { runId: payload.runId } : {}),
          reason: payload.reason,
        }),
      );
    },
  });

  function getOrBindSessionGrant(sessionId: string): object {
    const existing = sessionGrants.get(sessionId);
    if (existing) {
      try {
        // 用 prepare 前的快速路径验证：实际每次 admitRun 仍会复查锁与会话存活
        return existing;
      } catch {
        sessionGrants.delete(sessionId);
      }
    }
    const fresh = deps.memory.bindSession(sessionId);
    sessionGrants.set(sessionId, fresh);
    return fresh;
  }

  function finishRunTracking(run: ActiveRun): void {
    activeRunsById.delete(run.runId);
    lastApprovalToolByRun.delete(run.runId);
    if (activeRunIdBySession.get(run.sessionId) === run.runId) {
      activeRunIdBySession.delete(run.sessionId);
    }
    cancelPendingApprovalsForRun(run.runId);
    try {
      run.releaseMemory();
    } catch {
      // 幂等释放
    }
  }

  function bindWorkspace(sessionId: string, rawRoot: string): { ok: true; session: ChatSession } | { ok: false; code: "CLI_HOST_SESSION_NOT_FOUND" | "CLI_HOST_WORKSPACE_INVALID"; message: string } {
    const existing = chatsStore.getSession(sessionId);
    if (!existing || existing.temporary) {
      return { ok: false, code: "CLI_HOST_SESSION_NOT_FOUND", message: `会话不存在: ${sessionId}` };
    }
    if (existing.mode !== "work" && existing.mode !== "code") {
      return { ok: false, code: "CLI_HOST_WORKSPACE_INVALID", message: "仅 work / code 模式会话支持绑定工作区目录。" };
    }
    const verified = buildWorkspaceProof(rawRoot);
    if (!verified) {
      return { ok: false, code: "CLI_HOST_WORKSPACE_INVALID", message: `工作区目录不存在或不可访问: ${rawRoot}` };
    }
    const updated = chatsStore.setWorkspaceBinding(
      sessionId,
      {
        workspaceRoot: verified.resolvedRoot,
        displayName: path.basename(verified.resolvedRoot) || verified.resolvedRoot,
        boundAt: Date.now(),
      },
      verified.proof,
    );
    if (!updated) {
      return { ok: false, code: "CLI_HOST_WORKSPACE_INVALID", message: "无法绑定当前工作区目录（所有权校验未通过）。" };
    }
    return { ok: true, session: updated };
  }

  async function handleRunStart(req: CliHostRequest<"run.start">) {
    const { sessionId, text, modelProfileId, reasoningEffort } = req.params;
    if (!deps.isPrimaryLockOwned()) {
      return createCliHostErrorResponse(req.id, "CLI_HOST_PROFILE_BUSY", "单写者锁已失效，禁止继续运行。");
    }
    if (activeRunIdBySession.has(sessionId)) {
      return createCliHostErrorResponse(req.id, "CLI_HOST_RUN_ALREADY_ACTIVE", `会话 ${sessionId} 已有运行中的任务。`);
    }
    const session = chatsStore.getSession(sessionId);
    if (!session || session.temporary) {
      return createCliHostErrorResponse(req.id, "CLI_HOST_SESSION_NOT_FOUND", `会话不存在: ${sessionId}`);
    }

    const mode: ConversationMode = session.mode;
    if (req.params.mode && req.params.mode !== mode) {
      return createCliHostErrorResponse(req.id, "CLI_HOST_PROTOCOL_INVALID", `会话模式为 ${mode}，不能按 ${req.params.mode} 启动。`);
    }

    const parsedReasoning = parseCliReasoningOverride(reasoningEffort);
    if (!parsedReasoning.ok) {
      return createCliHostErrorResponse(req.id, "CLI_HOST_PROTOCOL_INVALID", parsedReasoning.message);
    }
    const reasoningOverride = parsedReasoning.value;

    const effectiveModelProfileId = modelProfileId ?? session.modelProfileId;
    if (effectiveModelProfileId !== undefined) {
      const savedProfiles = deps.loadModelSettings().modelProfiles ?? [];
      if (!savedProfiles.some((p) => p.id === effectiveModelProfileId)) {
        const isFixedVariant = effectiveModelProfileId.startsWith("variant-");
        return createCliHostErrorResponse(
          req.id,
          isFixedVariant ? "CLI_HOST_CAPABILITY_UNSUPPORTED" : "CLI_HOST_PROTOCOL_INVALID",
          isFixedVariant
            ? `固定绑定的模型型号已移除或不可用: ${effectiveModelProfileId}`
            : `指定的模型档案不存在: ${effectiveModelProfileId}`,
        );
      }
    }

    // 1. 绑定独立 CLI 会话记忆授权（绝不伪造桌面窗口）
    let sessionGrant: object;
    try {
      sessionGrant = getOrBindSessionGrant(sessionId);
    } catch {
      sessionGrants.delete(sessionId);
      try {
        sessionGrant = getOrBindSessionGrant(sessionId);
      } catch {
        return createCliHostErrorResponse(req.id, "CLI_HOST_INTERNAL_ERROR", "CLI 会话记忆授权失败。");
      }
    }

    // 2. 校验工作区授权（work/code 显式绑定后按真实 WorkspaceBindingOwner 实时复检）
    const workspaceAuthority = mode !== "chat"
      ? chatsStore.captureWorkspaceBindingForAccess(
          sessionId,
          () => deps.isPrimaryLockOwned() && chatsStore.getSessionKind(sessionId)?.mode === mode,
        )
      : undefined;
    if (workspaceAuthority === null) {
      return createCliHostErrorResponse(req.id, "CLI_HOST_WORKSPACE_INVALID", "当前会话的工作区授权已失效，请重新绑定工作区。");
    }

    const runId = `cli-run-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const userTurnId = `cli-u-${randomUUID()}`;
    const assistantTurnId = `cli-a-${randomUUID()}`;

    // 3. 持久化用户发言（F0 会话正常保存）并登记 CLI 用户源以供 F1-B 只读召回与 F2 历史归属证明
    try {
      await deps.memory.ensureSessionObserved?.(sessionId);
    } catch {
      // 观测挂载失败不阻断基本运行，由 openRun 统一 fail-closed 校验
    }
    const userTicket = deps.memory.prepareCliUserMessage(sessionGrant, sessionId, userTurnId, text, workspaceAuthority);
    try {
      chatsStore.appendMessage(sessionId, {
        id: userTurnId,
        role: "user",
        content: text,
        at: Date.now(),
      });
      await deps.transcriptStore.append(sessionId, {
        id: `user:v1:${userTurnId}:r1`,
        at: Date.now(),
        kind: "user",
        turnId: userTurnId,
        revision: 1,
        payload: { text },
      });
      deps.memory.finishCliUserMessage(userTicket);
    } catch (error) {
      try { deps.memory.cancelCliUserMessage(userTicket); } catch { /* 已落盘时不撤回 */ }
      const failure = publicRunFailure(error);
      return createCliHostErrorResponse(req.id, "CLI_HOST_INTERNAL_ERROR", sanitizeErrorMessage(failure.code, "保存用户消息失败。"));
    }

    const releaseMemory = deps.memory.admitRun(sessionGrant, sessionId, {
      ...(effectiveModelProfileId ? { modelProfileId: effectiveModelProfileId } : {}),
      ...(reasoningOverride ? { reasoning: reasoningOverride } : {}),
    });
    const controller = new AbortController();
    const activeRun: ActiveRun = {
      runId,
      sessionId,
      controller,
      releaseMemory,
      settled: false,
    };
    activeRunsById.set(runId, activeRun);
    activeRunIdBySession.set(sessionId, runId);

    // 4. 复用真实 AgentRuntime.buildOptions 组装完整 FireflyRunOptions
    let runOptions: FireflyRunOptions;
    let activeRunToolNames = new Map<string, { toolId: string; toolName: string }>();
    try {
      const freshSession = chatsStore.getSession(sessionId);
      const historyMessages = (freshSession?.messages ?? []).map((m) => ({
        role: m.role === "model" ? "assistant" : "user",
        content: m.content,
      }));
      const built = await deps.runtime.buildOptions(
        {
          sessionId,
          mode,
          executionMode: mode,
          userTurnId,
          assistantTurnId,
          ...(effectiveModelProfileId ? { modelProfileId: effectiveModelProfileId } : {}),
          messages: historyMessages,
          useTranscriptContext: true,
        },
        workspaceAuthority !== undefined ? { workspaceAuthority } : undefined,
      );
      const sink = createTranscriptSink({
        store: deps.transcriptStore,
        conversationId: sessionId,
        runId,
        assistantTurnId,
      });

      const nextSettings = {
        ...built.options.settings,
        ...(reasoningOverride ? { reasoning: reasoningOverride } : {}),
      };

      const toolNamesByCallId = new Map<string, { toolId: string; toolName: string }>();
      const prevOnToolFinished = built.options.onToolFinished;
      runOptions = {
        ...built.options,
        settings: nextSettings,
        runId,
        signal: controller.signal,
        transcriptSink: sink,
        approvals: "prompt",
        interactiveTools: false,
        onToolFinished: (ev) => {
          if (ev.toolCallId && ev.toolId && !toolNamesByCallId.has(ev.toolCallId)) {
            toolNamesByCallId.set(ev.toolCallId, { toolId: ev.toolId, toolName: ev.toolId });
          }
          prevOnToolFinished?.(ev);
        },
      };
      activeRunToolNames = toolNamesByCallId;
    } catch (error) {
      finishRunTracking(activeRun);
      logger.warn(LogTag.Runtime, "[CLI Host] buildOptions failed:", error instanceof Error ? `${error.message}` : String(error));
      const failure = publicRunFailure(error);
      return createCliHostErrorResponse(req.id, "CLI_HOST_INTERNAL_ERROR", sanitizeErrorMessage(failure.code, "构建运行上下文失败。"));
    }

    // 5. 启动异步流式运行，先回复 run.start 受理回执
    const agent = deps.createAgent ? deps.createAgent() : new FireflyAgent();
    const startedAt = Date.now();
    const toolNamesByCallId = activeRunToolNames;
    let streamedText = "";

    const emitTerminalOnce = (emit: () => void): void => {
      if (activeRun.settled) return;
      activeRun.settled = true;
      finishRunTracking(activeRun);
      if (!disposed) emit();
    };

    const emitRunOutcome = (terminal: { status?: string; reason?: string } | undefined): void => {
      if (terminal?.status === "cancelled" || controller.signal.aborted) {
        emitTerminalOnce(() => {
          deps.sendFrame(
            createCliHostEvent("run.error", {
              runId,
              sessionId,
              code: "E_RUN_CANCELLED",
              message: "运行已取消。",
              category: "cancelled",
            }),
          );
        });
        return;
      }
      if (terminal?.status === "timeout") {
        const isMaxRounds = terminal.reason === "max_rounds";
        emitTerminalOnce(() => {
          deps.sendFrame(
            createCliHostEvent("run.error", {
              runId,
              sessionId,
              code: isMaxRounds ? "E_AGENT_MAX_ROUNDS" : "E_RUN_TIMEOUT",
              message: isMaxRounds ? "任务达到最大执行轮次上限，已停止。" : "任务执行超时，请重试。",
              category: "timeout",
            }),
          );
        });
        return;
      }
      if (terminal && terminal.status !== "success") {
        emitTerminalOnce(() => {
          deps.sendFrame(
            createCliHostEvent("run.error", {
              runId,
              sessionId,
              code: "E_RUN_FAILED",
              message: "本次运行未能完成，请重试。",
              category: terminal.status,
            }),
          );
        });
        return;
      }
      const finalText = agent.lastResult?.reply ?? streamedText;
      if (finalText.length > 0) {
        try {
          chatsStore.appendMessage(sessionId, {
            id: assistantTurnId,
            role: "model",
            content: finalText,
            at: Date.now(),
          });
        } catch {
          // 不阻塞终态回执
        }
      }
      emitTerminalOnce(() => {
        deps.sendFrame(
          createCliHostEvent("run.finished", {
            runId,
            sessionId,
            assistantTurnId,
            finalText,
          }),
        );
      });
    };

    const subscription = agent.runWithEvents(runOptions).subscribe({
      next: (event: BaseEvent) => {
        if (disposed || activeRun.settled) return;
        const frame = event as BaseEvent & Record<string, unknown>;
        switch (frame.type) {
          case EventType.RUN_STARTED:
            deps.sendFrame(
              createCliHostEvent("run.started", {
                runId,
                sessionId,
                mode,
                ...(runOptions.settings.profileId ? { modelProfileId: runOptions.settings.profileId } : {}),
              }),
            );
            break;
          case EventType.REASONING_MESSAGE_START:
            // H-1 红线：仅发出宿主阶段信号，绝不输出原始 reasoning 内容
            deps.sendFrame(createCliHostEvent("status.phase", { runId, phase: "thinking", elapsedMs: Date.now() - startedAt }));
            break;
          case EventType.REASONING_MESSAGE_END:
            deps.sendFrame(createCliHostEvent("status.phase", { runId, phase: "answering", elapsedMs: Date.now() - startedAt }));
            break;
          case EventType.TEXT_MESSAGE_CONTENT:
            if (typeof frame.delta === "string" && frame.delta.length > 0) {
              streamedText += frame.delta;
              deps.sendFrame(createCliHostEvent("text.delta", { runId, delta: frame.delta }));
            }
            break;
          case EventType.TOOL_CALL_START: {
            const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : randomUUID();
            const toolId = typeof frame.toolCallName === "string" ? frame.toolCallName : "unknown_tool";
            const toolName = typeof frame.toolCallDisplayName === "string" && frame.toolCallDisplayName ? frame.toolCallDisplayName : toolId;
            toolNamesByCallId.set(toolCallId, { toolId, toolName });
            deps.sendFrame(createCliHostEvent("tool.started", { runId, toolCallId, toolId, toolName }));
            break;
          }
          case EventType.TOOL_CALL_RESULT: {
            const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
            const meta = toolNamesByCallId.get(toolCallId);
            const fallbackToolId =
              (typeof frame.toolCallName === "string" && frame.toolCallName)
              || lastApprovalToolByRun.get(runId)
              || "unknown_tool";
            // 严格正向判定：仅当事件明确回报 status === "success" 时标记成功；failed/error/denied/缺失一律为失败
            const ok = frame.status === "success";
            deps.sendFrame(
              createCliHostEvent("tool.finished", {
                runId,
                toolCallId,
                toolId: meta?.toolId ?? fallbackToolId,
                ok,
              }),
            );
            break;
          }
          case EventType.CUSTOM: {
            // H-3：直接透传核心真实 ContextUsageSnapshot 元数据，仅输出类别/长度/状态，绝不伪造摘要或泄露正文。
            // 注意：ContextUsageSnapshot 仅 totalTokens 可来自供应商实测（measured），分类明细始终为估算/按总值缩放估算。
            if (frame.name === "firefly.context.usage" && isContextUsageSnapshot(frame.value)) {
              const snapshot = frame.value;
              const totalMeasured = Boolean(snapshot.measured);
              deps.sendFrame(
                createCliHostEvent("context.summary", {
                  runId,
                  phase: snapshot.phase,
                  totalTokens: snapshot.totalTokens,
                  totalBasis: totalMeasured ? "measured-tokens" : "estimated-tokens",
                  contextWindowTokens: snapshot.contextWindowTokens,
                  messageCount: snapshot.messageCount,
                  measured: totalMeasured,
                  ...(snapshot.memoryUse ? { memoryUse: snapshot.memoryUse } : {}),
                  categories: snapshot.categories.map((item) => ({
                    category: item.key,
                    tokens: item.tokens,
                    basis: "estimated-tokens",
                    status: snapshot.phase,
                  })),
                }),
              );
            }
            break;
          }
          case EventType.RUN_FINISHED: {
            const terminal = (frame.result as { status?: string; reason?: string } | undefined) ?? agent.lastResult?.terminal;
            emitRunOutcome(terminal);
            break;
          }
          default:
            break;
        }
      },
      error: (err: unknown) => {
        const failure = publicRunFailure(err);
        const cancelled = controller.signal.aborted;
        emitTerminalOnce(() => {
          deps.sendFrame(
            createCliHostEvent("run.error", {
              runId,
              sessionId,
              code: cancelled ? "E_RUN_CANCELLED" : failure.code,
              message: cancelled ? "运行已取消。" : sanitizeErrorMessage(failure.code, "本次运行未能完成，请重试。"),
              category: cancelled ? "cancelled" : failure.source,
            }),
          );
        });
      },
      complete: () => {
        if (!activeRun.settled) {
          emitRunOutcome(agent.lastResult?.terminal);
        }
      },
    });
    activeRun.unsubscribe = () => subscription.unsubscribe();

    return createCliHostOkResponse(req.id, { runId, sessionId, userTurnId, assistantTurnId });
  }

  async function dispatchRequest(req: CliHostRequest) {
    if (disposed) {
      return createCliHostErrorResponse(req.id, "CLI_HOST_NOT_INITIALIZED", "CLI 宿主正在关闭。");
    }
    switch (req.method) {
      case "host.hello":
        return createCliHostOkResponse(req.id, {
          protocolVersion: CLI_HOST_PROTOCOL_VERSION,
          hostVersion: deps.hostVersion,
          profileKind: deps.profileKind,
          accessLevel: getCurrentLevel(),
          memoryMode: "f1-read-only-recall",
          capabilities: ["chat", "work", "code", "workspace-bind", "approvals", "cancel", "session-persistence"],
        });

      case "host.shutdown": {
        const resp = createCliHostOkResponse(req.id, { shuttingDown: true });
        deps.sendFrame(resp);
        await dispose();
        await deps.onShutdownRequested();
        return null;
      }

      case "models.list": {
        const settings = deps.loadModelSettings();
        const rows = modelChoiceRows(settings.modelProfiles ?? []);
        const defaultId = settings.defaultModelProfileId ?? rows[0]?.profile.id ?? null;
        const models = rows.map(({ profile: p, bindingId }) => ({
          id: p.id,
          bindingId,
          ...(p.connectionId ? { connectionId: p.connectionId } : {}),
          bindingKind: bindingId.startsWith("variant-") ? "fixed-model" : "follow-connection",
          name: p.displayName || p.model,
          provider: p.provider,
          model: p.model,
          isDefault: p.id === defaultId || bindingId === defaultId,
        }));
        return createCliHostOkResponse(req.id, { defaultModelProfileId: defaultId, models });
      }

      case "permission.get":
        return createCliHostOkResponse(req.id, { level: getCurrentLevel(), persistedToDesktop: false });

      case "permission.set": {
        const nextLevel: CliHostAccessLevel = req.params.level;
        setCurrentLevel(nextLevel);
        return createCliHostOkResponse(req.id, { level: getCurrentLevel(), persistedToDesktop: false });
      }

      case "session.list": {
        const limit = req.params.limit ?? 50;
        const rows = chatsStore.listSessions().slice(0, limit);
        return createCliHostOkResponse(req.id, { sessions: rows });
      }

      case "session.create": {
        const savedProfiles = deps.loadModelSettings().modelProfiles ?? [];
        const availableIds = new Set(savedProfiles.map((p) => p.id));
        if (req.params.modelProfileId !== undefined && !availableIds.has(req.params.modelProfileId)) {
          const isFixedVariant = req.params.modelProfileId.startsWith("variant-");
          return createCliHostErrorResponse(
            req.id,
            isFixedVariant ? "CLI_HOST_CAPABILITY_UNSUPPORTED" : "CLI_HOST_PROTOCOL_INVALID",
            isFixedVariant
              ? `固定绑定的模型型号已移除或不可用: ${req.params.modelProfileId}`
              : `指定的模型档案不存在: ${req.params.modelProfileId}`,
          );
        }
        const created = chatsStore.createSession(
          {
            mode: req.params.mode,
            ...(req.params.title ? { title: req.params.title } : {}),
            ...(req.params.modelProfileId ? { modelProfileId: req.params.modelProfileId } : {}),
          },
          deps.workspaceBindingOwner,
        );
        deps.memory.noteFreshSession?.(created.id, created.mode);
        if (req.params.workspaceRoot) {
          const bound = bindWorkspace(created.id, req.params.workspaceRoot);
          if (!bound.ok) {
            chatsStore.deleteSession(created.id);
            return createCliHostErrorResponse(req.id, bound.code, bound.message);
          }
          return createCliHostOkResponse(req.id, { session: projectSessionSummary(bound.session, availableIds) });
        }
        return createCliHostOkResponse(req.id, { session: projectSessionSummary(created, availableIds) });
      }

      case "session.get": {
        const found = chatsStore.getSession(req.params.sessionId);
        if (!found || found.temporary) {
          return createCliHostErrorResponse(req.id, "CLI_HOST_SESSION_NOT_FOUND", `会话不存在: ${req.params.sessionId}`);
        }
        const availableIds = new Set((deps.loadModelSettings().modelProfiles ?? []).map((p) => p.id));
        return createCliHostOkResponse(req.id, {
          session: projectSessionSummary(found, availableIds),
          messages: found.messages.map((m) => ({
            id: m.id,
            role: m.role === "model" ? "assistant" : "user",
            content: m.content,
            at: m.at,
          })),
        });
      }

      case "workspace.bind": {
        const bound = bindWorkspace(req.params.sessionId, req.params.workspaceRoot);
        if (!bound.ok) {
          return createCliHostErrorResponse(req.id, bound.code, bound.message);
        }
        const availableIds = new Set((deps.loadModelSettings().modelProfiles ?? []).map((p) => p.id));
        return createCliHostOkResponse(req.id, { session: projectSessionSummary(bound.session, availableIds) });
      }

      case "workspace.clear": {
        const existing = chatsStore.getSession(req.params.sessionId);
        if (!existing || existing.temporary) {
          return createCliHostErrorResponse(req.id, "CLI_HOST_SESSION_NOT_FOUND", `会话不存在: ${req.params.sessionId}`);
        }
        chatsStore.clearWorkspaceBinding(req.params.sessionId);
        const refreshed = chatsStore.getSession(req.params.sessionId);
        const availableIds = new Set((deps.loadModelSettings().modelProfiles ?? []).map((p) => p.id));
        return createCliHostOkResponse(req.id, { session: projectSessionSummary(refreshed ?? existing, availableIds) });
      }

      case "run.start":
        return handleRunStart(req);

      case "run.cancel": {
        const active = activeRunsById.get(req.params.runId);
        if (!active) {
          return createCliHostErrorResponse(req.id, "CLI_HOST_RUN_NOT_FOUND", `未找到活跃运行: ${req.params.runId}`);
        }
        cancelPendingApprovalsForRun(active.runId);
        active.controller.abort();
        return createCliHostOkResponse(req.id, { runId: active.runId, cancelling: true });
      }

      case "approval.resolve": {
        const resolved = answerApproval(req.params.requestId, req.params.allowed);
        if (!resolved) {
          return createCliHostErrorResponse(req.id, "CLI_HOST_APPROVAL_NOT_FOUND", `审批不存在或已结算: ${req.params.requestId}`);
        }
        return createCliHostOkResponse(req.id, { requestId: req.params.requestId, allowed: req.params.allowed });
      }
    }
  }

  async function handleLine(rawLine: string): Promise<void> {
    if (!rawLine.trim()) return;
    const parsed = parseCliHostRequestLine(rawLine);
    if (!parsed.ok) {
      if (parsed.id) {
        deps.sendFrame(createCliHostErrorResponse(parsed.id, parsed.error.code, parsed.error.message));
      } else {
        deps.sendFrame(createCliHostEvent("host.error", parsed.error));
      }
      return;
    }
    try {
      const response = await dispatchRequest(parsed.request);
      if (response) deps.sendFrame(response);
    } catch (error) {
      const failure = publicRunFailure(error);
      deps.sendFrame(
        createCliHostErrorResponse(parsed.request.id, "CLI_HOST_INTERNAL_ERROR", sanitizeErrorMessage(failure.code, "宿主处理请求失败。")),
      );
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    for (const run of [...activeRunsById.values()]) {
      cancelPendingApprovalsForRun(run.runId);
      run.controller.abort();
      run.unsubscribe?.();
      finishRunTracking(run);
    }
    sessionGrants.clear();
    unregisterApproval();
  }

  return Object.freeze({
    handleLine,
    dispose,
    activeRunCount: () => activeRunsById.size,
  });
}

export type CliHostController = ReturnType<typeof createCliHostController>;
