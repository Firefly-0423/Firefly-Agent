import {activateObservedCodeRuntime} from "../loop/observed-code-runtime";
import type { BaseEvent } from "@ag-ui/core";
import { createSecondaryModelTasks } from "../../model/providers/secondary-model-tasks";
import { loadModelSettings } from "../../model/config/model-settings";
import { runAgentLoop } from "../loop";
import type { AgentLoopEvent, AgentLoopInput, AgentLoopResult } from "../loop";
import { readTranscriptSinkBinding } from "../loop/transcript-sink";
import type { RunResult, FireflyRunOptions, RunModelSettings } from "./firefly-agent";
import type { ToolCallResult } from "../../tooling/registry/tool-call-types";
import { mapTerminateReason, mapTerminateReasonToTerminal } from "./adapter/terminal-mapper";
import { app } from "electron";
import path from "node:path";
import { resolveGitExecutable } from "../../platform/git/git-executable";
import { inspectGitWriteWorkspace, repositoryTaskWriteLeases, unboundTaskWriteWorkspace, type RepositoryWriteLease } from "../../platform/git/task-write-leases";
import { getCurrentLevel } from "../../platform/permission/permission";
import { isCodePilotLocalModel } from "./code-write-pilot-run";
import { runInTaskModelBudget } from "../../model/context/task-model-budget";
import { ContextError } from "../../model/context/context-contracts";
import { publicRunFailure } from "../../../shared/run-failure";
import { openTaskModelBudget } from "./task-model-budget-owner";
import { reviewTargetVersion, getRunReviewTracker } from "../review/run-review-tracker";
import type { ReviewRunStatus } from "../../../shared/review-types";
import { sendAgentLoopEventAsAgui } from "./adapter/event-mapper";
import { completePlanRun } from "./adapter/plan-lifecycle";
import { admitQueuedPlanAtDispatch, prepareAgentLoopRun } from "./adapter/run-preparation";
import {workCodeRecoveryReason} from "../loop/run-continuity";
import { appendRunFact } from "./adapter/prompt-builder";
import { getApprovedPlan } from "../tools/plan-mode";
import { prepareToolRuntime } from "./adapter/tool-runtime";
import { desktopToolId } from "./desktop-control-owner";
import { DESKTOP_OPERATOR_MAX_WINDOW } from "./desktop-operator-window";
import { logger, LogTag } from "../../base/logging/logger";
export { mapTerminateReasonToTerminal } from "./adapter/terminal-mapper";
export { buildAgentLoopPromptLayers, buildAgentLoopSystemPrompt, materializeAgentLoopStartTranscript } from "./adapter/prompt-builder";
export { sendAgentLoopEventAsAgui, sendTaskLifecycleAsAgui } from "./adapter/event-mapper";
export { filterToolsForConversationMode } from "./adapter/run-preparation";

const DESKTOP_BACKGROUND_FAILURE_REPLIES = {
  E_DESKTOP_BACKGROUND_NOT_APPROVED: "三月七没有获得本次后台控制授权，未进行桌面操作。",
  E_DESKTOP_WINDOW_SELECTION_CANCELLED: "三月七没有选定窗口，未进行桌面操作。",
  E_DESKTOP_WINDOW_SELECTION_CHANGED: "选中的窗口已关闭或变化，三月七没有进行桌面操作。请重新确认目标窗口。",
  E_DESKTOP_WINDOW_LIST_UNAVAILABLE: "三月七没能列出可选窗口，未进行桌面操作。",
  E_DESKTOP_BACKGROUND_OBSERVATION_UNAVAILABLE: "三月七没能读取已选窗口，未发送任何点击或输入。",
  E_DESKTOP_BACKGROUND_ACTION_OBSERVATION_FAILED: "三月七已确认桌面写入，但复看窗口失败；请直接核对目标窗口，不要重复操作。",
  E_DESKTOP_BACKGROUND_ACTION_UNKNOWN: "三月七的桌面动作效果未知；请直接核对目标窗口，不要重试。",
} as const;

