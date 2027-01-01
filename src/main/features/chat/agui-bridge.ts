import { openDesktopCodeReport } from "../../agent/loop/observed-code-runtime";
import { captureCodeBinding } from "../../base/status/observed-code-binding";
import { readPermissionGeneration } from "../../base/status/observed-permission-generation";
import { unavailableCodeStatus, type CodeTurnStatus } from "../../../shared/code-turn-observation";
import { RunDisplayAccumulator } from "../../../shared/run-display-accumulator";
import { parseDesktopOperatorRequest } from "../../agent/runtime/desktop-operator-request";
import type { RunPresentationIdentity } from "../../../shared/run-status";
import { activeChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import { isSideWorkspaceTool } from "../../agent/runtime/side-workspace-tools";
import { isLiveSideChatLease, isPrivateSideSession, type SideChatLease } from "../../platform/interaction/side-chat-owner";
import { randomUUID } from "node:crypto";
import { ephemeralConversations } from "../../base/storage/ephemeral-conversations";
import type { SideTerminal } from "../../../shared/side-chat";
import { queryRunStatus } from "./run-status-query";
import { publicRunFailure } from "../../../shared/run-failure";
import {readMainAttachmentGrant,type MainAttachmentGrant} from "../../memory/context/main-attachment-projection";
import type {MainDesktopMemory} from "../../agent/memory-runtime/main-desktop-memory";
import type {CommittedWorkspacePreferenceEdit} from "../../agent/memory-runtime/main-default-memory";
import * as fs from "fs";
import { app, IpcMainInvokeEvent, WebContents } from "electron";
import { getAgentRunStore } from "../../agent/loop/run-store";
import {isWorkCodeMode} from "../../agent/loop/run-continuity";
import type {InterruptedRunSummary} from "../../../shared/run-recovery";
import {resolveWorkCodeContinuationIntent} from "./work-code-continuation-intent";
import {classifyExplicitMemoryCommand} from "../../memory/policy/explicit-command";
import {materializeTranscript} from "../../agent/loop/conversation-transcript-context";
import {activeRecoveryUser,recoveryEvidenceFromCanonicalRows} from "./work-code-continuation";
import { IPC } from "../../../shared/ipc-channels";
import { createIpcScope, type IpcScope } from "../../base/ipc/ipc-scope";
import { Subscription } from "rxjs";
import { AgentRuntimeError } from "../../model/errors/agent-runtime-error";
import {
  FireflyAgent,
  type AgentExecutionMode,
  type FireflyRunOptions,
  type FireflyRunResult,
} from "../../agent/runtime/firefly-agent";
import { RunSettlementGate } from "../../conversation/transcript/run-settlement";
import { toastEvents } from "../../platform/interaction/toast-events";
import type { AguiRunAck, FireflyRunTerminalResult } from "../../../shared/run-terminal";
import { indexConversationTurn } from "../../agent/tools/history-tools";
import type { RelationshipChannel } from "../../knowledge/relationship/relationship-log";
import { createThinkFilter, type ThinkStreamFilter, type ThinkFilterMode } from "../../model/text/think-filter";
import { ChatTimeStreamPrefixFilter } from "../../model/text/chat-time-stream-filter";
import { runLearnPostTurnHook } from "../../knowledge/workspace/progress/learn-post-turn";
import { openKnowledgeWorkspace } from "../../knowledge/workspace/knowledge-workspace";
import { getAdapterForConfig } from "../../model/providers";
import { perf } from "../../base/logging/perf-trace";
import type { PendingTurnLifecycle } from "../plugins/host/pending-turn-lifecycle";
import * as chatsStore from "../sessions/chats-store";
import { createRunAdjustmentPoller } from "../../agent/runtime/pending-adjustment";
import { broadcastChatsChanged } from "../sessions/chats-ipc";
import type { ConversationMode, PendingChatAttachment } from "../../../shared/chat-types";
import { canonicalTurnProof, prepareTranscriptDispatch, type TranscriptRewindRequest } from "../../conversation/transcript/conversation-transcript-coordinator";
import { isWorkReadScopeCurrent } from "../sessions/work-read-scope";
import { evaluateWorkFileEvidence } from "../sessions/work-file-evidence";
import { getConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createTranscriptSink, readTranscriptSinkBinding, type TranscriptSink } from "../../agent/loop/transcript-sink";
import { controlledSettlement } from "../../agent/runtime/controlled-responses";
import {
  requestUserClarification,
  cancelPendingChoicesForRun,
  type ChoiceCardData,
  type ChoiceSettlement,
} from "../../platform/interaction/user-choice";
import { cancelPendingApprovalsForRun, getCurrentLevel } from "../../platform/permission/permission";
import { policyFor } from "../../platform/permission/permission-policy";
import { cancelPendingQuizzesForRun, takeQuizEvidenceForRun } from "../../agent/runtime/pop-quiz";
import { capturePlanningDispatchIntent, samePlanningDispatchIntent, assertPlanForRun, assertPlanTarget, approvePlan, exitPlanMode, getApprovedPlan, getPlanState, getPlanReview, moveToReview, recordPlanPreview, supplementPlan } from "../../agent/tools/plan-mode";
import { buildPlanReviewCard, buildPlanSupplementCard } from "../../agent/loop/plan-tools";
import type { AskUserAnswer } from "../../../shared/ask-clarification";
import type { PluginPromptMode, PluginTurnCompletedEvent } from "../../../shared/plugin-host-events";
import { runWithUsageAttribution } from "../../base/storage/usage-attribution";
// 桌面运行的输入、归属与结算都在 Main 内维护。
import type { AguiRunInput, BuildOptionsFn, MainBuildOptionsContext } from "../../agent/runtime/run-input-types";
import { matchesEditWorkspace, prepareTaskTurnEdit, recoverTaskTurnEditBeforeRun, WORK_CODE_TURN_EDIT_DENIED } from "./work-code-turn-edit";
import { sessionRunOwners as runsByConversation } from "./session-run-owners";
import { WORK_CODE_TURN_EDIT_NO_PROOF } from "../../../shared/work-code-turn-edit";
import type { WorkspaceTurnAttempt } from "../sessions/workspace-binding-owner";
import type { CodeWritePilot } from "../sessions/code-write-pilot";
import { isCodePilotLocalModel } from "../../agent/runtime/code-write-pilot-run";
export type { AguiRunInput, BuildOptionsFn, MainBuildOptionsContext };

export interface RunFinishedEffects {
  sticker?: string | null;
}
interface FinishedRunIdentity {
  conversationId: string;
  runId?: string;
  modelProfileId?: string;
}
interface FinishedRunContext extends FinishedRunIdentity {
  source: PluginTurnCompletedEvent["source"];
  mode: PluginPromptMode;
  channel?: string;
}
export type OnRunFinishedFn = (
  result: FireflyRunResult,
  latestUserText: string,
  context: FinishedRunContext,
) => Promise<void | RunFinishedEffects> | void | RunFinishedEffects;
export type GetChatWindowFn = () => { webContents: WebContents; isDestroyed(): boolean } | null;
export interface AguiConversationLifecycle {
  onUserMessage(): void;
  onConversationStarted(): void;
  onConversationEnded(): void;
  onConversationRunEnded?(conversationId: string, runId: string): void;
}

// The prefix is exclusively issued by Main. It denies ordinary ingress, never grants authority.
const isSideRunId = (id: string): boolean => id.startsWith("side-run-");
const runsById = new Map<string, {
  subscription: Subscription;
  endLifecycle: () => void;
  abortController: AbortController;
  cancel: () => void;
}>();
let takeoverWaitMs = 5_000;
let optionBuilder: BuildOptionsFn | null = null;
let resolveChatWindow: GetChatWindowFn = () => null;

export function resolveTranscriptContextSource(
  value = fireflyEnvironment(process.env, "FIREFLY_TRANSCRIPT_CONTEXT_SOURCE"),
): "transcript" | "renderer" {
  if (value === "renderer") return "renderer";
  return "transcript";
}

export function hasActiveConversationRun(sessionId?: string): boolean {
  return sessionId === undefined ? runsByConversation.size > 0 : runsByConversation.has(sessionId);
}

export function isActiveConversationRun(sessionId: string, runId: string): boolean {
  if (isPrivateSideSession(sessionId) || isSideRunId(runId)) return false;
  const entry = runsById.get(runId);
  return runsByConversation.get(sessionId)?.runId === runId && !!entry && !entry.abortController.signal.aborted;
}

/** 运行仍在进行（未中止）时返回它所属的会话 id；已结束、已取消、被接管或不经本桥的运行返回 undefined。 */
export function findActiveConversationForRun(runId: string): string | undefined {
  if (isSideRunId(runId)) return undefined;
  const entry = runsById.get(runId);
  if (!entry || entry.abortController.signal.aborted) return undefined;
  for (const [sessionId, active] of runsByConversation) if (active.runId === runId) return sessionId;
  return undefined;
}

export function __hasActiveRunForTest(runId: string): boolean {
  return runsById.has(runId);
}

export function __getSessionActiveRunForTest(sessionId: string): string | undefined {
  return runsByConversation.get(sessionId)?.runId;
}

export function __setTakeoverSettleTimeoutForTest(ms: number): void {
  takeoverWaitMs = ms;
}

export function __releaseSessionGuardForTest(sessionId: string, runId: string): void {
  releaseSessionGuardEntry(sessionId, runId);
}

function releaseSessionGuardEntry(sessionId: string, runId: string, resolveSettled?: () => void): void {
  const owner = runsByConversation.get(sessionId);
  if (owner?.runId === runId) {
    runsByConversation.delete(sessionId);
    owner.endLocalCodeReview?.();
  }
  resolveSettled?.();
}

function extractTerminalFromRunFinished(baseEvent: unknown): FireflyRunTerminalResult {
  const candidate = (baseEvent as { result?: unknown })?.result;
  if (candidate && typeof candidate === "object" && "status" in candidate
      && typeof (candidate as { status: unknown }).status === "string") {
    const kind = (candidate as { status: string }).status;
    switch (kind) {
      case "success":
      case "cancelled":
      case "timeout":
      case "runtime_error": {
        const detail = (candidate as { reason?: unknown }).reason;
        const uncertainty = (candidate as { externalEffectsMayContinue?: unknown }).externalEffectsMayContinue;
        const normalized: FireflyRunTerminalResult = {
          status: kind,
          externalEffectsMayContinue: typeof uncertainty === "boolean" ? uncertainty : kind !== "success",
        };
        if (typeof detail === "string") normalized.reason = detail;
        return normalized;
      }
    }
  }
  return { status: "success", externalEffectsMayContinue: false };
}

function startPlanReviewFlow(params: {
  sessionId: string;
  threadId: string;
  runId: string;
  authority?:import("../../tooling/registry/tool-context").WorkspaceRunAuthority|null;
  send: (event: unknown) => void;
}): void {
  const conversation = params.sessionId;
  const thread = params.threadId;
  const execution = params.runId;
  const deliver = params.send;
  const sendPlanCard = (card: ChoiceCardData): void => {
    deliver({
      type: "CUSTOM", name: "firefly.choice",
      value: { ...card, sessionId: conversation },
      threadId: thread, runId: execution,
    });
  };
  const sendPlanDismiss = (closed: ChoiceSettlement): void => {
    deliver({
      type: "CUSTOM", name: "firefly.choice.dismiss", value: closed,
      threadId: thread, runId: execution,
    });
  };

  // 审批在终态之后独立运行，卡片仍沿用该轮身份；每个卡片只批准它已展示的版本。
  try{assertPlanForRun(conversation,params.authority);}catch{return;}
  if (!moveToReview(conversation)) return;
  const review = getPlanReview(conversation);
  if (!review) return;
  const documentPath = review.planPath;
  const ended = () => toastEvents.publishPlanReviewEnded({ sessionId: conversation, runId: execution });
  void (async () => {
    logger.info(LogTag.AgUiBridge, "plan: run finished with write_plan, entering PLAN_REVIEW");
    for (let revision = 1; getPlanReview(conversation) === review; revision++) {
      assertPlanTarget(conversation,documentPath);
      const documentText = await fs.promises.readFile(documentPath, "utf8");
      assertPlanTarget(conversation,documentPath);
      const preview = recordPlanPreview(conversation, review, documentText);
      if (!preview) return;
      deliver({
        type: "CUSTOM", name: "firefly.plan.review",
        value: { planPath: documentPath, planContent: preview.content, sessionId: conversation },
        threadId: thread, runId: execution,
      });
      toastEvents.publishPlanReview({ sessionId: conversation, runId: execution });
      const reviewReply = await requestUserClarification(
        buildPlanReviewCard(documentPath), sendPlanCard, sendPlanDismiss, { runId: execution, revision },
      ) as AskUserAnswer;
      const selected = reviewReply.answers.find((field) => field.field === "plan_decision");
      if (selected?.selectedValues?.includes("approve")) {
        if (getPlanReview(conversation) !== review) return;
        assertPlanTarget(conversation,documentPath);
        const latest = await fs.promises.readFile(documentPath, "utf8");
        assertPlanTarget(conversation,documentPath);
        if (!approvePlan(conversation, preview, latest)) continue;
        logger.info(LogTag.AgUiBridge, "plan: reviewed version approved, entering EXECUTING");
        deliver({
          type: "CUSTOM", name: "firefly.plan.approved",
          value: { planPath: documentPath, sessionId: conversation },
          threadId: thread, runId: execution,
        });
        toastEvents.publishPlanApproved({ sessionId: conversation, runId: execution });
        return;
      }
      if (!supplementPlan(conversation, review)) return;
      ended();
      if (!selected?.selectedValues?.includes("supplement")) return;
      const detailsReply = await requestUserClarification(
        buildPlanSupplementCard(), sendPlanCard, sendPlanDismiss, { runId: execution, revision: revision + 1 },
      ) as AskUserAnswer;
      const details = detailsReply.answers.find((field) => field.field === "plan_supplement")?.customText?.trim();
      if (details) deliver({
        type: "CUSTOM", name: "firefly.plan.supplement",
        value: { sessionId: conversation, text: details },
        threadId: thread, runId: execution,
      });
      return;
    }
  })().catch((failure) => {
    console.warn("[AgUiBridge][Plan] review flow failed:", failure);
  }).finally(() => {
    if (supplementPlan(conversation, review)) ended();
  });
}

import { fireflyEnvironment } from "../../../shared/firefly-environment";
import { logger, LogTag } from "../../base/logging/logger";

/** Streaming checkpoints rewrite the whole session file synchronously on Main; tool results still save at once. */
const RUN_CHECKPOINT_THROTTLE_MS = 1000;

export interface AguiTtsAutoReadHook {
  startAutoReadRun(params: {
    ownerId: number;
    sessionId: string;
    runId: string;
    mode: ConversationMode;
  }): boolean;
  pushAutoReadDelta(runId: string, delta: string): void;
  finishAutoReadRun(runId: string): Promise<void> | void;
  abortAutoReadRun(runId: string): void;
}

/** Main-only admission; never accepted as an IPC payload or inferred from a renderer flag. */
export interface SideAguiRunRequest {
  readonly lease: SideChatLease;
  readonly userTurnId: string;
  readonly assistantTurnId: string;
  readonly signal: AbortSignal;
  onPacket(packet: { type: string; runId: string; delta?: string }): void;
  onSettled(outcome: { runId: string; status: SideTerminal; saved: boolean }): void;
}
export interface SideAguiIngress {
  startSide(invocation: IpcMainInvokeEvent, pageTargetKey: string, request: SideAguiRunRequest): Promise<AguiRunAck>;
}

export function registerAgUiIpc(
  buildOptions: BuildOptionsFn,
  onRunFinished: OnRunFinishedFn,
  getChatWindow: GetChatWindowFn,
  lifecycle?: AguiConversationLifecycle,
  ipcOption?: IpcScope,
  pendingTurns?: PendingTurnLifecycle,
  memory?:Pick<MainDesktopMemory,"authorizeRun"> & {
    afterTranscript(id:string,input:Parameters<MainDesktopMemory["afterTranscript"]>[1],edit?:CommittedWorkspacePreferenceEdit):Promise<void>;
    authorizeSideRun?:(lease:SideChatLease)=>ReturnType<MainDesktopMemory["authorizeRun"]>;
    readonly usesCanonicalUserContent?:boolean;
    readonly retiresLegacyHistoryIndex?:boolean;
    canSkipEmptyHistoryBackfill?(id:string,userTurnId:string,authorization?:object):boolean;
    canClassifyContinuation?(id:string,userTurnId:string,text:string,authorization:object):boolean;
    // 成功后的记忆处理独立执行，不把失败带回聊天。
    onTurnSucceeded?:(input:{sessionId:string;runId:string;localSettlement?:FireflyRunResult["localSettlement"]})=>Promise<void>;
    prepareAttachmentGrant?:(event:Electron.IpcMainInvokeEvent,sessionId:string,input:{userTurnId:string;authorization?:object})=>Promise<MainAttachmentGrant|undefined>;
  },
  ttsAutoRead?: AguiTtsAutoReadHook,
  codeWritePilot?: CodeWritePilot,
): SideAguiIngress {
  const routes = ipcOption ?? createIpcScope();
  optionBuilder = buildOptions;
  resolveChatWindow = getChatWindow;

  const mainOwnedRuns = new Set<string>();
  const semanticPreparations=new Map<string,{origin:WebContents;frame:IpcMainInvokeEvent["senderFrame"];sessionId:string;cancel:()=>void}>();
  if (pendingTurns) {
    routes.on(IPC.AGUI_RUN_PERSISTED, (_notice, data: unknown) => {
      const confirmation = data as { runId?: unknown; finalMessageId?: unknown };
      if (typeof confirmation?.runId !== "string" || !confirmation.runId) return;
      if (mainOwnedRuns.has(confirmation.runId) || isSideRunId(confirmation.runId)) return;
      pendingTurns.confirmPersistence(confirmation.runId, {
        ...(typeof confirmation.finalMessageId === "string" && confirmation.finalMessageId
          ? { finalMessageId: confirmation.finalMessageId } : {}),
      });
    });
  }

  routes.handle(IPC.AGENT_RUN_GET_INTERRUPTED, (notice, id: unknown):InterruptedRunSummary|null => {
    if (typeof id !== "string" || !id || isPrivateSideSession(id)) return null;
    const store=getAgentRunStore(app.getPath("userData"));
    const mode=chatsStore.getSessionKind(id)?.mode;
    const target=activeChatTargetRegistry.getActive(),window=resolveChatWindow();
    if(isWorkCodeMode(mode)&&!runsByConversation.has(id)&&window&&!window.isDestroyed() && window.webContents===notice.sender
      && !!notice.senderFrame && notice.senderFrame===notice.sender.mainFrame && target?.sessionId===id && target.mode===mode && target.webContentsId===notice.sender.id && readPermissionGeneration()){
      const checkpoint=store.getLatestWorkCodeRecovery(id,mode),scope=chatsStore.captureWorkspaceBindingForAccess(id);
      if(checkpoint?.recoveryReason&&checkpoint.request.workspaceBindingId&&checkpoint.request.workspaceRoot
        &&checkpoint.request.canonicalIncarnation===getConversationTranscriptStore(app.getPath("userData")).workspaceSessionIncarnation(id,false)&&scope?.matchesRecoveryBinding(checkpoint.request.workspaceBindingId,checkpoint.request.workspaceRoot))
        return {kind:"work_code",mode,reason:checkpoint.recoveryReason,runId:checkpoint.runId,rounds:checkpoint.rounds,todoCount:checkpoint.state.todoItems.length,updatedAt:checkpoint.updatedAt};
    }
    const checkpoint=store.getLatestInterrupted(id);
    return checkpoint&&(checkpoint.foregroundDesktopObserved||typeof checkpoint.foregroundDesktopGoal==="string") ? {kind:"desktop",desktopMode:checkpoint.request.mode,
      runId:checkpoint.runId,rounds:checkpoint.rounds,todoCount:checkpoint.state.todoItems.length,updatedAt:checkpoint.updatedAt}:null;
  });

  routes.handle(IPC.AGUI_RUN_STATUS, (invocation: IpcMainInvokeEvent, payload: unknown) => queryRunStatus(invocation, payload, {
    window: resolveChatWindow(), target: activeChatTargetRegistry.getActive(),
    getSession: chatsStore.getSession, getStatus: chatsStore.getRunStatus,
  }));

  const finishTurn = onRunFinished;
  const startRun = async (invocation: IpcMainInvokeEvent, payload: unknown, side?: SideAguiRunRequest): Promise<AguiRunAck> => perf.withTurn(async (telemetry) => {
    const activeLifecycle = side ? undefined : lifecycle;
    const activePendingTurns = side ? undefined : pendingTurns;
    const requestedSessionId = (payload as AguiRunInput)?.sessionId;
    if (!side && isPrivateSideSession(requestedSessionId)) throw Error(`AGUI_RUN 会话不存在: ${requestedSessionId}`);
    if (side && (!isLiveSideChatLease(side.lease) || side.signal.aborted ||
        requestedSessionId !== side.lease.sessionId || !memory?.authorizeSideRun)) throw Error("SIDE_CHAT_UNAVAILABLE");
    if (!optionBuilder || !finishTurn) throw new Error("AG-UI 桥未初始化");
    const suppliedMode = (payload as AguiRunInput)?.mode;
    if (suppliedMode !== undefined && suppliedMode !== "chat" && suppliedMode !== "work" && suppliedMode !== "code") {
      throw new Error("INVALID_CONVERSATION_MODE");
    }
    activeLifecycle?.onUserMessage();
    activeLifecycle?.onConversationStarted();
    const request = payload as AguiRunInput;
    const origin = invocation.sender;
    const executionId = side ? `side-run-${randomUUID()}` : `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    telemetry.beginTurn(`desktop:${executionId}`);
    const beganAt = Date.now();
    let isControlled = false;

    const runRecipients = (): WebContents[] => {
      const recipients: WebContents[] = [];
      if (side) return recipients;
      if (!origin.isDestroyed()) recipients.push(origin);
      const companion = resolveChatWindow();
      if (companion && !companion.isDestroyed() && companion.webContents !== origin) {
        recipients.push(companion.webContents);
      }
      return recipients;
    };
    let display: RunDisplayAccumulator | undefined;
    let selectCodeReport: (()=>ReturnType<typeof openDesktopCodeReport>|undefined)|undefined;
    let codeReport:ReturnType<typeof openDesktopCodeReport>|undefined, codeTurn=false, realCodeEnd=false;
    const codeFacts = ():CodeTurnStatus|undefined => codeTurn
      ? (realCodeEnd ? codeReport?.display() : undefined) ?? unavailableCodeStatus() : undefined;
    let recordDisplayProgress: ((event: unknown) => void) | undefined;
    let deferredRecoveryTerminalNotification: (()=>void) | undefined;
    const emit = (packet: unknown): void => {
      let stamped = packet && typeof packet === "object"
        ? { ...(packet as Record<string, unknown>), runId: side ? executionId : (packet as { runId?: unknown }).runId ?? executionId }
        : packet;
      if (stamped && typeof stamped === "object") {
        // Only Main may add host status, and only to its registered terminal. Never forward a supplier-provided field.
        let frame=stamped as Record<string,unknown>;
        if (typeof frame.type === "string" && frame.type.startsWith("REASONING_")) {
          if (frame.type !== "REASONING_MESSAGE_START" && frame.type !== "REASONING_MESSAGE_END") return;
          // Reasoning is private continuation; only Main-run lifecycle identity crosses to display or IPC.
          frame = { type: frame.type, runId: executionId, threadId: threadKey, messageId: frame.messageId,
            ...(frame.type === "REASONING_MESSAGE_START" ? { role: frame.role === "reasoning" ? "reasoning" : "assistant" } : {}) };
          stamped = frame;
        }
        if(Object.hasOwn(frame,"observedCode"))delete frame.observedCode;
        // In particular, loss of observation must never fall back to publishing a plan-success event.
        if(codeTurn && frame.type==="CUSTOM" && frame.name==="firefly.plan.completed")return;
        if(frame.type==="RUN_FINISHED" && frame.runId===executionId && codeTurn){
          frame.observedCode={runId:executionId,sessionId:conversationId,assistantTurnId:request.assistantTurnId,observation:codeFacts()};
        }
        // The private F0 display is text-only. Keep protocol-native events in their
        // existing execution/transcript path, but never retain hidden reasoning, tool
        // metadata or arbitrary process/custom data in the temporary display message.
        if (!side || frame.type === "RUN_STARTED" || frame.type === "TEXT_MESSAGE_START"
            || frame.type === "TEXT_MESSAGE_CONTENT" || frame.type === "TEXT_MESSAGE_END"
            || frame.type === "RUN_FINISHED" || frame.type === "RUN_ERROR") {
          display?.accept(frame);
          recordDisplayProgress?.(frame);
        }
      }
      if (side) {
        const frame = stamped as { type?: unknown; delta?: unknown } | null;
        if (!side.signal.aborted && isLiveSideChatLease(side.lease) && !gate.isSettled() &&
            frame && (frame.type === "RUN_STARTED" || frame.type === "TEXT_MESSAGE_START" ||
            frame.type === "TEXT_MESSAGE_CONTENT" || frame.type === "TEXT_MESSAGE_END")) {
          // A private, allowlisted projection only; no provider metadata, reasoning, tools or internal session identity.
          try { side.onPacket({ type: frame.type, runId: executionId,
            ...(frame.type === "TEXT_MESSAGE_CONTENT" && typeof frame.delta === "string" ? { delta: frame.delta } : {}) }); }
          catch { cancelRun(); }
        }
        return;
      }
      const forward = ():void => {
        for (const recipient of runRecipients()) {
          try {
            if (isControlled && (packet as { type?: string })?.type === "TEXT_MESSAGE_START") {
              recipient.send(IPC.AGUI_EVENT, {
                type: "CUSTOM", name: "firefly.sResponse", value: { pending: true }, runId: executionId,
              });
            }
            recipient.send(IPC.AGUI_EVENT, stamped);
          } catch (failure) {
            console.error("[AgUiBridge] send 失败:", (failure instanceof Error ? failure.message : String(failure)), "事件类型=", (packet as { type?: string })?.type);
          }
        }
      };
      // Main freezes the already accepted terminal display, then releases the actual session
      // lease. Publishing a resumable terminal sooner makes an immediate renderer lookup
      // incorrectly look like a non-resumable failure while this very run is still settling.
      const kind=(stamped as {type?:unknown}|null)?.type;
      if(continuationAdmitted&&typeof conversationId==="string"&&(kind==="RUN_ERROR"||kind==="RUN_FINISHED")&&runsByConversation.get(conversationId)?.runId===executionId
        &&continuationStore().getLatestWorkCodeRecovery(conversationId,conversationMode)?.runId===executionId){
        deferredRecoveryTerminalNotification=forward;
        return;
      }
      forward();
    };
    const conversationId = request.sessionId;
    if (!conversationId) {
      activeLifecycle?.onConversationEnded();
      throw new Error("AGUI_RUN 缺少 sessionId");
    }
    let storedSession = chatsStore.getSession(conversationId);
    if (!storedSession) {
      activeLifecycle?.onConversationEnded();
      throw new Error(`AGUI_RUN 会话不存在: ${conversationId}`);
    }
    const transcriptStore = getConversationTranscriptStore(app.getPath("userData"));
    let mustUseTranscript = false;
    const conversationMode = storedSession.mode ?? (storedSession.purpose === "proactive-chat" ? "chat" : "work");
    const directUser=storedSession.messages.find(row=>row.id===request.userTurnId&&row.role==="user");
    const planIntent=storedSession.messages.find(row=>row.id===request.userTurnId&&row.role==="user"&&row.planIntent)?.planIntent;
    const planningOnly=!!planIntent||!!storedSession.pendingDispatch?.planIntent;
    // One original Main cell owns desktop Work/Code preparation and post-turn Learn.
    // Legacy is undefined; isolated denial must never re-sign a newer grant or a history projection.
    let workspaceSelectionRequired=false;
    const originScope=conversationMode!=="chat"?chatsStore.captureWorkspaceBindingForAccess(conversationId,()=>{
      const window=resolveChatWindow();
      return !!window&&!window.isDestroyed()&&!origin.isDestroyed()&&window.webContents===origin
        &&!!invocation.senderFrame&&invocation.senderFrame===origin.mainFrame
        &&chatsStore.getSessionKind(conversationId)?.mode===conversationMode
        &&(request.workspaceBindingSessionId===undefined||request.workspaceBindingSessionId===conversationId);
    }, mode=>{workspaceSelectionRequired=!side && mode===conversationMode;}):undefined;
    if(originScope===null&&workspaceSelectionRequired&&!side&&!planningOnly&&!request.resumeFromRunId&&!request.takeoverFromRunId
      &&!request.channel&&!request.promptChannel&&!request.promptSource&&!request.transcriptRewind&&!request.workCodeTurnEdit
      &&request.workspaceBindingSessionId===undefined&&request.userTurnId&&request.assistantTurnId&&!runsByConversation.has(conversationId)
      &&![...semanticPreparations.values()].some(p=>p.sessionId===conversationId)){
      const target=activeChatTargetRegistry.getActive(),win=resolveChatWindow();
      if(win&&!win.isDestroyed()&&!origin.isDestroyed()&&win.webContents===origin&&invocation.senderFrame===origin.mainFrame
        &&!!invocation.senderFrame&&target?.webContentsId===origin.id&&target.sessionId===conversationId&&target.mode===conversationMode)
        chatsStore.rememberUnadmittedWorkspaceTurn(conversationId,request.userTurnId,request.assistantTurnId);
    }
    if(originScope===null){
      activeLifecycle?.onConversationEnded();
      const reason=planningOnly?"PLAN_REQUEST_NEEDS_CONFIRMATION":request.resumeFromRunId?"AGENT_RUN_RECOVERY_WORKSPACE_MISMATCH"
        :workspaceSelectionRequired?"WORKSPACE_SELECTION_REQUIRED":"WORKSPACE_AUTHORITY_REVOKED";
      throw Error(reason);
    }
    // Any later dispatch of the same placeholder invalidates the old "never admitted" proof.
    if(originScope&&request.assistantTurnId)chatsStore.forgetUnadmittedWorkspaceTurn(conversationId,request.assistantTurnId);
    const continuationStore=()=>getAgentRunStore(app.getPath("userData"));
    // Ordinary recovery is a decision of Main on this exact fresh, authenticated user turn.
    const pending=storedSession.pendingDispatch?.messageId===request.userTurnId?storedSession.pendingDispatch:undefined;
    const requestedCheckpoint=typeof request.resumeFromRunId==="string"?continuationStore().get(request.resumeFromRunId):null;
    const desktopResume=!!(requestedCheckpoint?.foregroundDesktopObserved||typeof requestedCheckpoint?.foregroundDesktopGoal==="string");
    let ordinaryResume=false,conversationOnly=false;
    let explicitContinuationText:string|undefined;
    const originalTarget=activeChatTargetRegistry.getActive(),originalWindow=resolveChatWindow(),originalFrame=invocation.senderFrame;
    const recoveryEpoch=activeChatTargetRegistry.captureActiveSignal(),permissionGeneration=readPermissionGeneration();
    const nativeOwnerCurrent=()=>!!originScope&&originScope.directoryCurrent()&&!!originalWindow&&!originalWindow.isDestroyed()&&resolveChatWindow()===originalWindow
      &&originalWindow.webContents===origin&&!origin.isDestroyed()&&!!originalFrame&&origin.mainFrame===originalFrame
      &&!!originalTarget&&originalTarget.sessionId===conversationId&&originalTarget.mode===conversationMode&&originalTarget.webContentsId===origin.id
      &&!!recoveryEpoch&&!recoveryEpoch.aborted&&!!permissionGeneration&&readPermissionGeneration()===permissionGeneration
      &&chatsStore.getSessionKind(conversationId)?.mode===conversationMode;
    const pilotToken = conversationMode === "code" ? codeWritePilot?.tokenForSession(conversationId) : undefined;
    const assertPlanningDispatch=()=>{
      if(!planningOnly)return;
      const snapshot=chatsStore.getSession(conversationId), claim=snapshot?.pendingDispatch;
      const source=snapshot?.messages.find(row=>row.id===request.userTurnId&&row.role==="user");
      const binding=originScope===undefined?chatsStore.getWorkspaceBinding(conversationId):originScope.directoryCurrent()?originScope.binding:undefined;
      const trusted=!!originalWindow&&!originalWindow.isDestroyed()&&resolveChatWindow()===originalWindow
        &&originalWindow.webContents===origin&&!origin.isDestroyed()&&!!originalFrame&&origin.mainFrame===originalFrame
        &&originalTarget?.sessionId===conversationId&&originalTarget.mode==="code"&&originalTarget.webContentsId===origin.id
        &&!!recoveryEpoch&&!recoveryEpoch.aborted&&snapshot?.mode==="code"&&!snapshot.temporary&&!snapshot.purpose;
      if(!trusted||side||pilotToken||!request.userTurnId||!request.assistantTurnId||claim?.messageId!==request.userTurnId
        ||snapshot?.messages.filter(row=>row.id===request.userTurnId).length!==1
        ||claim.recoveryDisposition||claim.resumeFromRunId||request.resumeFromRunId||request.takeoverFromRunId||request.workCodeTurnEdit||request.transcriptRewind
        ||request.workspaceBindingSessionId!==undefined||request.channel||request.promptSource||request.promptChannel
        ||source?.content!==directUser?.content||!samePlanningDispatchIntent(planIntent,source?.planIntent)
        ||!samePlanningDispatchIntent(planIntent,claim.planIntent)
        ||!samePlanningDispatchIntent(planIntent,capturePlanningDispatchIntent(conversationId,binding,originScope)))
        throw Error("PLAN_REQUEST_NEEDS_CONFIRMATION");
    };
    const desktopDirect=!!directUser&&parseDesktopOperatorRequest(directUser.content)!==undefined;
    const eligibleIngress=!planningOnly&&isWorkCodeMode(conversationMode)&&!side&&!desktopResume&&!desktopDirect&&!pilotToken
      &&!request.channel&&!request.promptSource&&!request.promptChannel&&!request.takeoverFromRunId&&!request.workCodeTurnEdit&&!request.transcriptRewind
      &&request.workspaceBindingSessionId===undefined&&!storedSession.temporary&&!storedSession.purpose
      &&!!request.userTurnId&&!!request.assistantTurnId&&!!directUser&&nativeOwnerCurrent();
    const latest=eligibleIngress?continuationStore().getLatestWorkCodeRecovery(conversationId,conversationMode):null;
    const interruptedCandidate=latest?.recoveryReason&&latest.request.workspaceBindingId&&latest.request.workspaceRoot
      &&latest.request.canonicalIncarnation===transcriptStore.workspaceSessionIncarnation(conversationId,false)
      &&originScope?.matchesRecoveryBinding(latest.request.workspaceBindingId,latest.request.workspaceRoot)?latest:null;
    const management=!!interruptedCandidate&&!!directUser&&!!classifyExplicitMemoryCommand(directUser.content);
    const semanticCandidate=management?null:interruptedCandidate;
    // Explicit memory management remains the existing F1 transaction/reply, not a new task or classifier request.
    if(management&&interruptedCandidate)conversationOnly=true;
    const modelSelectionRevision=semanticCandidate?chatsStore.getSessionModelSelectionRevision(conversationId):undefined;
    const semanticProfile=storedSession.modelProfileId;
    const oldApprovedPlan=semanticCandidate&&conversationMode==="code"?getApprovedPlan(conversationId):undefined;
    const resumeCurrent=()=>{
      const candidate=continuationStore().getLatestWorkCodeRecovery(conversationId,conversationMode);
      const sourceRunId=semanticCandidate?.runId??request.resumeFromRunId;
      if(!candidate||candidate.runId!==sourceRunId||!candidate.request.workspaceBindingId||!candidate.request.workspaceRoot
        ||candidate.request.canonicalIncarnation!==transcriptStore.workspaceSessionIncarnation(conversationId,false))throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
      if(!originScope?.matchesRecoveryBinding(candidate.request.workspaceBindingId,candidate.request.workspaceRoot))throw Error("AGENT_RUN_RECOVERY_WORKSPACE_MISMATCH");
      return candidate;
    };
    try{
      if(planningOnly){
        assertPlanningDispatch();
        if(pending?.planningStarted||runsByConversation.has(conversationId))throw Error("PLAN_REQUEST_NEEDS_CONFIRMATION");
      }
      // Only the already-existing foreground desktop continuation accepts renderer source IDs.
      if(request.resumeFromRunId&&!desktopResume||pending?.recoveryDisposition||pending?.resumeFromRunId&&pending.resumeFromRunId!==request.resumeFromRunId)
        throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
      if(semanticCandidate){
        if(!pending||!nativeOwnerCurrent())throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
        if(runsByConversation.has(conversationId))throw Error("AGENT_RUN_RECOVERY_BUSY");
      }
    }catch(error){activeLifecycle?.onConversationEnded();throw error;}
    // Sample the original native Code selection before *any* asynchronous preparation. A new
    // binding at the same path must never supply proof for the already-started turn.
    const initialCode=(()=>{
      // The isolated origin is already the original Main-owned cell. The
      // historical session projection is never a grant, nor a replacement.
      const frame=invocation.senderFrame;
      if(conversationMode!=="code" || pilotToken || !request.assistantTurnId || !request.userTurnId
        || request.resumeFromRunId || request.takeoverFromRunId || request.workCodeTurnEdit || request.transcriptRewind
        || request.workspaceBindingSessionId!==undefined || origin.isDestroyed() || !frame || frame!==origin.mainFrame)return;
      const readBinding=()=>originScope===undefined?chatsStore.getWorkspaceBinding(conversationId)
        :originScope.directoryCurrent()?originScope.binding:undefined;
      const saved=readBinding();
      if(!saved?.bindingId)return;
      const target=activeChatTargetRegistry.getActive(),window=resolveChatWindow(),grant=readPermissionGeneration();
      if(!window || window.isDestroyed() || window.webContents!==origin || target?.mode!=="code"
        || target.sessionId!==conversationId || target.webContentsId!==origin.id || !grant)return;
      const epoch=activeChatTargetRegistry.captureActiveSignal();
      if(!epoch || epoch.aborted)return;
      const unchanged=()=>!epoch.aborted && !origin.isDestroyed() && origin.mainFrame===frame;
      const proof=captureCodeBinding({root:saved.workspaceRoot,readBinding,
        readGrant:readPermissionGeneration,active:unchanged,visible:unchanged});
      return proof && proof.bindingId===saved.bindingId ? {proof,root:saved.workspaceRoot,grant} : undefined;
    })();
    const taskEdit = request.workCodeTurnEdit;
    const selectedTarget = taskEdit ? activeChatTargetRegistry.getActive() : null;
    let editProjection: ReturnType<typeof prepareTaskTurnEdit> | undefined;
    let editProjected = false;
    const originalEditProof=taskEdit?originScope?.latestTurn():undefined;
    let turnAttempt:WorkspaceTurnAttempt|undefined;
    let canonicalUserEntryId:string|undefined,canonicalAssistantEntryId:string|undefined;
    let canonicalUserRevision:number|undefined;
    const assertEditTarget = () => {
      const target = activeChatTargetRegistry.getActive();
      const window = resolveChatWindow();
      const latest = chatsStore.getSession(conversationId);
      if (!taskEdit || !latest || !selectedTarget || !target || !window || window.isDestroyed() || origin.isDestroyed()
          || window.webContents !== origin || !invocation.senderFrame || invocation.senderFrame !== origin.mainFrame
          || selectedTarget.sessionId !== conversationId || target.sessionId !== conversationId
          || selectedTarget.rendererTargetId !== target.rendererTargetId || target.webContentsId !== origin.id
          || target.mode !== conversationMode || latest.mode !== conversationMode
          || !matchesEditWorkspace(latest, taskEdit) || getPlanState(conversationId) !== "NORMAL") {
        throw Error(WORK_CODE_TURN_EDIT_DENIED);
      }
      return latest;
    };
    try {
      if (taskEdit) {
        editProjection = prepareTaskTurnEdit(assertEditTarget(), request, beganAt);
        if(originScope!==undefined&&(!originalEditProof||originalEditProof.runId!==editProjection.previousRunId
          ||originalEditProof.userTurnId!==request.userTurnId||originalEditProof.assistantTurnId!==taskEdit.previousAssistantTurnId))
          throw Error(WORK_CODE_TURN_EDIT_NO_PROOF);
      }
      else if (conversationMode !== "chat" && request.transcriptRewind) throw Error(WORK_CODE_TURN_EDIT_DENIED);
    } catch (failure) {
      activeLifecycle?.onConversationEnded();
      throw failure;
    }
    const userRecord = request.userTurnId
      ? storedSession.messages.find((entry) => entry.id === request.userTurnId && entry.role === "user")
      : undefined;
    let documents: PendingChatAttachment[] = (conversationMode === "work" || conversationMode === "code")
      ? (userRecord?.attachments ?? []).filter((entry) => entry.kind === "document") : [];
    let readScopes = documents.flatMap((entry) => entry.kind === "document" && entry.readScope ? [entry.readScope] : []);
    if ((conversationMode === "work" || conversationMode === "code") && !(originScope!==undefined?originScope.binding.workspaceRoot:storedSession.workspaceBinding?.workspaceRoot)) {
      activeLifecycle?.onConversationEnded();
      throw new Error(`${conversationMode} 模式需要先绑定项目工作区`);
    }

    const abortSource = new AbortController();
    let settlementPort: TranscriptSink | undefined;
    let continuationAdmitted=false;
    const cancelRun = () => {
      if (!settlementPort || controlledSettlement(settlementPort).requestCancel()) {
        try{
          if(continuationAdmitted){
            const journal=continuationStore(),current=journal.get(executionId);
            if(current)journal.requestUserStop(executionId);
            else if(ordinaryResume && journal.getLatestWorkCodeRecovery(conversationId,conversationMode)?.runId===request.resumeFromRunId)
              journal.requestUserStop(request.resumeFromRunId!);
          }
        }finally{abortSource.abort();}
      }
    };
    let relinquish: (() => void) | null = null;
    let recoveryClaim:Readonly<{current:()=>boolean;release:()=>void}>|undefined;
    let memoryAuthorization: ReturnType<MainDesktopMemory["authorizeRun"]>;

    // 取得守卫之前不让出执行权；接管醒来后仍须重新竞争。
    for (let attempts = 0; ; attempts++) {
      const incumbent = runsByConversation.get(conversationId);
      if (!incumbent) {
        let notifySettled!: () => void;
        const completion = new Promise<void>((notify) => { notifySettled = notify; });
        runsByConversation.set(conversationId, {
          runId: executionId, abort: cancelRun, settled: completion,
        });
        relinquish = () => releaseSessionGuardEntry(conversationId, executionId, notifySettled);
        break;
      }
      if (planningOnly || semanticCandidate || ordinaryResume || taskEdit || request.takeoverFromRunId !== incumbent.runId) {
        activeLifecycle?.onConversationEnded();
        throw new Error(semanticCandidate||ordinaryResume?"AGENT_RUN_RECOVERY_BUSY":`SESSION_RUN_ACTIVE:${incumbent.runId}`);
      }
      if (attempts >= 2) {
        activeLifecycle?.onConversationEnded();
        throw new Error(`SESSION_RUN_TAKEOVER_STUCK:${incumbent.runId}`);
      }
      incumbent.abort();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        incumbent.settled,
        new Promise<void>((notify) => { deadline = setTimeout(notify, takeoverWaitMs); }),
      ]);
      clearTimeout(deadline);
    }

    try {
      if(planningOnly){
        assertPlanningDispatch();
        if(!chatsStore.reservePlanningDispatch(conversationId,request.userTurnId!))throw Error("PLAN_REQUEST_NEEDS_CONFIRMATION");
      }
      if (side) {
        const stopSide = () => cancelRun();
        const freeGuard = relinquish!;
        side.signal.addEventListener("abort", stopSide, { once: true });
        side.lease.signal.addEventListener("abort", stopSide, { once: true });
        relinquish = () => {
          side.signal.removeEventListener("abort", stopSide);
          side.lease.signal.removeEventListener("abort", stopSide);
          freeGuard();
        };
        if (side.signal.aborted || !isLiveSideChatLease(side.lease)) throw Error("SIDE_CHAT_UNAVAILABLE");
      }
      if(semanticCandidate){
        recoveryClaim=originScope?.claimRecovery();
        if(!recoveryClaim)throw Error("AGENT_RUN_RECOVERY_BUSY");
        const release=relinquish!,claim=recoveryClaim;
        relinquish=()=>{claim.release();release();};
        explicitContinuationText=chatsStore.beginPendingRecoveryIntent(conversationId,request.userTurnId!,semanticCandidate.runId);
        if(!explicitContinuationText)throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
        // Renderer stop before ACK must reach the active classifier, not accidentally cancel a side or background session.
        semanticPreparations.set(executionId,{origin,frame:invocation.senderFrame,sessionId:conversationId,cancel:cancelRun});
        const freePreparation=relinquish!;
        relinquish=()=>{semanticPreparations.delete(executionId);freePreparation();};
      }
      if(originScope!==undefined){
        turnAttempt=originScope.beginTurn();
        if(!turnAttempt||taskEdit&&turnAttempt.previous!==originalEditProof)throw Error(WORK_CODE_TURN_EDIT_DENIED);
      }
      if (conversationMode !== "chat") {
        const recovered = await recoverTaskTurnEditBeforeRun(transcriptStore, storedSession, executionId);
        if (!recovered.session) throw Error(WORK_CODE_TURN_EDIT_DENIED);
        storedSession = recovered.session;
        mustUseTranscript = recovered.recoveredAnchor !== undefined;
        if (mustUseTranscript && (!request.userTurnId || request.userTurnId === recovered.recoveredAnchor))
          throw Error(WORK_CODE_TURN_EDIT_DENIED); // A committed but unstarted edit is not an instruction to replay it.
      }
      const authorization = memoryAuthorization = side
        ? memory?.authorizeSideRun?.(side.lease) : memory?.authorizeRun(invocation, conversationId);
      if (side && !authorization) throw Error("SIDE_CHAT_UNAVAILABLE");
      if(semanticCandidate&&!authorization)throw Error("AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE");
      if (authorization) {
        if (!request.userTurnId || !request.assistantTurnId) {
          authorization.release();
          throw Error("MEMORY_DESKTOP_SESSION_DENIED");
        }
        const revoke = () => cancelRun();
        const freeGuard = relinquish!;
        authorization.signal.addEventListener("abort", revoke, { once: true });
        relinquish = () => {
          authorization.signal.removeEventListener("abort", revoke);
          authorization.release();
          freeGuard();
        };
        if (authorization.signal.aborted) throw Error("MEMORY_DESKTOP_SESSION_DENIED");
      }
    } catch (failure) {
      relinquish?.();
      relinquish = null;
      activeLifecycle?.onConversationEnded();
      throw failure;
    }

    if (!memory?.prepareAttachmentGrant && readScopes.some((range) => !isWorkReadScopeCurrent(range))) {
      relinquish?.();
      relinquish = null;
      activeLifecycle?.onConversationEnded();
      throw new Error("WORK_READ_SCOPE_CHANGED:所选文件已变化，请重新发送并确认读取范围");
    }

    const abandonPreparedRun = (): void => {
      if (editProjected && editProjection) {
        // The edited text is already durable; fail this new run without retrying anything.
        try {
          chatsStore.upsertMessage(conversationId, { ...editProjection.answer, content: "编辑后的任务未启动，未重试。",
            runSnapshot: { runId: executionId, status: "terminal", terminalStatus: "runtime_error", updatedAt: Date.now() } });
        } catch { /* Keep the durable edit and the original audit branch. */ }
      }
      telemetry.dump();
      try { chatsStore.resetPendingAdjustByRun(conversationId, executionId); } catch { /* 保留原失败原因 */ }
      relinquish?.();
      relinquish = null;
      activeLifecycle?.onConversationRunEnded?.(conversationId, executionId);
      activeLifecycle?.onConversationEnded();
    };
    const assertCurrentEdit = () => {
      if (abortSource.signal.aborted || runsByConversation.get(conversationId)?.runId !== executionId
        ||originScope!==undefined&&(!turnAttempt?.current()||turnAttempt.previous!==originalEditProof))
        throw Error(WORK_CODE_TURN_EDIT_DENIED);
      const current = prepareTaskTurnEdit(assertEditTarget(), request, beganAt);
      if (!editProjection || current.previousRunId !== editProjection.previousRunId || current.index !== editProjection.index
          || current.oldText !== editProjection.oldText || current.oldModelText !== editProjection.oldModelText || current.oldAt !== editProjection.oldAt)
        throw Error(WORK_CODE_TURN_EDIT_DENIED);
    };
    const contextSource = resolveTranscriptContextSource();
    if (request.userTurnId) {
      const canonicalUserTurnId=request.userTurnId;
      try {
        if (!side) await optionBuilder.prepareTranscript?.({
          ...request, mode: conversationMode, executionMode: conversationMode, modelProfileId: storedSession.modelProfileId,
        });
        const canonicalUser=await prepareTranscriptDispatch({
          store: transcriptStore,
          session: editProjection?.session ?? storedSession,
          userTurnId: request.userTurnId,
          assistantTurnId: request.assistantTurnId,
          runId: executionId,
          ...(!side&&originScope&&!request.transcriptRewind&&!editProjection?{rejectedWorkspacePairs:chatsStore.unadmittedWorkspacePairs(storedSession)}:{}),
          rewind: request.transcriptRewind,
          ...(editProjection && taskEdit ? { taskEdit: {
            previousRunId: editProjection.previousRunId, previousAssistantTurnId: taskEdit.previousAssistantTurnId,
            oldText: editProjection.oldText, oldModelText: editProjection.oldModelText, assertCurrent: assertCurrentEdit,
            ...(originalEditProof?{proof:originalEditProof}:{}),
          } } : {}),
          ...(side || memory?.usesCanonicalUserContent === true ? {
            forceUserContent: true,
            ...(!side && memory?.canSkipEmptyHistoryBackfill ? {
              canSkipEmptyBackfill:()=>request.userTurnId===canonicalUserTurnId&&memory?.canSkipEmptyHistoryBackfill?.(conversationId,canonicalUserTurnId,memoryAuthorization)===true,
            } : {}),
          } : {}),
        });
        canonicalUserEntryId=canonicalUser?.id;
        if(canonicalUser?.kind==="user")canonicalUserRevision=canonicalUser.revision;
        if(semanticCandidate&&(canonicalUser?.kind!=="user"||canonicalUser.turnId!==request.userTurnId||canonicalUser.payload.text!==explicitContinuationText))throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
        let committedEdit:CommittedWorkspacePreferenceEdit|undefined;
        if (editProjection) {
          assertCurrentEdit();
          const saved = chatsStore.replaceMessagesTail(conversationId, editProjection.index, [editProjection.user, editProjection.answer]);
          if (!saved || saved.messages.at(-1)?.id !== editProjection.answer.id) throw Error("WORK_CODE_TURN_EDIT_PROJECTION_FAILED");
          storedSession = saved;
          editProjected = true;
          // Only this Main route witnessed both the canonical rewind and the exact visible user edit.
          // A recovered display, request-shaped flag or legacy workspace metadata is not that evidence.
          const bindingId=originScope?.binding.bindingId,revised=canonicalUser?.kind==="turn_rewind"?canonicalUser.payload.replacementUser:undefined;
          const savedUser=saved.messages[editProjection.index];
          if(!side&&bindingId&&originalEditProof&&originScope&&turnAttempt&&canonicalUser?.kind==="turn_rewind"&&
             canonicalUser.turnId===canonicalUserTurnId&&canonicalUser.revision&&canonicalUser.payload.disposition==="replace_user"&&
             revised?.text===editProjection.user.content&&savedUser?.role==="user"&&savedUser.id===canonicalUserTurnId&&savedUser.content===revised.text){
            committedEdit={event:invocation,sessionId:conversationId,turnId:canonicalUserTurnId,revision:canonicalUser.revision,text:revised.text,bindingId,
              current:()=>{try{return !abortSource.signal.aborted&&runsByConversation.get(conversationId)?.runId===executionId&&
                turnAttempt?.current()===true&&turnAttempt.previous===originalEditProof&&originScope.directoryCurrent()&&!!assertEditTarget()}catch{return false}}};
          }
          request.messages = saved.messages.slice(0, -1).map(({ role, content, at, modelContext }) => ({ role, content: modelContext?.trim() || content, at }));
          broadcastChatsChanged(origin);
        }
        if (!side && memory) {
          if(committedEdit)await memory.afterTranscript(conversationId, request, committedEdit);
          else await memory.afterTranscript(conversationId, request);
        }
      } catch (failure) {
        abandonPreparedRun();
        throw failure;
      }
    }
    request.useTranscriptContext = Boolean(request.userTurnId) && (Boolean(interruptedCandidate) || ordinaryResume || Boolean(side) || Boolean(taskEdit) || mustUseTranscript || contextSource === "transcript");
    const executionMode: AgentExecutionMode = conversationMode === "chat" ? "chat" : "work";
    let preparation;
    let desktopGoal: string | undefined;
    try {
      const attachmentContext: MainBuildOptionsContext | undefined = !side && memory?.prepareAttachmentGrant && request.userTurnId
        ? { attachmentGrant: await memory.prepareAttachmentGrant(invocation, conversationId, { userTurnId: request.userTurnId, ...(memoryAuthorization ? { authorization: memoryAuthorization } : {}) }) }
        : undefined;
      const foregroundQueryContext = !side && !pilotToken && request.userTurnId && request.assistantTurnId && !request.channel && !request.promptSource && !request.resumeFromRunId && !request.takeoverFromRunId
        ? { ...attachmentContext, foregroundPublicQuery: true as const } : attachmentContext;
      const mainContext = side ? { sideChat: side.lease } : originScope!==undefined
        ? { ...foregroundQueryContext, ...(pilotToken?{codeWritePilot:true as const}:{}), workspaceAuthority:originScope }
        : pilotToken ? { ...attachmentContext, codeWritePilot: true as const } : foregroundQueryContext;
      if (!side && memory?.prepareAttachmentGrant) {
        if (readScopes.length && !attachmentContext?.attachmentGrant) throw Error("MEMORY_ATTACHMENT_DENIED");
        if (attachmentContext?.attachmentGrant) {
          const projection = readMainAttachmentGrant(attachmentContext.attachmentGrant);
          if (projection.sessionId !== conversationId || projection.userTurnId !== request.userTurnId) {
            throw Error("MEMORY_ATTACHMENT_DENIED");
          }
          documents = (conversationMode === "work" || conversationMode === "code") ? projection.attachments.filter((entry) => entry.kind === "document") : [];
          readScopes = documents.flatMap((entry) => entry.readScope ? [entry.readScope] : []);
          if (readScopes.some((range) => !isWorkReadScopeCurrent(range))) {
            throw Error("WORK_READ_SCOPE_CHANGED:所选文件已变化，请重新发送并确认读取范围");
          }
        }
      }
      if (!planningOnly && !side && !pilotToken && !request.channel && !request.promptSource && request.userTurnId && (conversationMode === "work" || conversationMode === "code") && !request.resumeFromRunId) {
        for (let index = storedSession.messages.length - 1; index >= 0; index--) {
          const latestUser = storedSession.messages[index];
          if (latestUser?.role !== "user") continue;
          if (latestUser.id === request.userTurnId) {
            desktopGoal = parseDesktopOperatorRequest(latestUser.content);
          }
          break;
        }
      }
      const buildContext = desktopGoal === undefined ? mainContext : { ...mainContext, desktopOperator: true as const };
      const buildWithContext = (nextInput: AguiRunInput) => buildContext
        ? optionBuilder!(nextInput, buildContext) : optionBuilder!(nextInput);
      preparation = await telemetry.track("build_options", () => buildWithContext({
        ...request,
        workDocuments: documents.map((entry) => ({
          name: entry.name,
          path: entry.kind === "document" && entry.readScope ? entry.readScope.path : entry.filePath,
          ...(entry.kind === "document" && entry.readScope ? {
            requiredEndLine: entry.readScope.endLine,
            totalLines: entry.readScope.totalLines,
            partialAccepted: entry.readScope.partialAccepted,
          } : {}),
        })),
        mode: conversationMode,
        modelProfileId: storedSession.modelProfileId,
        executionMode,
      }));
      if (side) {
        const options = preparation.options;
        if (abortSource.signal.aborted || !isLiveSideChatLease(side.lease) || options.privateSide !== side.lease || !options.openMemoryRun
            || preparation.boundRunWorkspace
            || options.conversationMode !== side.lease.mode || options.executionMode !== (side.lease.mode==="chat"?"chat":"work")
            || (side.lease.mode==="chat"
              ? !!options.resolvedWorkspaceRoot || !!options.workspaceAuthority || !!options.localRetrieval || !!options.tools?.length
                || !!options.capabilities?.tools.length || !!options.capabilities?.toolIds.size || !!options.allowedBuiltinToolIds?.size
              : !side.lease.workspaceCurrent() || options.resolvedWorkspaceRoot!==side.lease.workspaceRoot
                || options.workspaceAuthority?.binding.bindingId!==side.lease.workspaceBindingId || !options.workspaceAuthority?.directoryCurrent()
                || options.tools?.some(tool=>!isSideWorkspaceTool(tool)) || options.allowDelegation!==false
                || [...(options.allowedBuiltinToolIds??[])].some(id=>id!=="update_todo"&&id!=="read_tool_result"))
            || options.controlledResponses || options.memoryRun || options.backgroundMemory || options.imageCaptionFallback
            || options.socialContext
            || options.collectTurnPluginContext || options.currentScopedExternalTools || options.refreshScopedExternalTools
            || options.desktopOperatorRequest || options.codeWritePilot || options.workspaceAutoPermit
            || !Array.isArray(options.tools)) throw Error("SIDE_CHAT_UNAVAILABLE");
        // Host-owned identity cannot be changed by generic options preparation.
        options.conversationId = conversationId;
      }
      assertPlanningDispatch();
      if(planningOnly&&(preparation.options.codeWritePilot||preparation.options.workspaceAutoPermit||preparation.options.controlledResponses))
        throw Error("PLAN_REQUEST_NEEDS_CONFIRMATION");
      if(originScope!==undefined&&(!originScope.directoryCurrent()||preparation.options.resolvedWorkspaceRoot!==originScope.binding.workspaceRoot))
        throw Error("WORKSPACE_AUTHORITY_REVOKED");
      if (taskEdit) {
        assertEditTarget();
        if (!preparation.boundRunWorkspace || preparation.boundRunWorkspace.workspaceRoot !== taskEdit.workspaceRoot
            || preparation.boundRunWorkspace.boundAt !== taskEdit.boundAt
            || preparation.options.resolvedWorkspaceRoot !== taskEdit.workspaceRoot) throw Error(WORK_CODE_TURN_EDIT_DENIED);
      }
    } catch (failure) {
      abandonPreparedRun();
      throw failure;
    }

    const { options: runOptions, latestUserText: userText } = preparation;
    if(semanticCandidate){
      // The only model-visible material in this bounded request is a current direct-user source and a finite summary.
      const claimCurrent=()=>{
        try{return nativeOwnerCurrent()&&!abortSource.signal.aborted&&memoryAuthorization?.signal.aborted===false
          &&recoveryClaim?.current()===true&&turnAttempt?.current()===true&&runsByConversation.get(conversationId)?.runId===executionId
          &&resumeCurrent().runId===semanticCandidate.runId&&chatsStore.pendingRecoveryIntentCurrent(conversationId,request.userTurnId!,semanticCandidate.runId)
          &&(conversationMode!=="code"||getApprovedPlan(conversationId)===oldApprovedPlan)
          &&chatsStore.getSessionModelSelectionRevision(conversationId)===modelSelectionRevision
          &&chatsStore.getSession(conversationId)?.modelProfileId===semanticProfile
          &&optionBuilder?.isRecoveryModelCurrent?.(semanticProfile,runOptions.settings)===true
          &&!!memoryAuthorization&&memory?.canClassifyContinuation?.(conversationId,request.userTurnId!,explicitContinuationText!,memoryAuthorization)===true;
        }catch{return false;}
      };
      try{
        if(!isWorkCodeMode(conversationMode)||!claimCurrent()||!explicitContinuationText||!canonicalUserEntryId||!canonicalUserRevision||!semanticCandidate.recoveryReason
          ||runOptions.controlledResponses||runOptions.codeWritePilot||runOptions.workspaceAutoPermit||runOptions.channelToolsOnly||runOptions.usagePluginId||desktopGoal!==undefined)
          throw Error("AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE");
        const snapshot=await transcriptStore.read(conversationId);
        const projected=materializeTranscript(snapshot.entries,{get:runId=>continuationStore().evidence(runId)},{conversationId,missingRunEvidence:"unknown"});
        if(!claimCurrent()||!activeRecoveryUser(semanticCandidate,projected.messageSources??[])||
          !projected.messageSources?.some(entry=>entry.kind==="user"&&entry.id===canonicalUserEntryId&&entry.turnId===request.userTurnId&&entry.revision===canonicalUserRevision))
          throw Error("AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE");
        const intent=await resolveWorkCodeContinuationIntent({candidate:{mode:conversationMode,reason:semanticCandidate.recoveryReason,
          rounds:semanticCandidate.rounds,todoCount:semanticCandidate.state.todoItems.length},userText:explicitContinuationText,settings:runOptions.settings,
          signal:abortSource.signal,isCurrent:claimCurrent});
        if(!claimCurrent())throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
        if(intent!=="same_task"&&intent!=="new_task"){
          if(!chatsStore.finishPendingRecoveryIntent(conversationId,request.userTurnId!,semanticCandidate.runId,"unclear"))throw Error("AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE");
          // A normal question or unresolved relation deserves a normal answer even while the old task is interrupted.
          // Use the existing no-tool text loop. It creates no task journal, executes nothing and cannot consume that candidate.
          conversationOnly=true;recoveryClaim?.release();recoveryClaim=undefined;
        }else{
          if(!chatsStore.finishPendingRecoveryIntent(conversationId,request.userTurnId!,semanticCandidate.runId,intent))throw Error("AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE");
          if(intent==="same_task"){
            ordinaryResume=true;request.resumeFromRunId=semanticCandidate.runId;continuationAdmitted=true;
          }else{
            // A genuinely new task must not reuse the former plan's approval. The plan file remains unmodified.
            // Never retire a different plan which appeared while the intent call was in flight.
            if(conversationMode==="code"&&oldApprovedPlan&&getApprovedPlan(conversationId)===oldApprovedPlan&&getPlanState(conversationId)==="EXECUTING")
              exitPlanMode(conversationId);
            recoveryClaim?.release();recoveryClaim=undefined;
          }
        }
      }catch(failure){abandonPreparedRun();throw failure;}
    }
    // Private sides keep their temporary Chat storage identity, but the validated lease owns execution.
    if (!side) runOptions.executionMode = conversationOnly?"chat":executionMode;
    if(conversationOnly){
      runOptions.continuationConversationOnly=true;
      runOptions.tools=[];runOptions.allowedBuiltinToolIds=new Set();runOptions.allowDelegation=false;
      if(runOptions.capabilities)runOptions.capabilities={...runOptions.capabilities,tools:[],toolIds:new Set()};
      runOptions.foregroundPublicQuery=undefined;runOptions.imageCaptionFallback=undefined;
      runOptions.prepareRunEvidence=undefined;runOptions.backgroundMemory=undefined;
      runOptions.collectTurnPluginContext=undefined;runOptions.currentScopedExternalTools=undefined;runOptions.refreshScopedExternalTools=undefined;
      runOptions.soulRuntimeContext=[runOptions.soulRuntimeContext,
        "Answer only the current user message conversationally. Do not perform, restart or claim completion of any interrupted task. If the user wants an action and the intention is unclear, ask a normal clarifying question."].filter(Boolean).join("\n\n");
    }
    const recovery = [runOptions.recoveryContext, interruptedCandidate||ordinaryResume?undefined:request.recoveryContext]
      .filter((fragment): fragment is string => Boolean(fragment?.trim())).join("\n\n");
    if (recovery) runOptions.recoveryContext = recovery;
    runOptions.resumeFromRunId = request.resumeFromRunId;
    if (!side) runOptions.conversationMode = conversationMode;
    runOptions.runId = executionId;
    isControlled = Boolean(runOptions.controlledResponses);
    if (runOptions.controlledResponses) {
      runOptions.isControlledRunCurrent = () => runsByConversation.get(conversationId)?.runId === executionId;
    }
    runOptions.workReadScopes = readScopes;
    const writesTranscript = Boolean(request.userTurnId);
    if (desktopGoal !== undefined) runOptions.desktopOperatorRequest = desktopGoal;
    runOptions.transcriptSink = writesTranscript ? createTranscriptSink({
      store: transcriptStore,
      conversationId,
      runId: executionId,
      ...(request.assistantTurnId ? { assistantTurnId: request.assistantTurnId } : {}),
      ...(!side?{onAssistantCommitted:(id:string)=>{canonicalAssistantEntryId=id;}}:{}),
    }) : undefined;
    if (runOptions.controlledResponses && runOptions.transcriptSink) settlementPort = runOptions.transcriptSink;
    runOptions.signal = abortSource.signal;
    const sqliteIncarnation=nativeOwnerCurrent()&&memoryAuthorization?transcriptStore.workspaceSessionIncarnation(conversationId,false):undefined;
    const continuationCurrent=()=>!!sqliteIncarnation&&transcriptStore.workspaceSessionIncarnation(conversationId,false)===sqliteIncarnation&&nativeOwnerCurrent()&&!abortSource.signal.aborted&&memoryAuthorization?.signal.aborted===false
      &&runsByConversation.get(conversationId)?.runId===executionId&&turnAttempt?.current()===true
      &&(!ordinaryResume||recoveryClaim?.current()===true);
    // A planning-only turn must not become an executable recovery checkpoint after its live Plan expires.
    const ordinaryOwner=!planningOnly&&!conversationOnly&&isWorkCodeMode(conversationMode)&&!side&&!pilotToken&&!runOptions.codeWritePilot&&!desktopResume&&desktopGoal===undefined
      &&!request.channel&&!request.promptSource&&!request.promptChannel&&!request.takeoverFromRunId&&!taskEdit&&!request.transcriptRewind
      &&request.workspaceBindingSessionId===undefined&&!runOptions.controlledResponses&&!runOptions.workspaceAutoPermit&&!runOptions.usagePluginId
      &&!runOptions.channelToolsOnly&&!!request.userTurnId&&!!request.assistantTurnId&&!!canonicalUserEntryId&&!!canonicalUserRevision&&!!runOptions.transcriptSink&&!!memoryAuthorization&&continuationCurrent();
    if(ordinaryResume&&!ordinaryOwner){abandonPreparedRun();throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT")}
    if(ordinaryOwner&&originScope?.binding.bindingId&&sqliteIncarnation){
      continuationAdmitted=true;
      runOptions.workCodeContinuation=Object.freeze({workspaceBindingId:originScope.binding.bindingId,canonicalIncarnation:sqliteIncarnation,
        canonicalUserEntryId:canonicalUserEntryId!,canonicalUserTurnId:request.userTurnId!,canonicalUserRevision:canonicalUserRevision!,current:continuationCurrent,
        ...(ordinaryResume?{sourceRunId:request.resumeFromRunId,readEvidence:async()=>{
          if(!continuationCurrent())throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
          const checkpoint=resumeCurrent();
          const snapshot=await transcriptStore.read(conversationId);
          if(!continuationCurrent()||resumeCurrent().runId!==checkpoint.runId)throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
          const active=materializeTranscript(snapshot.entries,{get:runId=>continuationStore().evidence(runId)},{conversationId,missingRunEvidence:"unknown"});
          const userSources=active.messageSources?.filter(entry=>entry.kind==="user")??[];
          if(!activeRecoveryUser(checkpoint,userSources)
            ||!userSources.some(entry=>entry.id===canonicalUserEntryId&&entry.turnId===request.userTurnId&&entry.revision===canonicalUserRevision))
            throw Error("AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE");
          return recoveryEvidenceFromCanonicalRows(checkpoint,snapshot.entries,active.uncertainEffects);
        }}:{})});
    }
    const target = activeChatTargetRegistry.getActive();
    if (codeWritePilot && pilotToken) {
      const window = resolveChatWindow();
      const senderFrame = invocation.senderFrame;
      const startedInTrustedCode = !!window && !window.isDestroyed() && window.webContents === origin
        && !!senderFrame && senderFrame === origin.mainFrame && target?.sessionId === conversationId
        && target.mode === "code" && target.webContentsId === origin.id && !request.resumeFromRunId
        && !request.workCodeTurnEdit && request.workspaceBindingSessionId === undefined;
      const admitted = codeWritePilot.forRun(conversationId, executionId, runOptions.resolvedWorkspaceRoot,
        preparation.boundRunWorkspace?.boundAt, pilotToken, () => startedInTrustedCode && !abortSource.signal.aborted
          && !origin.isDestroyed() && origin.mainFrame === senderFrame && resolveChatWindow() === window
          && !window?.isDestroyed() && runsByConversation.get(conversationId)?.runId === executionId);
      if (!admitted || runOptions.controlledResponses || !startedInTrustedCode) {
        abandonPreparedRun();
        throw Error("CODE_WRITE_PILOT_STALE");
      }
      if (!isCodePilotLocalModel(runOptions.settings)) {
        abandonPreparedRun();
        throw Error("CODE_WRITE_PILOT_LOCAL_MODEL_REQUIRED");
      }
      runOptions.codeWritePilot = admitted;
    }
    if (!side && target?.sessionId === conversationId && target.webContentsId === origin.id
      && !runOptions.controlledResponses) {
      const isCurrent = (senderId?: number) => {
        const current = activeChatTargetRegistry.getActive();
        const window = resolveChatWindow();
        return !abortSource.signal.aborted && !origin.isDestroyed()
          && !!window && !window.isDestroyed() && window.webContents === origin
          && (senderId === undefined || senderId === origin.id)
          && current?.sessionId === conversationId && current.rendererTargetId === target.rendererTargetId
          && runsByConversation.get(conversationId)?.runId === executionId;
      };
      runOptions.isDesktopControlCurrent = isCurrent;
      if (invocation.senderFrame && invocation.senderFrame === origin.mainFrame && target.mode === conversationMode)
        runOptions.desktopControlTargetSignal = activeChatTargetRegistry.captureActiveSignal();
      if (executionMode === "work" && !request.resumeFromRunId) runOptions.isDesktopApprovalCurrent = isCurrent;
      const reviewEpoch = runOptions.desktopControlTargetSignal;
      const binding = preparation.boundRunWorkspace;
      const owner = runsByConversation.get(conversationId);
      if (!conversationOnly && runOptions.desktopOperatorRequest === undefined && owner?.runId === executionId && target.mode === "code" && conversationMode === "code" && reviewEpoch &&
        isCurrent() && binding && binding.workspaceRoot === runOptions.resolvedWorkspaceRoot &&
        !runOptions.codeWritePilot && !runOptions.workspaceAutoPermit && !runOptions.channelToolsOnly && !runOptions.usagePluginId &&
        request.workspaceBindingSessionId === undefined) {
        if(!request.resumeFromRunId && !request.takeoverFromRunId && !request.workCodeTurnEdit && !request.transcriptRewind
          && request.userTurnId && request.assistantTurnId && target.mode==="code") {
          const sink=runOptions.transcriptSink, assistantTurnId=request.assistantTurnId, frame=invocation.senderFrame;
          // Bind the original native frame, installed permission owner, project identity and registered assistant turn.
          const visible=()=>{
            const current=activeChatTargetRegistry.getActive(),window=resolveChatWindow();
            return !abortSource.signal.aborted && !reviewEpoch.aborted && runsByConversation.get(conversationId)===owner
              && !origin.isDestroyed() && !!frame && frame===origin.mainFrame
              && !!window&&!window.isDestroyed()&&window.webContents===origin&&current?.sessionId===conversationId
              && current.rendererTargetId===target.rendererTargetId && current.mode==="code" && current.webContentsId===origin.id;
          };
          selectCodeReport=()=>{
            if(!sink)return;
            const sameOrigin=originScope===undefined||runOptions.workspaceAuthority===originScope;
            const bound=sameOrigin&&initialCode?.root===binding.workspaceRoot && initialCode.proof.live()?initialCode.proof:undefined;
            const stillVisible=()=>Boolean(bound?.visible()) && visible();
            return openDesktopCodeReport(sink,transcriptStore,{runId:executionId,conversationId,assistantTurnId},
              {account:chatsStore.RUN_PRESENTATION_PROFILE_ID,actor:"desktop-local-user-v1",session:conversationId,run:executionId,
                rootKey:bound?.rootKey??"",binding:bound?.bindingId??"",grant:initialCode?.grant.id??""},
              {live:()=>isCurrent() && stillVisible(),visible:stillVisible});
          };
        }
        const ended = new AbortController();
        const budgetLifetime = new AbortController();
        let liveBudget: import("../../model/context/task-model-budget").TaskModelBudget | undefined;
        runOptions.publishLocalCodeReviewBudget = budget => {
          liveBudget = budget;
          return () => { liveBudget = undefined; budgetLifetime.abort(); };
        };
        owner.endLocalCodeReview = () => { ended.abort(); budgetLifetime.abort(); };
        owner.localCodeReview = Object.freeze({
          built: Object.freeze({
            options: Object.freeze({ runId: executionId, conversationId, conversationMode: "code" as const,
              resolvedWorkspaceRoot: binding.workspaceRoot }),
            boundRunWorkspace: Object.freeze({ workspaceRoot: binding.workspaceRoot, boundAt: binding.boundAt }),
          }),
          signal: AbortSignal.any([reviewEpoch, abortSource.signal, ended.signal]),
          ...(originScope?{workspaceCurrent:originScope.directoryCurrent}:{}),
          budgetSignal: budgetLifetime.signal,
          getBudget: () => liveBudget,
        });
      }
    }
    if (conversationMode !== "chat") {
      const notifyInsertionChanged = () => {
        for (const recipient of runRecipients()) {
          try { recipient.send(IPC.CHATS_CHANGED, { runInsertionSessionId: conversationId }); }
          catch (failure) { console.warn("[AgUiBridge] 插话更新通知失败:", failure); }
        }
      };
      runOptions.onRunInsertionsCheckpointed = notifyInsertionChanged;
      runOptions.pollRunAdjustments = createRunAdjustmentPoller(
        conversationId, executionId, {
          getPendingMessages: chatsStore.getPendingMessages,
          listRunInsertions: (...args) => chatsStore.listRunInsertions(...args),
          commitPendingAdjust: (...args) => {
            const result = chatsStore.commitPendingAdjust(...args);
            if (result.ok) notifyInsertionChanged();
            return result;
          },
        },
        writesTranscript ? {
          appendUser: async ({ turnId, runId: insertedInto, text: content, attachments: files }) => {
            const stored = await transcriptStore.append(conversationId, {
              id: `user:v1:${turnId}:r1`,
              at: Date.now(),
              kind: "user",
              runId: insertedInto,
              turnId,
              revision: 1,
              payload: { text: content, ...(files ? { attachments: files } : {}) },
            });
            // An existing entry with this id is returned as is; the poller compares its text and run.
            return stored.kind === "user" ? { text: stored.payload.text, ...(stored.runId ? { runId: stored.runId } : {}) } : { text: "" };
          },
        } : undefined,
        request.assistantTurnId ? { assistantTurnId: request.assistantTurnId } : {},
      );
    }
    if (!side) runOptions.requestUserClarification = (question) => requestUserClarification(
      question,
      (card) => { emit({ type: "CUSTOM", name: "firefly.choice", value: card, threadId: threadKey, runId: executionId }); },
      (closed) => { emit({ type: "CUSTOM", name: "firefly.choice.dismiss", value: closed, threadId: threadKey, runId: executionId }); },
      { runId: executionId, revision: 1 },
    );
    try { assertPlanningDispatch(); } catch(failure){ abandonPreparedRun(); throw failure; }
    if (request.assistantTurnId) {
      const builtWorkspace = preparation.boundRunWorkspace;
      const workspaceProof = request.workspaceBindingSessionId === undefined && conversationMode !== "chat"
        && builtWorkspace && builtWorkspace.workspaceRoot === runOptions.resolvedWorkspaceRoot
        && matchesEditWorkspace(storedSession, builtWorkspace)
        && matchesEditWorkspace(chatsStore.getSession(conversationId), builtWorkspace) ? builtWorkspace : undefined;
      try {
        if (!chatsStore.registerRun({ profileId: chatsStore.RUN_PRESENTATION_PROFILE_ID, sessionId: conversationId, assistantTurnId: request.assistantTurnId, runId: executionId }, request.userTurnId, workspaceProof)) {
          throw new Error("AGUI_RUN_IDENTITY_DENIED");
        }
      } catch (failure) { abandonPreparedRun(); throw failure; }
    }
    const identity: RunPresentationIdentity | undefined = request.assistantTurnId ? {
      profileId: chatsStore.RUN_PRESENTATION_PROFILE_ID, sessionId: conversationId,
      assistantTurnId: request.assistantTurnId, runId: executionId,
    } : undefined;
    if (identity) {
      mainOwnedRuns.add(executionId);
      if(selectCodeReport){
        codeTurn=true;
        try{codeReport=selectCodeReport()}catch{/* Missing observation never changes the existing run. */}
      }
      const seed = chatsStore.getSession(conversationId)?.messages.find(row => row.id === identity.assistantTurnId);
      display = new RunDisplayAccumulator(seed ?? { id: identity.assistantTurnId, role: "model", content: "", at: beganAt }, executionId);
    }
    const learnWorkspaceCurrent=conversationMode!=="work"||originScope===undefined?undefined:()=>{
      try{return !!originScope&&originScope.directoryCurrent()&&runOptions.resolvedWorkspaceRoot===originScope.binding.workspaceRoot
        &&policyFor(runOptions.permissionMode==="allow_all"?"full":getCurrentLevel(),"fs-write")==="allow";}
      catch{return false;}
    };
    const learningSpace=side?undefined:learnWorkspaceCurrent
      ?learnWorkspaceCurrent()?openKnowledgeWorkspace(conversationMode,originScope?.binding.workspaceRoot):undefined
      :openKnowledgeWorkspace(conversationMode,storedSession.workspaceBinding?.workspaceRoot);
    const threadKey = side ? `side-thread-${randomUUID()}` : `thread-${Date.now()}`;
    const runner = new FireflyAgent({ threadId: threadKey, description: "流萤主聊天" });

    let unwatchOrigin: (() => void) | null = null;
    if (activePendingTurns) {
      activePendingTurns.beginTurn({
        runId: executionId,
        conversationId,
        mode: conversationMode,
        inputMessageId: request.userTurnId ?? "",
        ...(request.assistantTurnId ? { assistantMessageId: request.assistantTurnId } : {}),
        startedAt: beganAt,
        runTimeoutMs: runOptions.timeoutMs,
      });
      const disposePendingTurn = (): void => { activePendingTurns?.disposeEntry(executionId); };
      if (!identity) origin.once("destroyed", disposePendingTurn);
      if (!identity) origin.once("did-start-navigation", disposePendingTurn);
      unwatchOrigin = () => {
        origin.removeListener("destroyed", disposePendingTurn);
        origin.removeListener("did-start-navigation", disposePendingTurn);
      };
    }

    let deferredTerminal: unknown | null = null;
    const gate = new RunSettlementGate();
    let ended = false;
    const cleanupRunState = (): void => {
      runsById.delete(executionId);
      cancelPendingChoicesForRun(executionId);
      cancelPendingApprovalsForRun(executionId);
      cancelPendingQuizzesForRun(executionId);
      unwatchOrigin?.();
      unwatchOrigin = null;
    };
    let checkpointTimer: ReturnType<typeof setTimeout> | undefined;
    const clearCheckpoint = (): void => {
      if (checkpointTimer !== undefined) clearTimeout(checkpointTimer);
      checkpointTimer = undefined;
    };
    const saveCheckpoint = (): void => {
      clearCheckpoint();
      if (!identity || !display || ended || gate.isSettled()) return;
      try {
        chatsStore.writeRunCheckpoint(identity, display.checkpoint(Date.now(), !runOptions.controlledResponses));
      } catch (failure) {
        logger.warn(LogTag.AgUiBridge, "run display checkpoint write failed", failure);
      }
    };
    if (identity) recordDisplayProgress = (event) => {
      if (ended || gate.isSettled()) return;
      const { type, name } = event as { type?: string; name?: string };
      if (type === "TOOL_CALL_RESULT") { saveCheckpoint(); return; }
      if (checkpointTimer === undefined && (type === "TEXT_MESSAGE_CONTENT" || type?.startsWith("REASONING_MESSAGE_")
        || type === "TOOL_CALL_START" || type === "TOOL_CALL_ARGS"
        || type === "CUSTOM" && ["firefly.round", "firefly.process_text", "firefly.candidate_text", "firefly.todo", "firefly.task"].includes(name ?? ""))) {
        checkpointTimer = setTimeout(saveCheckpoint, RUN_CHECKPOINT_THROTTLE_MS);
        checkpointTimer.unref?.();
      }
    };
    const endLifecycle = (): void => {
      clearCheckpoint();
      if (ended) return;
      ended = true;
      mainOwnedRuns.delete(executionId);
      codeReport?.close();
      try {
        chatsStore.resetPendingAdjustByRun(conversationId, executionId);
      } catch (failure) {
        console.warn("[AgUiBridge] 插话标记复位失败:", failure);
      }
      relinquish?.();
      relinquish = null;
      const notifyRecoveryTerminal=deferredRecoveryTerminalNotification;
      deferredRecoveryTerminalNotification=undefined;
      notifyRecoveryTerminal?.();
      activeLifecycle?.onConversationRunEnded?.(conversationId, executionId);
      activeLifecycle?.onConversationEnded();
    };

    let explicitSuccessfulTerminal=false,ordinaryCompleted=false;
    async function captureCurrentTurnProof(){
      if(conversationOnly||side||!conversationId||!storedSession||turnAttempt&&!turnAttempt.current()||!ordinaryCompleted||!explicitSuccessfulTerminal||!runner.lastResult||runner.lastResult.localSettlement!==undefined
        ||abortSource.signal.aborted||runsByConversation.get(conversationId)?.runId!==executionId
        ||!identity||!request.userTurnId||!request.assistantTurnId||!canonicalUserEntryId||!canonicalAssistantEntryId||!runOptions.transcriptSink
        ||request.resumeFromRunId||request.takeoverFromRunId||request.workspaceBindingSessionId!==undefined||request.channel||request.promptSource||request.promptChannel
        ||runOptions.controlledResponses||runOptions.codeWritePilot||runOptions.desktopOperatorRequest!==undefined
        ||runOptions.workspaceAutoPermit||runOptions.channelToolsOnly||runOptions.usagePluginId||storedSession.temporary||storedSession.purpose)return;
      const sink=readTranscriptSinkBinding(runOptions.transcriptSink,transcriptStore);
      if(sink.conversationId!==conversationId||sink.runId!==executionId||sink.assistantTurnId!==identity.assistantTurnId)return;
      return transcriptStore.withReadLease(conversationId,async read=>{
        const snapshot=await read();
        if(turnAttempt&&!turnAttempt.current()||abortSource.signal.aborted||runsByConversation.get(conversationId)?.runId!==executionId)return;
        const proof=canonicalTurnProof(snapshot,{runId:executionId,userTurnId:request.userTurnId!,assistantTurnId:identity.assistantTurnId,
          userEntryId:canonicalUserEntryId!,assistantEntryId:canonicalAssistantEntryId!});
        return proof;
      });
    }
    let sideSettled = false;
    const notifySideSettled = (status: SideTerminal, saved: boolean): void => {
      if (!side || sideSettled) return;
      sideSettled = true;
      try { side.onSettled({ runId: executionId, status, saved }); } catch { /* no callback can reopen admission */ }
    };
    const persistMainTerminal = (proof?: NonNullable<Awaited<ReturnType<typeof captureCurrentTurnProof>>>): void => {
      if (!identity || !display) { endLifecycle(); notifySideSettled("runtime_error", false); return; }
      const outcome = gate.get();
      if (!outcome) {
        logger.warn(LogTag.AgUiBridge, "run display settlement missing; releasing lifecycle");
        endLifecycle();
        notifySideSettled("runtime_error", false);
        return;
      }
      const frozen = display.freeze(outcome,Date.now(),codeFacts());
      chatsStore.retryRunTerminal(identity, frozen, (saved) => {
        if (saved) {
          activePendingTurns?.confirmPersistence(executionId, { finalMessageId: identity.assistantTurnId });
          if(!conversationOnly&&!side&&ordinaryCompleted&&runner.lastResult&&!runner.lastResult.localSettlement&&outcome.status==="success"&&!runOptions.codeWritePilot&&!runOptions.controlledResponses){
            void runWithUsageAttribution({feature:"memory"},async()=>memory?.onTurnSucceeded?.({sessionId:conversationId,runId:executionId})).catch(()=>undefined);
          }
          if(turnAttempt&&outcome.status==="success"){
            // Retain the existing session owner until the Main-only canonical proof is published.
            void captureCurrentTurnProof().then(proof=>{if(proof&&turnAttempt?.current())turnAttempt.publish(proof);}).catch(()=>undefined).finally(()=>{broadcastChatsChanged();endLifecycle();});
            return;
          }
          if (!side) broadcastChatsChanged();
        } else {
          activePendingTurns?.disposeEntry(executionId);
        }
        endLifecycle();
        notifySideSettled(saved ? outcome.status : "runtime_error", saved);
      },proof);
    };
    const beginMainSettlement = (): void => {
      clearCheckpoint();
      if (!identity) return;
      try { chatsStore.beginRunSettlement(identity); } catch { /* commit retries the durable barrier */ }
      if (!side) broadcastChatsChanged();
    };
    let thoughtStream: ThinkStreamFilter | null = null;
    let clockStream: ChatTimeStreamPrefixFilter | null = null;
    const filterPolicy: ThinkFilterMode = "leading-only";
    let withheldStart: { type: string; messageId?: string; [key: string]: unknown } | null = null;
    let bodyOpened = false;
    let reasoningOpen = false;
    let reasoningId = "";

    const forwardTextStart = (): void => {
      if (!withheldStart || bodyOpened) return;
      bodyOpened = true;
      emit(withheldStart);
    };
    const forwardEmbeddedReasoning = (piece: string): void => {
      if (!piece) return;
      if (!reasoningOpen) {
        reasoningOpen = true;
        reasoningId = `${withheldStart?.messageId ?? executionId}-reasoning`;
        emit({
          type: "REASONING_MESSAGE_START", messageId: reasoningId, role: "reasoning",
          threadId: threadKey, runId: executionId,
        });
      }
    };
    const endEmbeddedReasoning = (): void => {
      if (!reasoningOpen) return;
      emit({ type: "REASONING_MESSAGE_END", messageId: reasoningId, threadId: threadKey, runId: executionId });
      reasoningOpen = false;
    };

    // 正文开始延迟到可见文本出现；终态延迟到该轮副作用结束。
    const ttsAutoReadActive = Boolean(!side &&
      ttsAutoRead?.startAutoReadRun({
        ownerId: origin.id,
        sessionId: conversationId,
        runId: executionId,
        mode: conversationMode,
      }),
    );
    let ttsAutoReadSettled = false;
    const abortTtsAutoRead = (): void => {
      if (!ttsAutoReadActive || ttsAutoReadSettled) return;
      ttsAutoReadSettled = true;
      ttsAutoRead?.abortAutoReadRun(executionId);
    };
    abortSource.signal.addEventListener("abort", abortTtsAutoRead, { once: true });

    telemetry.mark("agent_run_start");
    const streamSubscription = runner.runWithEvents(runOptions).subscribe({
      next: (packet) => {
        const kind = (packet as { type?: string })?.type;
        switch (kind) {
          case "RUN_FINISHED": {
            endEmbeddedReasoning();
            thoughtStream = null;
            clockStream = null;
            withheldStart = null;
            bodyOpened = false;
            let outcome = extractTerminalFromRunFinished(packet);
            if (side) {
              const claimed = (packet as { runId?: unknown; result?: { status?: unknown } }).result?.status;
              if ((packet as { runId?: unknown }).runId !== executionId || !["success", "cancelled", "timeout", "runtime_error"].includes(String(claimed)))
                outcome = { status: "runtime_error", reason: "SIDE_CHAT_UNAVAILABLE", externalEffectsMayContinue: false };
            }
            if (runOptions.controlledResponses) {
              const durableState = settlementPort ? controlledSettlement(settlementPort).get() : "unknown";
              if (durableState === "success") outcome = { status: "success", externalEffectsMayContinue: false };
              if (outcome.status === "success" && durableState !== "success" || durableState === "unknown"
                  || durableState === "success_reserved" || durableState === "interrupted_reserved") {
                outcome = { status: "runtime_error", reason: "MEMORY_CONTEXT_SETTLEMENT_UNKNOWN", externalEffectsMayContinue: false };
              }
            }
            if (!gate.trySettle(outcome)) return;
            explicitSuccessfulTerminal=outcome.status==="success"&&(packet as {result?:{status?:string}})?.result?.status==="success";
            beginMainSettlement();
            if (outcome.status !== "success") {
              abortTtsAutoRead();
            }
            if (outcome.status === "runtime_error") {
              const safe = publicRunFailure({ code: outcome.reason });
              emit({
                type: "RUN_ERROR", message: safe.code, code: safe.code, errorSource: safe.source,
                threadId: threadKey, runId: executionId,
              });
              deferredTerminal = null;
              return;
            }
            const terminal=(packet as {result?:{status?:unknown;externalEffectsMayContinue?:unknown}}).result;
            realCodeEnd=outcome.status==="success" && terminal?.status==="success" && terminal.externalEffectsMayContinue===false;
            deferredTerminal = runOptions.controlledResponses ? { ...(packet as object), result: outcome } : packet;
            return;
          }
          case "TEXT_MESSAGE_START":
            thoughtStream = createThinkFilter(filterPolicy);
            clockStream = new ChatTimeStreamPrefixFilter();
            withheldStart = packet as typeof withheldStart;
            bodyOpened = false;
            reasoningOpen = false;
            reasoningId = "";
            return;
          case "TEXT_MESSAGE_CONTENT": {
            if (!thoughtStream) {
              emit(packet);
              const rawDelta = (packet as { delta?: unknown }).delta;
              if (ttsAutoReadActive && !ttsAutoReadSettled && typeof rawDelta === "string" && rawDelta) {
                ttsAutoRead?.pushAutoReadDelta(executionId, rawDelta);
              }
              return;
            }
            const chunk = packet as { type: string; delta?: string };
            const incoming = typeof chunk.delta === "string" ? chunk.delta : "";
            const visible = clockStream?.push(thoughtStream.push(incoming)) ?? thoughtStream.push(incoming);
            forwardEmbeddedReasoning(thoughtStream.takeThinking());
            if (visible) {
              endEmbeddedReasoning();
              forwardTextStart();
              emit({ ...chunk, delta: visible });
              if (ttsAutoReadActive && !ttsAutoReadSettled) {
                ttsAutoRead?.pushAutoReadDelta(executionId, visible);
              }
            }
            return;
          }
          case "TEXT_MESSAGE_END": {
            if (thoughtStream) {
              const buffered = clockStream?.push(thoughtStream.flush()) ?? thoughtStream.flush();
              const clockRemainder = clockStream?.finish() ?? "";
              forwardEmbeddedReasoning(thoughtStream.takeThinking());
              if (buffered || clockRemainder) {
                endEmbeddedReasoning();
                forwardTextStart();
                const tailDelta = `${buffered}${clockRemainder}`;
                emit({ type: "TEXT_MESSAGE_CONTENT", delta: tailDelta, threadId: threadKey, runId: executionId });
                if (ttsAutoReadActive && !ttsAutoReadSettled) {
                  ttsAutoRead?.pushAutoReadDelta(executionId, tailDelta);
                }
              }
              thoughtStream = null;
              clockStream = null;
            }
            endEmbeddedReasoning();
            if (bodyOpened) emit(packet);
            withheldStart = null;
            bodyOpened = false;
            return;
          }
          default:
            emit(packet);
        }
      },
      error: (failure) => {
        abortTtsAutoRead();
        endEmbeddedReasoning();
        thoughtStream = null;
        withheldStart = null;
        bodyOpened = false;
        const safe = publicRunFailure(failure);
        const { code: failureCode, source: failureSource } = safe;
        console.error("[AgUiBridge] run failed:", { runId: executionId, ...safe });
        telemetry.dump();
        const failedOutcome: FireflyRunTerminalResult = {
          status: "runtime_error",
          reason: failureCode,
          errorSource: failureSource,
          externalEffectsMayContinue: true,
        };
        if (!gate.trySettle(failedOutcome)) {
          if (deferredTerminal) {
            emit(deferredTerminal);
            deferredTerminal = null;
          }
          const priorOutcome = gate.get();
          if (priorOutcome) {
            activePendingTurns?.settleTerminal(executionId, {
              status: priorOutcome.status, durationMs: Date.now() - beganAt,
            });
          }
          cleanupRunState();
          persistMainTerminal();
          return;
        }
        beginMainSettlement();
        activePendingTurns?.settleTerminal(executionId, {
          status: "runtime_error", durationMs: Date.now() - beganAt,
        });
        emit({
          type: "RUN_ERROR", message: failureCode, code: failureCode, errorSource: failureSource,
          threadId: threadKey, runId: executionId,
        });
        cleanupRunState();
        persistMainTerminal();
      },
      complete: async () => {
        ordinaryCompleted=true;
        telemetry.mark("agent_run_complete");
        cleanupRunState();
        if (!gate.isSettled()) {
          const unconfirmed = Boolean(side) || Boolean(runOptions.controlledResponses)
            && (!settlementPort || controlledSettlement(settlementPort).get() !== "success");
          const fallback: FireflyRunTerminalResult = unconfirmed
            ? { status: "runtime_error", reason: "MEMORY_CONTEXT_SETTLEMENT_UNKNOWN", externalEffectsMayContinue: false }
            : { status: "success", externalEffectsMayContinue: false };
          gate.trySettle(fallback);
          if (unconfirmed) {
            emit({
              type: "RUN_ERROR", message: "MEMORY_CONTEXT_SETTLEMENT_UNKNOWN", code: "MEMORY_CONTEXT_SETTLEMENT_UNKNOWN",
              threadId: threadKey, runId: executionId,
            });
          }
          deferredTerminal = { type: "RUN_FINISHED", threadId: threadKey, runId: executionId, result: fallback };
        }
        beginMainSettlement();
        const finalState = gate.get();
        const succeeded = finalState?.status === "success";
        if (ttsAutoReadActive && !ttsAutoReadSettled) {
          ttsAutoReadSettled = true;
          if (succeeded) {
            void ttsAutoRead?.finishAutoReadRun(executionId);
          } else {
            ttsAutoRead?.abortAutoReadRun(executionId);
          }
        }
        if (finalState) {
          activePendingTurns?.settleTerminal(executionId, {
            status: finalState.status, durationMs: Date.now() - beganAt,
          });
        }
        try {
          if (!conversationOnly && !side && runner.lastResult && succeeded) {
            const response = runner.lastResult;
            const extras = runOptions.codeWritePilot ? undefined : await telemetry.track("on_run_finished", async () => finishTurn(response, userText, {
              source: "desktop",
              mode: conversationMode,
              conversationId,
              runId: executionId,
              modelProfileId: request.modelProfileId,
            }));
            // The local receipt only clears this run's learning route, and the
            // older controlled S route keeps its existing receipt callback.
            // An ordinary reply is notified by the durable saved callback below.
            if (!runOptions.codeWritePilot && (response.localSettlement||runOptions.controlledResponses)) void runWithUsageAttribution(
              { feature: "memory" }, async () => memory?.onTurnSucceeded?.({ sessionId: conversationId, runId: executionId,
                ...(response.localSettlement?{localSettlement:response.localSettlement}:{}) }),
            ).catch(() => undefined);
            if (conversationMode !== "code" && extras?.sticker !== undefined) {
              emit({ type: "CUSTOM", name: "firefly.sticker", value: extras.sticker, threadId: threadKey, runId: executionId });
            }
            if (!response.localSettlement && !isControlled && !runOptions.codeWritePilot && memory?.retiresLegacyHistoryIndex !== true) {
              void indexConversationTurn(request.sessionId || "default", userText, response.reply);
            }
            if (!response.localSettlement && learningSpace && (!learnWorkspaceCurrent||learnWorkspaceCurrent())) {
              const learningAdapter = getAdapterForConfig({
                provider: runOptions.settings.provider,
                baseUrl: runOptions.settings.baseUrl,
                model: runOptions.settings.model,
                apiKey: runOptions.settings.apiKey,
              });
              const answers = takeQuizEvidenceForRun(executionId);
              void runLearnPostTurnHook({
                workspace: learningSpace,
                ...(learnWorkspaceCurrent?{currentWorkspace:learnWorkspaceCurrent}:{}),
                accessLevel: runOptions.permissionMode === "allow_all" ? "full" : getCurrentLevel(),
                adapter: learningAdapter,
                cfg: {
                  provider: runOptions.settings.provider,
                  baseUrl: runOptions.settings.baseUrl,
                  model: runOptions.settings.model,
                  apiKey: runOptions.settings.apiKey,
                },
                systemPrompt: runOptions.soulSystemBaseContent ?? "",
                userMessage: userText,
                assistantMessage: response.reply,
                quizEvidence: answers.length > 0 ? answers : undefined,
              });
            }
          }
        } catch (failure) {
          console.warn("[AgUiBridge] 副作用失败（不影响结果）:", failure);
        }
        if (readScopes.length > 0) {
          try {
            const recorded = await getConversationTranscriptStore(app.getPath("userData")).read(conversationId);
            const evidence = evaluateWorkFileEvidence({
              runId: executionId, scopes: readScopes, entries: recorded.entries, isCurrent: isWorkReadScopeCurrent,
            });
            emit({ type: "CUSTOM", name: "firefly.workRead", value: evidence, threadId: threadKey, runId: executionId });
          } catch (failure) {
            console.error("[AgUiBridge] Work 读取证据核对失败:", failure);
          }
        }
        if (finalState?.status === "runtime_error") {
          deferredTerminal = null;
        } else if (deferredTerminal) {
          emit(deferredTerminal);
          deferredTerminal = null;
        }
        if (!conversationOnly && conversationMode === "code" && succeeded && runner.lastResult?.localSettlement!=="memory-forget") {
          startPlanReviewFlow({ sessionId: conversationId, threadId: threadKey, runId: executionId, authority:originScope,send: emit });
        }
        const proof=succeeded?await captureCurrentTurnProof().catch(()=>undefined):undefined;
        persistMainTerminal(proof);
        telemetry.dump();
      },
    });
    if (!gate.isSettled()) {
      runsById.set(executionId, {
        subscription: streamSubscription, endLifecycle, abortController: abortSource, cancel: cancelRun,
      });
    }
    semanticPreparations.delete(executionId);
    return { success: true, runId: executionId, ...(ordinaryResume&&request.resumeFromRunId?{resumedFromRunId:request.resumeFromRunId}:{}), ...(identity ? { mainOwnsTerminal: true } : {}), ...(codeTurn ? {observedCodeTurn:true as const} : {}) };
  });
  routes.handle(IPC.AGUI_RUN, (invocation, payload) => startRun(invocation, payload));

  routes.handle(IPC.AGUI_CANCEL, (notice, runId?: string) => {
    const cancelSemantic=(execution:string):void=>{
      const owner=semanticPreparations.get(execution),target=activeChatTargetRegistry.getActive();
      if(owner&&owner.origin===notice.sender&&!!owner.frame&&notice.senderFrame===owner.frame&&owner.origin.mainFrame===owner.frame
        &&target?.sessionId===owner.sessionId&&target.webContentsId===owner.origin.id&&runsByConversation.get(owner.sessionId)?.runId===execution)
        owner.cancel();
    };
    const abortRun = (execution: string): void => {
      if (isSideRunId(execution)) return;
      const running = runsById.get(execution);
      if (running && !running.abortController.signal.aborted) running.cancel();
      cancelPendingChoicesForRun(execution);
      cancelPendingApprovalsForRun(execution);
      cancelPendingQuizzesForRun(execution);
    };
    if (runId) {
      cancelSemantic(runId);
      abortRun(runId);
    } else {
      for(const execution of [...semanticPreparations.keys()])cancelSemantic(execution);
      for (const execution of [...runsById.keys()]) abortRun(execution);
    }
    return true;
  });

  routes.handle(IPC.CHATS_PENDING_ADJUST, (invocation: IpcMainInvokeEvent, data: unknown) => {
    const adjustment = data as { sessionId?: unknown; messageId?: unknown };
    const conversation = typeof adjustment?.sessionId === "string" ? adjustment.sessionId : "";
    const message = typeof adjustment?.messageId === "string" ? adjustment.messageId : "";
    if (!conversation || !message) return { ok: false, error: "invalid-payload" };
    if (isPrivateSideSession(conversation)) return { ok: false, error: "session-not-found" };
    const saved = chatsStore.getSession(conversation);
    if (!saved) return { ok: false, error: "session-not-found" };
    const owner = runsByConversation.get(conversation);
    if (!owner) {
      return { ok: false, error: "no-active-run", queue: chatsStore.getPendingMessages(conversation) ?? [] };
    }
    const savedMode = saved.mode ?? (saved.purpose === "proactive-chat" ? "chat" : "work");
    if (savedMode === "chat") {
      return { ok: false, error: "no-safe-next-step", queue: chatsStore.getPendingMessages(conversation) ?? [] };
    }
    const marked = chatsStore.markPendingAdjust(conversation, message, owner.runId);
    if (marked.ok) broadcastChatsChanged(invocation.sender);
    return marked;
  });
  return Object.freeze({
    async startSide(invocation: IpcMainInvokeEvent, pageTargetKey: string, side: SideAguiRunRequest): Promise<AguiRunAck> {
      if (!isLiveSideChatLease(side?.lease, invocation, pageTargetKey) || side.signal.aborted)
        throw Error("SIDE_CHAT_UNAVAILABLE");
      const session = chatsStore.getSession(side.lease.sessionId);
      const user = session?.messages.at(-2), answer = session?.messages.at(-1);
      if (!session || !isPrivateSideSession(session.id) || !ephemeralConversations.has(session.id)
          || session.temporary !== true || session.mode !== "chat" || session.purpose || session.workspaceBinding
          || session.modelProfileId !== side.lease.modelProfileId || user?.role !== "user" || user.id !== side.userTurnId
          || answer?.role !== "model" || answer.id !== side.assistantTurnId || answer.answersUserMessageId !== user.id
          || answer.content !== "" || answer.runSnapshot || session.messages.some(row => row.attachments?.length || row.modelContext))
        throw Error("SIDE_CHAT_UNAVAILABLE");
      return startRun(invocation, {
        sessionId: session.id, userTurnId: user.id, assistantTurnId: answer.id,
        modelProfileId: side.lease.modelProfileId, mode: "chat", executionMode: "chat",
        workspaceBindingSessionId: null, useTranscriptContext: true,
        messages: session.messages.slice(0, -1).map(row => ({ role: row.role, content: row.content, at: row.at })),
      } satisfies AguiRunInput, side);
    },
  });
}