let gitExecutable: ReturnType<typeof resolveGitExecutable> | undefined;
function taskGitExecutable() {
  const bundledPath = app.isPackaged ? path.join(process.resourcesPath, "mingit", "cmd", "git.exe")
    : path.join(app.getAppPath?.() ?? process.cwd(), "resources", "mingit", "cmd", "git.exe");
  return gitExecutable ??= resolveGitExecutable({ systemCommand: "git", bundledPath });
}
export async function runAgentLoopWithAdapter(options: FireflyRunOptions, signal: AbortSignal, sendBaseEvent: (event: BaseEvent) => void): Promise<RunResult> {
  const march7 = options.desktopOperatorRequest !== undefined;
  if (march7) options = { ...options, settings: {
    ...options.settings, contextWindowTokens: Math.min(options.settings.contextWindowTokens, DESKTOP_OPERATOR_MAX_WINDOW),
    googleContextCaching: false, responsesNativeCompaction: false,
  } };
  if (!march7 && options.memoryRun && options.transcriptSink) options = { ...options, transcriptSink: options.memoryRun.bindSink(options.transcriptSink) };
  const strict = Boolean(options.workspaceAutoPermit);
  // Only the ordinary desktop Work/Code owner can open this task policy. Child
  // model calls inherit it; channel/plugin/strict workspace runs retain their own boundaries.
  const scopedTask = (options.conversationMode === "work" || options.conversationMode === "code")
    && !options.channelToolsOnly && !options.usagePluginId && !strict;
  const pilot = options.codeWritePilot;
  // An invalid selection blocks this run; it is not permission to take an
  // unscoped writer lease or re-use an earlier run's approval.
  const alive = () => Boolean(pilot && scopedTask && options.conversationMode === "code"
    && options.conversationId === pilot.sessionId && options.runId === pilot.runId
    && options.resolvedWorkspaceRoot === pilot.root && !options.resumeFromRunId && !options.controlledResponses
    && options.approvals !== "refuse" && options.permissionMode !== "allow_all" && getCurrentLevel() === "per-action"
    && pilot.isCurrent());
  const combined = pilot && !pilot.signal.aborted ? AbortSignal.any([signal, pilot.signal]) : signal;
  const preparation = await prepareAgentLoopRun(options, signal, { deferApprovedPlanUntilLease: scopedTask });
  let plan = preparation.planState;
  const { messageId: message, runId: run, threadId: thread, vendorConfig: vendor, tools: enabled, runStore: journal,
    recovered: resume, promptLayers: layers, agentLoopPromptLayers: requestLayers, systemPrompt: prefix, runMessages: history } = preparation;
  if (preparation.desktopOperatorBlocked) {
    const reply = preparation.desktopOperatorBlocked;
    if (signal.aborted) {
      journal.markTerminal(run, "cancelled");
      return { reply: "", toolResults: [], completionReason: mapTerminateReason("cancelled"),
        terminal: mapTerminateReasonToTerminal("cancelled"), totalUsage: undefined };
    }
    journal.markTerminal(run, "failed");
    await options.transcriptSink?.appendAssistant({ message: { role: "assistant", content: reply }, roundId: "march7-unavailable" });
    await options.transcriptSink?.checkpoint();
    if (!signal.aborted) sendAgentLoopEventAsAgui({ type: "final_answer", content: reply }, message, thread, run, sendBaseEvent);
    return { reply, toolResults: [], completionReason: mapTerminateReason("error"),
      terminal: mapTerminateReasonToTerminal("error"), totalUsage: undefined };
  }
  let writer: RepositoryWriteLease | undefined;
  const runtime = prepareToolRuntime({ options, signal: combined, prepared: preparation, sendBaseEvent,
    ...(pilot ? { pilot: { alive, directory: pilot.directory, assertTarget: (file: string) => {
      if (!writer || !alive() || combined.aborted) throw Error("CODE_WRITE_PILOT_STALE");
      writer.assertTarget(file);
    } } } : {}),
  });
  const { toolContext: context, checkPermission: permission, toolOutputStore: outputStore, agentExecutor: executeAgent, agentDefinitions: agents } = runtime;
  if (march7 && !runtime.desktopOperatorModel) {
    await runtime.closeDesktop();
    journal.markTerminal(run, "failed");
    throw new Error("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
  }
  let deliveredInsertions = 0;
  let activeJournalRun=run, activeSink=options.transcriptSink;
  const invocation: AgentLoopInput = {
    ...(options.privateSide&&options.prepareSessionModelChange?{prepareSessionModelChange:(round:number)=>{
      const pending=options.prepareSessionModelChange!(round);
      return pending?.then(change=>{
        if(!change.memoryRun||!change.transcriptSink)throw Error("SIDE_MODEL_UNAVAILABLE");
        const binding=readTranscriptSinkBinding(change.transcriptSink);
        if(binding.conversationId!==thread||binding.runId===activeJournalRun||!binding.runId.startsWith("side-run-"))
          throw Error("SIDE_MODEL_UNAVAILABLE");
        return {...change,activate(){
          change.validateCurrent();
          const prior=journal.get(activeJournalRun);
          if(!prior||prior.status!=="running")throw Error("SIDE_MODEL_UNAVAILABLE");
          const {reasoning:_oldReasoning,...request}=prior.request;
          journal.create({conversationId:thread,runId:binding.runId,messages:change.messages,
            request:{...request,provider:change.vendorConfig.provider,model:change.vendorConfig.model,
              contextWindowTokens:change.contextWindowTokens}});
          journal.markTerminal(activeJournalRun,"completed");
          activeJournalRun=binding.runId;
          change.activate();
          activeSink=change.memoryRun!.bindSink(change.transcriptSink!);
        }};
      });
    }}:{}),
    lifecycleHooks: options.lifecycleHooks,
    ...(!strict && !march7 && !pilot && !options.usagePluginId && !options.channelToolsOnly && !options.allowedBuiltinToolIds && options.refreshScopedExternalTools && runtime.updateExternalAdmission ? {
      refreshScopedExternalTools:()=>{const fresh=options.refreshScopedExternalTools!();runtime.updateExternalAdmission!(fresh);return fresh;},
    }:{}),
    currentScopedExternalTools:options.currentScopedExternalTools,
    externalToolTier: options.settings.harnessTier,
    ...(options.settings.meterRates ? { meterRates: options.settings.meterRates } : {}),
    disableExternalDisclosure: Boolean(strict || march7 || pilot || options.usagePluginId || options.channelToolsOnly || options.allowedBuiltinToolIds),
    ...(!strict && !march7 && !pilot && !options.usagePluginId && !options.channelToolsOnly && !options.allowedBuiltinToolIds && options.conversationId ? {
      disclosureSessionKey: JSON.stringify([options.conversationId, options.conversationMode, options.resolvedWorkspaceRoot ?? '', options.permissionMode, plan ?? '', vendor.provider, vendor.baseUrl, vendor.model]),
    } : {}),
    conversationMode: options.conversationMode,
    ...(preparation.ordinaryContinuation?{trackTaskContinuation:true as const}:{}),
    systemPrompt: prefix,
    promptLayers: requestLayers,
    ...(!march7 && !strict && !pilot && options.collectTurnPluginContext ? { collectTurnPluginContext: options.collectTurnPluginContext } : {}),
    usageParts: layers.usageParts,
    messages: history,
    runId: run,
    ...(preparation.initialState ? { initialState: preparation.initialState } : {}),
    ...(resume ? { initialCache: resume.cache } : {}),
    tools: enabled,
    ...(march7 ? { allowedBuiltinToolIds: new Set<string>() } : pilot ? { allowedBuiltinToolIds: new Set(["update_todo", "read_tool_result", "load_artifact"].filter(
      id => !options.allowedBuiltinToolIds || options.allowedBuiltinToolIds.has(id))) }
      : options.allowedBuiltinToolIds ? { allowedBuiltinToolIds: options.allowedBuiltinToolIds } : {}),
    vendorConfig: vendor,
    ...(!march7 && !pilot && options.settings.summarizerProfileId ? {
      summarizeForProfile: createSecondaryModelTasks(options.settings, loadModelSettings).summarize,
    } : {}),
    config: {
      ...(march7 ? { maxParallelToolCalls: 1, maxRounds: options.maxToolRounds && options.maxToolRounds > 0 ? Math.min(options.maxToolRounds, 24) : 24 } : {
        ...(options.maxParallelToolCalls !== undefined ? { maxParallelToolCalls: options.maxParallelToolCalls } : {}),
        ...(options.maxToolRounds !== undefined ? { maxRounds: options.maxToolRounds } : {}),
      }),
      ...(options.modelRequestTimeoutMs !== undefined ? { modelRequestTimeoutMs: options.modelRequestTimeoutMs } : {}),
      ...(options.runTimeoutMs !== undefined ? { totalTimeoutMs: options.runTimeoutMs } : {}),
      ...(options.settings.contextWindowTokens !== undefined ? { contextWindowTokens: options.settings.contextWindowTokens } : {}),
      targetCompactWindowTokens: options.targetCompactWindowTokens,
      profileTargetCompactTokens: options.settings.profileTargetCompactTokens,
      globalTargetCompactTokens: options.settings.globalTargetCompactTokens,
    },
    signal: runtime.signal,
    quiesceExecution: runtime.quiesceExecution,
    ...(march7 ? {} : { takeDesktopImage: runtime.takeDesktopImage }),
    onEvent: (event: AgentLoopEvent) => {
      if (!runtime.signal.aborted && (!march7 || event.type === "context_usage"))
        sendAgentLoopEventAsAgui(event, message, thread, run, sendBaseEvent);
    },
    onCheckpoint: (checkpoint) => {
      if (march7) return;
      journal.checkpoint(activeJournalRun, {
        messages: checkpoint.messages, state: checkpoint.state, toolOutputs: checkpoint.toolOutputs, rounds: checkpoint.rounds, cache: checkpoint.cache,
        insertions: checkpoint.insertions,
      });
      if (options.onRunInsertionsCheckpointed && checkpoint.insertions.length > deliveredInsertions) {
        deliveredInsertions = checkpoint.insertions.length;
        options.onRunInsertionsCheckpointed();
      }
    },
    onToolsPlanned: (events) => { journal.recordTools(activeJournalRun, events.map((event) => ({ toolCallId: event.toolCallId, toolName: event.toolName, sideEffect: event.toolSideEffect, ...(event.externalTargetFingerprint?{externalTargetFingerprint:event.externalTargetFingerprint}:{}), status: event.status }))); },
    onToolLifecycle: (event) => { const effectKey="completedEffectKey" in event&&typeof event.completedEffectKey==="string"&&/^sha256:[a-f0-9]{64}$/.test(event.completedEffectKey)?event.completedEffectKey:undefined;
      const jobId="backgroundJobId" in event&&typeof event.backgroundJobId==="string"&&/^[a-zA-Z0-9._-]{1,160}$/.test(event.backgroundJobId)?event.backgroundJobId:undefined; journal.recordTool(activeJournalRun, { toolCallId: event.toolCallId, toolName: event.toolName, sideEffect: event.toolSideEffect, ...(event.externalTargetFingerprint?{externalTargetFingerprint:event.externalTargetFingerprint}:{}), ...(event.toolName==="confirm_uncertain_effect" && event.status==="committed" && event.confirmedEffectId ? {confirmedEffectId:event.confirmedEffectId}:{}), ...(event.status==="committed"&&effectKey?{completedEffectKey:effectKey}:{}), ...(event.status==="committed"&&jobId?{backgroundJobId:jobId}:{}), status: event.status }); },
    onCompactionLifecycle: (event) => journal.recordCompaction(activeJournalRun, event),
    ...(march7 ? { onToolFinished(event) {
      // Stop only after the tool receipt was settled; no further model turn may mask the first failure.
      if (event.toolId === desktopToolId && runtime.desktopBackgroundFailure()) runtime.quiesceExecution();
    } } : !strict && !pilot && options.onToolFinished ? { onToolFinished: options.onToolFinished } : {}),
    ...(!march7 && options.pollRunAdjustments ? { pollRunAdjustments: options.pollRunAdjustments } : {}),
    requestUserClarification: !march7 && !strict && options.requestUserClarification ? (card) => options.requestUserClarification!(card as never, runtime.signal) : undefined,
    includeInteractiveTools: march7 || strict || pilot ? false : options.interactiveTools,
    planState: plan,
    approvedPlan:preparation.approvedPlan,
    toolContext: context,
    ...(!march7 ? { toolOutputStore: outputStore, executionLedger: options.executionLedger } : {}),
    checkPermission: permission,
    routeDesktopObservation: runtime.routeDesktopObservation,
    agentExecutor: executeAgent,
    agentDefinitions: agents,
    ...(runtime.delegationRouting ? { delegationRouting: runtime.delegationRouting } : {}),
    ...(!march7 && options.transcriptSink ? { transcriptSink: options.transcriptSink } : {}),
    ...(march7 ? { memoryRun: runtime.desktopOperatorModel } : options.memoryRun ? { memoryRun: options.memoryRun } : {}),
  };
  let enteredLoop = false;
  const execute = async () => {
    try {
      if (pilot) {
        if (!isCodePilotLocalModel(options.settings)) throw Error("CODE_WRITE_PILOT_LOCAL_MODEL_REQUIRED");
        if (!alive() || !context.execution) throw Error("CODE_WRITE_PILOT_STALE");
        writer = await repositoryTaskWriteLeases.acquire(pilot.workspace, pilot.scope, runtime.signal);
        if (!alive()) throw Error("CODE_WRITE_PILOT_STALE");
      } else if (scopedTask && !march7) {
        const workspace = context.resolvedWorkspaceRoot
          ? await inspectGitWriteWorkspace(context.resolvedWorkspaceRoot, await taskGitExecutable(), runtime.signal)
          : unboundTaskWriteWorkspace();
        writer = await repositoryTaskWriteLeases.acquire(workspace, undefined, runtime.signal);
      }
      const runLoop = () => {
        if(preparation.ordinaryContinuation&&options.resumeFromRunId&&!options.workCodeContinuation?.current())throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
        enteredLoop = true;
        return runAgentLoop(invocation);
      };
      if (!scopedTask) return await runLoop();
      runtime.signal.throwIfAborted();
      if (preparation.queuedApprovedPlan) {
        const admitted = await admitQueuedPlanAtDispatch(options, preparation, runtime.signal);
        plan = invocation.planState = admitted.planState;
        invocation.approvedPlan=admitted.approvedPlan;
        invocation.messages = admitted.runMessages;
        invocation.tools = admitted.tools;
        if (plan !== "EXECUTING" && invocation.delegationRouting) {
          const routing = invocation.delegationRouting;
          const capabilities = routing.capabilities.filter(entry => entry.id !== "coder");
          invocation.delegationRouting = capabilities.length ? { ...routing, capabilities } : undefined;
        }
      }
      if (pilot) {
        if (!alive()) throw Error("CODE_WRITE_PILOT_STALE");
        invocation.messages = appendRunFact(invocation.messages, run, "run_start",
          "[CODE_WRITE_PILOT]\n本轮只可对工作树下这个用户选定的现有相对目录使用 write_file："
          + JSON.stringify(pilot.relativeDirectory)
          + "。每次只处理单个普通文件，不建立目录，不转派。试点选址或已批准计划不等于批准写文件。");
        journal.checkpoint(run, { messages: invocation.messages });
      }
      const budget = openTaskModelBudget(journal, run, thread, options.settings.contextWindowTokens);
      const releaseReviewBudget = !options.privateSide && !march7 && options.conversationMode === "code" && !pilot && !options.controlledResponses
        ? options.publishLocalCodeReviewBudget?.(budget) : undefined;
      const observations=!options.privateSide&&options.conversationMode==="code" && !pilot && !strict && !march7 && !options.resumeFromRunId
        && !options.controlledResponses && !options.usagePluginId && !options.channelToolsOnly
        ?activateObservedCodeRuntime(invocation,signal,()=>!!writer && !runtime.signal.aborted):undefined;
      try { return await runInTaskModelBudget(budget, runLoop); }
      finally { observations?.end();releaseReviewBudget?.(); }
    } finally {
      // Releasing a lease before the existing owner drain would let later tasks
      // enter while this one's retained work/desktop operation may still be active.
      try { await runtime.closeDesktop(); }
      finally { writer?.release(); writer = undefined; }
    }
  };
  let completed = await execute().catch((error): AgentLoopResult => {
    if ((scopedTask || pilot) && !enteredLoop) {
      // The run journal already exists. Fall through to the normal interrupt,
      // review, plan, and transcript closure, without entering the model/tool loop.
      const finalState = preparation.initialState ?? { todoItems: [], uncertainEffects: [] };
      const externalEffectsMayContinue = finalState.uncertainEffects.length > 0;
      const unopened = { rounds: 0, terminated: true, finalState, finalAnswer: "" };
      if (runtime.signal.aborted)
        return { ...unopened, terminateReason: "cancelled",
          terminal: { status: "cancelled", reason: "user_cancelled", externalEffectsMayContinue } };
      const failure = publicRunFailure(error, error instanceof ContextError ? "context" : "runtime");
      return { ...unopened, terminateReason: "error", failure,
        terminal: { status: "runtime_error", reason: failure.code, errorSource: failure.source, externalEffectsMayContinue } };
    }
    if (march7) journal.markTerminal(activeJournalRun, "failed");
    else if (runtime.foregroundDesktopState().observed || preparation.foregroundDesktopRecovery)
      journal.markTerminal(activeJournalRun, "interrupted");
    throw error;
  });
  const desktopBackgroundFailure = runtime.desktopBackgroundFailure();
  const desktopTargetCurrent = () => !signal.aborted && options.desktopControlTargetSignal?.aborted === false
    && options.isDesktopControlCurrent?.() === true;
  // The existing loop quiesces this local run as a cancellation. Only the scoped
  // March 7 adapter promotes its own typed, settled desktop receipt.
  const postWriteDesktopFailure = desktopBackgroundFailure === "E_DESKTOP_BACKGROUND_ACTION_OBSERVATION_FAILED"
    || desktopBackgroundFailure === "E_DESKTOP_BACKGROUND_ACTION_UNKNOWN";
  const reportDesktopFailure = desktopBackgroundFailure !== undefined
    && (completed.terminateReason === "cancelled" || (postWriteDesktopFailure && completed.terminateReason === "error"))
    && desktopTargetCurrent();
  if (desktopBackgroundFailure && reportDesktopFailure) {
    const failure = publicRunFailure({ code: desktopBackgroundFailure });
    logger.warn(LogTag.Runtime, "desktop-operator.background-stopped", { code: failure.code });
    completed = { ...completed, terminateReason: "error", failure,
      finalAnswer: DESKTOP_BACKGROUND_FAILURE_REPLIES[desktopBackgroundFailure],
      terminal: { status: "runtime_error", reason: failure.code, errorSource: failure.source, externalEffectsMayContinue: postWriteDesktopFailure } };
  }
  const completionReason = mapTerminateReason(completed.terminateReason);
  const unresolved = completed.finalState.uncertainEffects.length > 0;
  let terminal = completed.terminal ?? mapTerminateReasonToTerminal(completed.terminateReason, unresolved, completed.failure);
  let status: "completed" | "cancelled" | "failed" = terminal.status === "success" ? "completed" : terminal.status === "cancelled" ? "cancelled" : "failed";
  if (terminal.status === "cancelled" || completed.terminateReason === "cancelled") {
    try { await activeSink?.closeInterruption({ reason: "user_cancel", runSession: journal.get(activeJournalRun) }); }
    catch (failure) {
      console.error("[AgentLoopAdapter] transcript interruption closure failed:", failure);
      terminal = { status: "runtime_error", reason: "transcript_interruption_closure_failed", externalEffectsMayContinue: true };
      status = "failed";
    }
  }
  const desktop = runtime.foregroundDesktopState();
  const canResumeDesktop = !march7 && (desktop.observed || preparation.foregroundDesktopRecovery)
    && (desktop.stopped || desktop.recoverable || status === "failed");
  const trustedOrdinary=preparation.ordinaryContinuation&&!canResumeDesktop&&!signal.aborted&&options.workCodeContinuation?.current()===true&&!journal.get(activeJournalRun)?.userStopRequested;
  const reason=trustedOrdinary ? workCodeRecoveryReason(options.conversationMode,terminal,completed.finalState.todoItems,false,
    !!completed.finalState.pendingShellJobIds?.length):undefined;
  const session = reason
    ? journal.markTerminal(activeJournalRun, "interrupted", reason)
    : journal.markTerminal(activeJournalRun, canResumeDesktop ? "interrupted" : status);
  try {
    const review = options.privateSide ? undefined : getRunReviewTracker(app.getPath("userData"));
    const reviewStatus: ReviewRunStatus = status;
    review?.finalizeReview(run, session.createdAt, reviewStatus,options.workspaceAuthority===undefined?undefined:file=>{
      const authority=options.workspaceAuthority;
      if(!authority?.directoryCurrent())return false;
      try{reviewTargetVersion(authority.binding.workspaceRoot,file,false);return true;}catch{return false;}
    });
  } catch (failure) { console.error("[AgentLoopAdapter] finalizeReview failed:", failure); }
  // This run must not complete a different plan approval that arrived while it was queued.
  const completedPlan = march7 || (pilot && !enteredLoop)
    || (invocation.approvedPlan && getApprovedPlan(thread) !== invocation.approvedPlan)
    || (preparation.queuedApprovedPlan && getApprovedPlan(thread) !== preparation.queuedApprovedPlan) ? undefined : plan;
  if (!march7)
    completePlanRun({ mode: options.conversationMode, threadId: thread, runId: run, runStatus: status, canResumeOrdinaryTask:!!reason&&session.recoveryReason===reason, planState: completedPlan, authority:options.workspaceAuthority, signal, send: sendBaseEvent });
  const toolResults: ToolCallResult[] = [];
  logger.info(LogTag.Runtime, `harness run complete, rounds=${completed.rounds} terminated=${completed.terminated} terminal=${terminal.status}`);
  const canPublishDesktopResult = () => !runtime.signal.aborted || (reportDesktopFailure && desktopTargetCurrent());
  if (march7 && canPublishDesktopResult() && completed.finalAnswer) {
    await options.transcriptSink?.appendAssistant({
      message: { role: "assistant", content: completed.finalAnswer }, roundId: "march7-result",
    });
    if (canPublishDesktopResult())
      sendAgentLoopEventAsAgui({ type: "final_answer", content: completed.finalAnswer }, message, thread, run, sendBaseEvent);
  }
  try { await activeSink?.checkpoint(); }
  catch (failure) { if(options.privateSide)console.error("[ConversationTranscriptStore] private side snapshot checkpoint failed");
    else console.error("[ConversationTranscriptStore] snapshot checkpoint failed:",failure); }
  return { reply: completed.finalAnswer, toolResults, completionReason, terminal, totalUsage: undefined };
}
