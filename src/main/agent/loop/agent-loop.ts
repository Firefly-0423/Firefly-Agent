import { assertPlanForRun, getApprovedPlan,getPlanState } from "../tools/plan-mode";
import {codeDeclares,freezeCodeFacts} from "./observed-code-runtime";
import {mergeInboundTaint} from "../governance/inbound-injection-probe";
import {canUseOpaqueReceiptCompaction} from "../../model/prompt/tool-receipt-budget";
import { emitPreCompact, emitPostCompact } from "./lifecycle-hooks";
import { fitLocalContextReserves } from "../../../shared/context-window";
import { isLocalModelEndpoint } from "../../../shared/custom-endpoint-state";
import { promptTokensOf } from "./context-usage";
import type { ToolSpec, ToolCall, ChatResponse, ChatMessage } from "../../model/providers/types";
import { getAdapterForConfig } from "../../model/providers";
import { compactResponsesHistory, hasResponsesCompaction, isOfficialOpenAIEndpoint, supportsNativeResponsesCompaction } from "../../model/providers/responses-adapter";
import { causeCodes } from "../../model/providers/error-chain";
import type { RunAdjustmentMessage, RunAdjustmentPoll, RunInsertionReceipt, AgentLoopResult, AgentLoopInput, AgentLoopConfig, AgentLoopCacheState, AgentState } from "./types";
import { ArtifactTurnWindow, canReadArtifacts, LOAD_ARTIFACT_TOOL_ID } from "./tool-output/load-artifact";
import type { ToolOutputRef } from "./tool-output/tool-output-store";
import { INITIAL_AGENT_LOOP_CACHE_STATE, DEFAULT_AGENT_LOOP_CONFIG } from "./types";
import { DELEGATE_AGENT_TOOL_ID, getAgentLoopBuiltinToolSpecs } from "./builtin-tools";
import type { ToolDispatchContext } from "./tool-dispatcher";
import { computeTokenBudget, compressForAgentLoop, type TokenBudget } from "./compaction";
import { estimateTokens } from "./context-manager";
import { AutoCompactionFuse, clearOldToolPayloads, earliestProtectedToolIndex } from "../../model/context/working-context";
import { emitContextUsage, emitCacheDiagnostic } from "./agent-loop-observability";
import { StreamController } from "./stream-controller";
import { TimeoutClock } from "./timeout-clock";
import { buildCurrentTodoNotebookContext } from "./todo-working-notebook";
import { appendInternalTranscriptMessage, createInternalTranscriptMessage } from "../../model/prompt/internal-transcript";
import { callLLM, summarizeHistory } from "./agent-loop-llm";
import { currentTaskModelBudget } from "../../model/context/task-model-budget";
import { ChatTimeStreamPrefixFilter } from "../../model/text/chat-time-stream-filter";
import { canBatchLocalResearch, runToolRound, type ToolRoundOutcome } from "./tool-round";
import {workCodeBackgroundEffectId} from "./run-recovery";
import { TranscriptWriteError } from "./transcript-sink";
import { publicRunFailure, isRunFailureCode, type RunFailure, type RunFailureSource } from "../../../shared/run-failure";
import { AgentRuntimeError } from "../../model/errors/agent-runtime-error";
import { ContextError } from "../../model/context/context-contracts";
import { buildStableSystemPrefix, stablePromptFingerprint, type PromptLayers } from "../../model/prompt/prompt-layers";
import { logger, LogTag } from "../../base/logging/logger";
import { frameRunInsertion } from "./run-insertion-framing";

import { projectRetrievalMessages } from "./scoped-retrieval-evidence";
import { createSearchSendFrame } from "./search-observation";
import { retireScopedRetrievalReceipts } from "./transcript-sink";
import { createDisclosureCatalog, isExternalDefinition, type DisclosureCatalog, type DisclosureEpoch } from "../../tooling/registry/disclosure-catalog";
import { resolveHarnessTier } from "./turn-meter";
import { recordLlmSpan, withSpan } from "../../base/telemetry";
const sessionCatalogs = new Map<string, {number:number;snapshot:DisclosureEpoch;promptFingerprint:string}>();
const logTag = "[AgentLoop]";
export type AgentLoopRun = {
  deadlineExceeded?: boolean;
  executionSettlement?: Promise<void>;
  currentAssistantEntryId?: string;
  toolCallStartedAt: Map<string, number>;
  toolDispatchContext: ToolDispatchContext;
  askDispatchContext: ToolDispatchContext;
  toolExecutionFailure?: { error: unknown };
  checkpoint(): void;
  failure?: RunFailure;
  checkpointFailure?: string;
  rounds: number;
  /** The provider's usage for the last model request, for the context card; cleared when compaction rewrites history. */
  measuredUsage?: { inputTokens: number; outputTokens: number; messageCount: number };
  cache: AgentLoopCacheState;
  compactionFuse?: AutoCompactionFuse;
  toolOutputs: ToolOutputRef[];
  /** Receipts of inserted queue messages already in `messages`; saved with every checkpoint. */
  insertions: RunInsertionReceipt[];
  pluginContext?: { loaded: boolean; value?: string };
  messages: ChatMessage[];
  allToolSpecs: ToolSpec[];
  fullToolSpecs: ToolSpec[];
  observedMemoryGeneration?:number;
  refreshDisclosureEpoch?: () => void;
  disclosure?: DisclosureCatalog;
  disclosureRefs?: WeakMap<ToolCall,string>;
  /** Canonical model declarations for routed desktop observations. Execution uses the map key. */
  routedToolDeclarations?: WeakMap<ToolCall, ToolCall>;
  streamController: StreamController;
  clock: TimeoutClock;
  state: AgentState;
  config: AgentLoopConfig;
  input: AgentLoopInput;
};

export async function runAgentLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  if (input.memoryRun && input.transcriptSink) input = { ...input, transcriptSink: input.memoryRun.bindSink(input.transcriptSink) };
  const current = createRun(input);
  current.clock.setDeadlineHandler(() => {
    if (input.signal?.aborted) return;
    current.deadlineExceeded = true;
    input.quiesceExecution?.();
  });
  current.clock.startActive();
  materializeInitialContext(current);
  let returned = false;
  try {
    const terminal = await runAgentLoopRounds(current);
    syncMemoryDisclosureEpoch(current);
    returned = true;
    return terminal;
  } finally {
    current.clock.setDeadlineHandler(null);
    try { if (!returned) input.quiesceExecution?.(); }
    finally { try { await drainRunExecution(current); } finally { retireScopedRetrievalReceipts(current.input.transcriptSink); } }
  }
}
function failedStage(run: AgentLoopRun, cause: unknown, source: RunFailureSource, prefix = ""): Promise<AgentLoopResult> {
  const publicFailure = recordFailure(run, cause, source, prefix);
  return finishRun(run, prefix + publicFailure.code, true, "error");
}
/** Waits before retrying a blocked insertion, so a transient storage fault can clear. */
export const ADJUSTMENT_RETRY_DELAYS_MS = [200, 600] as const;

function waitForRetry(run: AgentLoopRun, ms: number): Promise<void> {
  const signal = run.input.signal;
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Pulls inserted queue messages before the next model request. Committed items enter the
 * context with a delivery receipt and are checkpointed first; a blocked item is retried a
 * bounded number of times before the request, and if it still cannot be committed the run
 * stops instead of answering without the user's supplement. Returns how many entered the
 * context, or the run's result when it must end here.
 */
async function acceptAdjustments(run: AgentLoopRun, firstPoll: Promise<RunAdjustmentPoll> | undefined, beforeFirstInsertion?: () => void): Promise<number | AgentLoopResult> {
  const host = run.input;
  let accepted = 0;
  for (let attempt = 0; ; attempt++) {
    const poll = attempt === 0 ? firstPoll : host.pollRunAdjustments?.();
    if (!poll) return accepted;
    let pulled: RunAdjustmentPoll;
    try { pulled = await poll; }
    catch (cause) { return failedStage(run, cause, "runtime", "插话提交失败："); }
    const fresh = pulled.delivered.filter((entry) => !run.insertions.some((receipt) => receipt.messageId === entry.id && receipt.revision === entry.revision));
    if (fresh.length > 0) {
      if (accepted === 0) beforeFirstInsertion?.();
      for (const entry of fresh) {
        run.messages.push({ role: "user", content: frameRunInsertion(entry.rawContent) });
        run.insertions.push({ messageId: entry.id, revision: entry.revision, sourceRunId: host.runId ?? "", round: run.rounds, order: run.insertions.length + 1 });
      }
      accepted += fresh.length;
      host.delegationRouting?.userScopeChanged();
      checkpoint(run);
      if (run.checkpointFailure) return checkpointFailed(run);
    }
    if (!pulled.blocked) return accepted;
    const { messageId, reason, retryable } = pulled.blocked;
    if (!retryable || attempt >= ADJUSTMENT_RETRY_DELAYS_MS.length) {
      return failedStage(run, new Error(`PENDING_ADJUST_BLOCKED:${messageId}:${reason}`), "runtime", "插话提交失败：");
    }
    await waitForRetry(run, ADJUSTMENT_RETRY_DELAYS_MS[attempt]);
    if (host.signal?.aborted) return abortedResult(run);
  }
}

function checkpointFailed(run: AgentLoopRun): Promise<AgentLoopResult> {
  return finishRun(run, `执行状态保存失败：${run.checkpointFailure}`, true, "error");
}
function rotateDisclosureEpoch(run:AgentLoopRun):void {
  run.cache={cacheEpoch:run.cache.cacheEpoch+1,epochReason:"compaction"};
  run.refreshDisclosureEpoch?.();
}
function syncMemoryDisclosureEpoch(run:AgentLoopRun,phase:"next_request"|"returned_response"="next_request"):void {
  const accepted=run.input.memoryRun?.getAcceptedCompactionGeneration?.();
  if(accepted!==undefined && accepted>(run.observedMemoryGeneration??0)){
    // The model replied against the previous advertised table. Revoke refs now, but never grant a tool it did not see.
    if(phase==="returned_response"){run.disclosure?.retireReferences();return;}
    run.observedMemoryGeneration=accepted;rotateDisclosureEpoch(run);
  }
}
/** A provider may only see its own fresh projection. Never replay an earlier provider's
 * tool payloads, native compaction frames, cache handles or response chain. The task's
 * clock, consumed rounds, effect ledger, and host-owned checkpoint identity do not restart.
 */
function applySessionModelChange(run:AgentLoopRun, change:import("./types").SessionModelChange):void {
  change.validateCurrent();
  const prior = run.input;
  // Current main memory-bound callers may not drop that capability as a fallback.
  if(prior.memoryRun && (!change.memoryRun || !change.transcriptSink))throw Error("SESSION_MODEL_REBIND_FAILED");
  const input:AgentLoopInput={...prior,vendorConfig:change.vendorConfig, messages:change.messages,
    memoryRun:change.memoryRun,transcriptSink:change.transcriptSink,
    ...(change.promptLayers?{promptLayers:change.promptLayers,systemPrompt:change.promptLayers.stablePrefix,collectTurnPluginContext:undefined}:{}),
    config:{...prior.config,contextWindowTokens:change.contextWindowTokens,profileTargetCompactTokens:undefined},
    initialState:run.state,initialCache:{cacheEpoch:run.cache.cacheEpoch+1,epochReason:"model_changed"},
    // Drop prior-provider artifact handles and model-bound history compaction.
    toolOutputStore:prior.toolOutputStore?.forNextModel?.(),summarizeForProfile:undefined,disclosureSessionKey:undefined,
    validateSessionModelSend:change.validateCurrent};
  if(change.memoryRun && change.transcriptSink)input.transcriptSink=change.memoryRun.bindSink(change.transcriptSink);
  const fresh=createRun(input);
  change.activate();
  retireScopedRetrievalReceipts(prior.transcriptSink);
  Object.assign(run,fresh,{clock:run.clock,rounds:run.rounds, insertions:run.insertions,
    currentAssistantEntryId:undefined,measuredUsage:undefined,compactionFuse:undefined,
    routedToolDeclarations:undefined,pluginContext:undefined});
}
async function runAgentLoopRounds(run: AgentLoopRun): Promise<AgentLoopResult> {
  while (!run.clock.isExecutionTimeout()) {
    syncMemoryDisclosureEpoch(run);
    if (run.checkpointFailure) return checkpointFailed(run);
    let host=run.input;
    if (host.signal?.aborted) return abortedResult(run);
    if (run.config.maxRounds > 0 && run.rounds >= run.config.maxRounds) {
      const reply = run.streamController.getBuffered() || buildMaxRoundsReply(run.state, run.config.maxRounds);
      host.onEvent?.({ type: "final_answer", content: reply });
      return finishRun(run, reply, true, "max_rounds");
    }
    try {
      const change=host.prepareSessionModelChange?.(run.rounds);
      if(change){applySessionModelChange(run, await change);host=run.input;}
      host.validateSessionModelSend?.();
    }catch(cause){return host.signal?.aborted ? abortedResult(run) : failedStage(run,cause,"context");}
    // Nothing marked: pass straight through, so the first model request gains no extra await.
    const firstPoll = host.pollRunAdjustments?.();
    if (firstPoll) {
      const inserted = await acceptAdjustments(run, firstPoll);
      if (typeof inserted !== "number") return inserted;
      if (inserted > 0 && run.pluginContext) run.pluginContext.loaded = false;
    }
    activateDelegationForRequest(run);
    const layers = withLocalResearchGuide(run, host.collectTurnPluginContext
      ? await buildRoundPromptLayersWithPluginContext(run)
      : buildRoundPromptLayers(host));
    const round = `round-${run.rounds}`;
    host.onEvent?.({ type: "round_start", roundId: round });
    // 无需压缩时同步穿过这里，首次模型调用不增加等待点。
    let view = workingView(run);
    try {
      const beforeCompaction = run.messages;
      const pendingCompaction = compactIfNeeded(run, layers, view);
      if (pendingCompaction) await pendingCompaction;
      if (beforeCompaction !== run.messages) view = workingView(run);
    } catch (cause) {
      if (host.signal?.aborted) return abortedResult(run);
      return failedStage(run, cause, "context");
    }
    if (run.checkpointFailure) return checkpointFailed(run);
    emitContextUsage(run, "preRequest", view, layers.runtimeContext);
    emitCacheDiagnostic(run, layers, view);
    let generated: ChatResponse;
    const requested = run.messages.length;
    try { generated = await callRoundLLM(run, layers, round, view); }
    catch (cause) {
      if (host.signal?.aborted) return abortedResult(run);
      return failedStage(run, cause, cause instanceof ContextError ? "context" : "model");
    }
    const memoryTaint=run.input.memoryRun?.getEvidenceTaint?.();
    if(memoryTaint?.tainted){run.state.inboundTaint=mergeInboundTaint(run.state.inboundTaint,memoryTaint);if(run.toolDispatchContext.toolContext)run.toolDispatchContext.toolContext.inboundTaint=run.state.inboundTaint;}
    syncMemoryDisclosureEpoch(run,"returned_response");
    if (generated.safety?.blockReason) return failedStage(run,
      new AgentRuntimeError("E_MODEL_SAFETY_BLOCKED", "模型供应商安全策略已拦截本次请求，未执行工具"), "model");
    // A round without usage must not keep the previous round's count as the baseline: the card falls back to the estimate.
    run.measuredUsage = generated.usage ? { inputTokens: promptTokensOf(generated.usage), outputTokens: generated.usage.output, messageCount: requested } : undefined;
    const declaredCalls = generated.toolCalls ?? [];
    const routeDesktopObservation = host.routeDesktopObservation;
    const calls = routeDesktopObservation ? declaredCalls.map(call => {
      const routed = routeDesktopObservation(call);
      if (routed !== call) (run.routedToolDeclarations ??= new WeakMap()).set(routed, call);
      return routed;
    }) : declaredCalls;
    if(calls.length===0)freezeCodeFacts(host);
    const declaration = toAssistantMessage(generated);
    run.messages.push(declaration);
    try { run.currentAssistantEntryId = await host.transcriptSink?.appendAssistant({ message: declaration, roundId: round }); }
    catch (cause) { return failedStage(run, cause, "runtime", "会话轨迹保存失败："); }
    codeDeclares(host,run.currentAssistantEntryId,calls);
    if (generated.text) run.streamController.bufferProgressContent(generated.text);
    if (generated.finishReason === "length") console.warn(`${logTag} round ${run.rounds} finishReason=length (输出命中上限被截断)`);
    if (calls.length > 0) {
      checkpoint(run);
      if (run.checkpointFailure) return checkpointFailed(run);
      let disposition: ToolRoundOutcome;
      try {
        host.delegationRouting?.observeTools(calls);
        disposition = await runToolRound(run, calls);
      }
      catch (cause) {
        if (!run.toolExecutionFailure && host.signal?.aborted) return abortedResult(run);
        const initiating = run.toolExecutionFailure ? run.toolExecutionFailure.error : cause;
        // The tool ran; only saving its result failed. Report the write's own code instead of blaming the tool.
        if (initiating instanceof TranscriptWriteError) {
          // A checkpoint failure surfaces through the same write error; its code was already recorded.
          const origin = run.checkpointFailure && run.failure ? run.failure : initiating.cause;
          return failedStage(run, origin, "runtime", "会话轨迹保存失败：");
        }
        return failedStage(run, initiating, "tool", "工具执行异常：");
      }
      if (disposition === "cancelled") return abortedResult(run);
      host.onEvent?.({ type: "round_end", roundId: round });
      run.rounds++;
      checkpoint(run);
      continue;
    }
    const suffix = generated.finishReason === "length" ? "\n\n⚠️ 模型输出达到长度上限，以上回复可能不完整。" : "";
    const lateInsertions = await acceptAdjustments(run, host.pollRunAdjustments?.(), () => {
      // The answer this round was about to give becomes progress before the late insertion.
      const intermediate = run.streamController.commitProgressBuffer() + suffix;
      host.onEvent?.({ type: "round_end", roundId: round });
      if (intermediate) host.onEvent?.({ type: "progress_text", content: intermediate });
      run.rounds++;
    });
    if (typeof lateInsertions !== "number") return lateInsertions;
    if (lateInsertions > 0) {
      if (run.pluginContext) run.pluginContext.loaded = false;
      continue;
    }
    freezeCodeFacts(host);
    const pendingUnknown=host.trackTaskContinuation&&run.state.pendingShellJobIds?.some(id=>run.state.uncertainEffects.some(e=>e.id===workCodeBackgroundEffectId(id)));
    const reply = run.streamController.commitProgressBuffer() + suffix + (pendingUnknown?"\n\n后台任务的实际状态仍未确认，不能视为已完成。请核实原任务结果。":"");
    host.onEvent?.({ type: "round_end", roundId: round });
    host.onEvent?.({ type: "final_answer", content: reply });
    const settled = await finishRun(run, reply, false, undefined);
    if(pendingUnknown&&!settled.terminateReason&&!host.signal?.aborted)return {...settled,terminated:true,terminateReason:"error",
      terminal:{status:"runtime_error",reason:"E_BACKGROUND_JOB_UNCONFIRMED",errorSource:"tool",externalEffectsMayContinue:true}};
    return settled;
  }
  const reply = run.streamController.getBuffered() || buildTimeoutReply(run.state);
  run.input.onEvent?.({ type: "final_answer", content: reply });
  return finishRun(run, reply, true, "timeout");
}

// A tool is callable only if this request exposed the capability. Observing a broader
// tool operation can expose delegation for the next request, never from the same reply.
function activateDelegationForRequest(run: AgentLoopRun): void {
  const routing = run.input.delegationRouting;
  if (!routing) return;
  const available = routing.available() && run.fullToolSpecs.some(spec => spec.name === DELEGATE_AGENT_TOOL_ID);
  // Progressive sessions advertise a stable slot only for an already configured delegation route.
  // Eligibility is still checked on every request; a visible slot is not an execution grant.
  if (run.disclosure?.progressive) {
    run.toolDispatchContext.agentExecutor = available ? run.input.agentExecutor : undefined;
    return;
  }
  const currentlyExposed = run.allToolSpecs === run.fullToolSpecs;
  if (available === currentlyExposed) return;
  run.allToolSpecs = available ? run.fullToolSpecs : run.fullToolSpecs.filter(spec => spec.name !== DELEGATE_AGENT_TOOL_ID);
  run.toolDispatchContext.agentExecutor = available ? run.input.agentExecutor : undefined;
}

function createRun(input: AgentLoopInput): AgentLoopRun {
  const limits: AgentLoopConfig = { ...DEFAULT_AGENT_LOOP_CONFIG, ...input.config };
  if (isLocalModelEndpoint(input.vendorConfig) && input.vendorConfig.explicitTransport !== "anthropic") {
    Object.assign(limits, fitLocalContextReserves(limits.contextWindowTokens, limits.reservedOutputTokens, limits.safetyMarginTokens));
  }
  const restored: AgentState = input.initialState ? deepClone(input.initialState) : { todoItems: [], uncertainEffects: [] };
  if (input.trackTaskContinuation) { restored.completedEffectKeys ??= []; restored.pendingShellJobIds ??= []; }
  const artifactWindow = input.toolOutputStore?.readArtifact && canReadArtifacts(input.toolContext) ? new ArtifactTurnWindow() : undefined;
  const local = isLocalModelEndpoint(input.vendorConfig) || input.vendorConfig.explicitTransport === "ollama-native";
  const frontier = !input.disableExternalDisclosure && !input.allowedBuiltinToolIds && !input.toolContext?.strictWorkspacePolicy &&
    !input.toolContext?.codeWritePilot && input.externalToolTier !== "standard" && resolveHarnessTier(input.vendorConfig) === "frontier";
  const scope = input.disclosureSessionKey && JSON.stringify([input.disclosureSessionKey,frontier,local]);
  const previous = scope ? sessionCatalogs.get(scope) : undefined;
  const promptFingerprint = stablePromptFingerprint(input.promptLayers ?? {stablePrefix:input.systemPrompt});
  const promptChanged = previous !== undefined && previous.promptFingerprint !== promptFingerprint;
  const initialCache = input.initialCache ?? (previous
    ? {cacheEpoch:previous.number + (promptChanged ? 1 : 0),epochReason:promptChanged ? "prompt_version_changed" as const : "run_start" as const}
    : INITIAL_AGENT_LOOP_CACHE_STATE);
  const surface = (number:number, initial:boolean) => {
    const reuse = initial && initialCache.epochReason!=="recovery" && !promptChanged && previous?.number===number ? previous.snapshot:undefined;
    const catalog=createDisclosureCatalog(input.tools,{frontier,local,mode:input.conversationMode??input.toolContext?.mode,currentScopedTools:input.currentScopedExternalTools},reuse);
    if(scope){sessionCatalogs.delete(scope);sessionCatalogs.set(scope,{number,snapshot:catalog.epoch,promptFingerprint});
      if(sessionCatalogs.size>128)sessionCatalogs.delete(sessionCatalogs.keys().next().value!);}
    const specs:ToolSpec[] = catalog.advertise(input.tools).filter(d=>d.id!==LOAD_ARTIFACT_TOOL_ID).map(d=>({
      name:d.id,description:d.description,parameters:d.externalWireSchema??{type:"object",properties:d.inputSchema.properties,required:d.inputSchema.required}
    }));
    specs.push(...getAgentLoopBuiltinToolSpecs({includeArtifacts:Boolean(artifactWindow),includeInteractive:input.includeInteractiveTools,
      includeAgent:Boolean(input.agentExecutor),agentDefinitions:input.agentDefinitions,delegationCapabilities:input.delegationRouting?.capabilities,
      planState:input.planState}).filter(spec=>!input.allowedBuiltinToolIds||input.allowedBuiltinToolIds.has(spec.name)));
    return {catalog,specs};
  };
  const {catalog:disclosure,specs:advertised}=surface(initialCache.cacheEpoch,true);
  const interactive: ToolDispatchContext = { state: restored, tools: input.tools, onEvent: input.onEvent,
    requestUserClarification: input.requestUserClarification, includeInteractiveTools: input.includeInteractiveTools,
    allowedBuiltinToolIds: input.allowedBuiltinToolIds, toolOutputStore: input.toolOutputStore, artifactWindow,
    toolContext: { userQuery: input.toolContext?.userQuery ?? "", ...input.toolContext, signal: input.signal } };
  return {
    observedMemoryGeneration:input.memoryRun?.getAcceptedCompactionGeneration?.()??0,
    refreshDisclosureEpoch() {
      if(input.refreshScopedExternalTools && !input.disableExternalDisclosure && !input.allowedBuiltinToolIds) {
        const fresh=input.refreshScopedExternalTools();
        input.tools=[...input.tools.filter(d=>!isExternalDefinition(d)),...fresh.filter(isExternalDefinition)];
        this.toolDispatchContext.tools=input.tools;this.askDispatchContext.tools=input.tools;
      }
      const next=surface(this.cache.cacheEpoch,false);
      this.disclosure=next.catalog;this.disclosureRefs=new WeakMap();
      this.toolDispatchContext.isExternalAdmitted=d=>next.catalog.available(d.id)===d;
      this.fullToolSpecs=next.specs;this.allToolSpecs=next.specs;
      activateDelegationForRequest(this);
    },
    input, disclosure, disclosureRefs:new WeakMap(), config: limits, state: restored, clock: new TimeoutClock(limits.totalTimeoutMs, limits.userWaitTimeoutMs),
    streamController: new StreamController(), allToolSpecs: advertised, fullToolSpecs: advertised,
    messages: [...input.messages], toolOutputs: [], insertions: [],
    cache: {...initialCache}, rounds: 0,
    checkpoint() { checkpoint(this); }, askDispatchContext: interactive,
    toolDispatchContext: { ...interactive, isExternalAdmitted:d=>disclosure.available(d.id)===d, checkPermission: input.checkPermission, toolContext: input.toolContext,
      executionLedger: input.executionLedger, agentExecutor: input.agentExecutor, deferOutputPersistence: true,
      trackTaskContinuation: input.trackTaskContinuation,
      delegationCapabilities: input.delegationRouting?.capabilities }, toolCallStartedAt: new Map(),
  };
}
function materializeInitialContext(run: AgentLoopRun): void {
  const host = run.input;
  const facts = [host.initialInternalContext?.content,
    run.state.todoItems.length > 0 ? buildCurrentTodoNotebookContext(run.state.todoItems) : undefined]
    .filter((text): text is string => Boolean(text?.trim()));
  if (facts.length === 0) return;
  const revision = run.messages.reduce((maximum, message) => Math.max(maximum, message.internal?.revision ?? 0), 0);
  run.messages = appendInternalTranscriptMessage(run.messages, createInternalTranscriptMessage({
    kind: host.initialInternalContext?.kind ?? "run_start", revision: revision + 1, runId: host.runId ?? "harness-run", content: facts.join("\n\n---\n\n"),
  }));
}
function withLocalResearchGuide(run: AgentLoopRun, layers: PromptLayers): PromptLayers {
  if (!canBatchLocalResearch(run)) return layers;
  // This round hint belongs to the trusted dynamic suffix, not tool schemas or history.
  const research = "复杂的本地资料核对确需分工时，可在同一轮只发 2–4 路互不重复的 researcher 派单。仅按已授权范围只读；勿混发修改或其他工具。等待回执后综合可用证据并说明缺项。简单任务直接完成。";
  return { ...layers, runtimeContext: [layers.runtimeContext, research].filter(Boolean).join("\n\n---\n\n") };
}

function buildRoundPromptLayers(input: AgentLoopInput, turnPluginContext?: string): PromptLayers {
  // Child workspace/mode and plugin context are current observations, not durable user messages.
  const runtimeContext = [input.promptLayers?.runtimeContext?.trim(), turnPluginContext?.trim()]
    .filter(Boolean).join("\n\n---\n\n");
  return {
    stablePrefix: input.promptLayers?.stablePrefix ?? input.systemPrompt,
    ...(input.promptLayers?.sessionPrefix ? { sessionPrefix: input.promptLayers.sessionPrefix } : {}),
    ...(input.promptLayers?.mode ? { mode: input.promptLayers.mode } : {}),
    ...(runtimeContext ? { runtimeContext } : {}),
  };
}
const PLUGIN_CONTEXT_WINDOW_SHARE = 0.25;
async function buildRoundPromptLayersWithPluginContext(run: AgentLoopRun): Promise<PromptLayers> {
  const host = run.input;
  if (!run.pluginContext?.loaded) {
    let turnPluginContext: string | undefined;
    try {
      turnPluginContext = await host.collectTurnPluginContext!({ round: run.rounds, signal: host.signal });
    } catch (cause) {
      logger.warn(LogTag.Plugins, "run plugin context collection failed, skipped:", cause);
    }
    // Compaction can shrink history but not plugin context; a block that would take more than a quarter
    // of the window is skipped for this run rather than pushing the request over the limit.
    const cap = Math.floor(run.config.contextWindowTokens * PLUGIN_CONTEXT_WINDOW_SHARE);
    if (turnPluginContext && estimateTokens(turnPluginContext) > cap) {
      logger.warn(LogTag.Plugins, `run plugin context skipped: estimated ${estimateTokens(turnPluginContext)} tokens exceeds ${cap}`);
      turnPluginContext = undefined;
    }
    run.pluginContext = { loaded: true, value: turnPluginContext };
  }
  return buildRoundPromptLayers(host, run.pluginContext.value);
}
function workingView(run: AgentLoopRun): ChatMessage[] {
  // The memory owner rebuilds and projects the authorized canonical history itself.
  return run.input.memoryRun ? run.messages : clearOldToolPayloads(run.messages, estimateTokens);
}
function compactIfNeeded(run: AgentLoopRun, promptLayers: PromptLayers, view: ChatMessage[]): Promise<void> | undefined {
  if (run.input.memoryRun) return undefined;
  const limits = run.config;
  const system = buildStableSystemPrefix(promptLayers);
  // Runtime context (plugin context) is sent with every request, so it counts toward the budget too.
  const runtime = promptLayers.runtimeContext?.trim();
  const count = (messages: ChatMessage[]): TokenBudget => computeTokenBudget(runtime ? `${system}\n\n${runtime}` : system,
    run.allToolSpecs, messages, limits.contextWindowTokens,
    limits.reservedOutputTokens, limits.safetyMarginTokens, limits.compactionThreshold,{
      runOverrideTokens:limits.targetCompactWindowTokens,profileTargetCompactTokens:limits.profileTargetCompactTokens,
      globalTargetCompactTokens:limits.globalTargetCompactTokens,
    });
  const fuse = run.compactionFuse ??= new AutoCompactionFuse();
  const before = count(view);
  function enforceHardLimit(budget: TokenBudget): void {
    if (budget.estimatedInput > budget.usableInputBudget) throw new ContextError("MEMORY_CONTEXT_BUDGET_EXCEEDED");
  }
  if(!fuse.shouldTry(before.needsCompaction)){enforceHardLimit(before);return;}
  const event={runId:run.input.runId??"local-loop",reason:"auto" as const,beforeTokens:before.estimatedInput,
    softCompactTriggerTokens:before.policy.softCompactTriggerTokens,hardUsableInputTokens:before.usableInputBudget};
  const hooks=run.input.lifecycleHooks;
  let started=false;
  const onSend=()=>{if(!started){started=true;emitPreCompact(hooks,event);}};
  const finish=(outcome:"success"|"no-benefit"|"failed"|"cancelled",after:TokenBudget)=>{
    if(started){
      if(outcome!=="cancelled")fuse.record(before.estimatedInput,after.estimatedInput,after.needsCompaction,outcome==="failed"?"failed":"no-benefit");
      const {misses,tripped}=fuse.diagnostics();
      emitPostCompact(hooks,{...event,afterTokens:after.estimatedInput,outcome,misses,tripped});
    }
  };
  const source=run.messages;
  return runCompaction(run,system,before,view,count,onSend).then(({after,failed})=>{
    finish(failed?"failed":source===run.messages?"no-benefit":"success",after);
    enforceHardLimit(source===run.messages?before:after);
  },error=>{
    const aborted=run.input.signal?.aborted===true;
    finish(aborted?"cancelled":"failed",before);
    if(aborted)throw error;
    enforceHardLimit(before);
  });
}
async function runCompaction(run:AgentLoopRun,roundSystemPrompt:string,budget:TokenBudget,view:ChatMessage[],
  count:(messages:ChatMessage[])=>TokenBudget,onSend:()=>void):Promise<{after:TokenBudget;failed:boolean}>{
  const host=run.input,limits=run.config;
  const officialAdapter = !host.summarizeForProfile && isOfficialOpenAIEndpoint(host.vendorConfig.baseUrl)
    ? getAdapterForConfig(host.vendorConfig) : undefined;
  const native = officialAdapter && supportsNativeResponsesCompaction(officialAdapter,host.vendorConfig);
  if (native && currentTaskModelBudget()) {
    // Native-only opt-in is not consent to create a text-summary request. Keep
    // the available history and the same full input ceiling; do not swap models.
    if (budget.estimatedInput > budget.usableInputBudget) throw new ContextError("MEMORY_CONTEXT_BUDGET_EXCEEDED");
    return { after: budget, failed: false };
  }
  // Only an explicitly opted-in opaque window can be compacted natively. Never send live tool groups to it.
  const mayUseNative=native&&earliestProtectedToolIndex(run.messages)===run.messages.length&&canUseOpaqueReceiptCompaction({model:host.vendorConfig.model,messages:[{role:"system",content:roundSystemPrompt},...view],tools:run.allToolSpecs});
  if(!mayUseNative&&hasResponsesCompaction(run.messages))return {after:budget,failed:false};
  if(host.toolContext?.localRetrieval||host.toolContext?.guardWorkspaceFileResults)
    view=projectRetrievalMessages(view,false,undefined,host.toolContext.guardWorkspaceFileResults).messages;
  const messageCount=run.messages.length;
  const signal=limits.modelRequestTimeoutMs>0?AbortSignal.any([...(host.signal?[host.signal]:[]),AbortSignal.timeout(limits.modelRequestTimeoutMs)]):host.signal;
  let failed=false;
  const validatePlanSend=planSendAuthority(run);
  const start=()=>{validatePlanSend?.();onSend();host.onCompactionLifecycle?.({status:"started",messageCountBefore:messageCount});};
  const guard=async(send:()=>Promise<Response>)=>{signal?.throwIfAborted(); start();return send();};
  const compactTelemetry = {
    sessionId: host.toolContext?.conversationId ?? null,
    runId: host.runId ?? null,
    round: run.rounds,
    ...(host.meterRates ? { rates: host.meterRates } : {}),
  };
  const replacement=mayUseNative?await (async()=>{
    let dispatched=false;
    let compactStartedAtMs=Date.now();
    let compactBegan=performance.now();
    let compactUsage:ChatResponse["usage"]|undefined;
    const trackedGuard=async(send:()=>Promise<Response>)=>guard(async()=>{
      const pending=send();
      dispatched=true;
      compactStartedAtMs=Date.now();
      compactBegan=performance.now();
      return pending;
    });
    try{
      const compacted=await compactResponsesHistory(officialAdapter,host.vendorConfig,{
        model:host.vendorConfig.model,messages:[{role:"system",content:roundSystemPrompt},...view],
      },signal,trackedGuard,undefined,usage=>{compactUsage=usage;});
      if(dispatched){
        recordLlmSpan({
          kind:"compaction",operationName:"compaction",primitive:"compaction",name:"compaction.responses_native",
          providerName:host.vendorConfig.provider,model:host.vendorConfig.model,cacheAccounting:"included",
          usage:compactUsage,startedAtMs:compactStartedAtMs,
          durationMs:Math.max(0,performance.now()-compactBegan),status:"ok",...compactTelemetry,
        });
      }
      return compacted;
    }catch(error){
      if(dispatched){
        const aborted=signal?.aborted===true||(error instanceof Error&&(error.name==="AbortError"));
        recordLlmSpan({
          kind:"compaction",operationName:"compaction",primitive:"compaction",name:"compaction.responses_native",
          providerName:host.vendorConfig.provider,model:host.vendorConfig.model,cacheAccounting:"included",
          usage:compactUsage,startedAtMs:compactStartedAtMs,
          durationMs:Math.max(0,performance.now()-compactBegan),status:aborted?"cancelled":"error",error,...compactTelemetry,
        });
      }
      throw error;
    }
  })():await compressForAgentLoop({messages:view,
    retainTokens:Math.floor(limits.contextWindowTokens*limits.compactionRetainRatio),protectToolHistory:true,mode:host.conversationMode??"work",
    summarize:async history=>{
      try{
        if(!host.summarizeForProfile)return await summarizeHistory(host.vendorConfig,roundSystemPrompt,history,run.allToolSpecs,signal,start,compactTelemetry);
        if(hasResponsesCompaction(history))throw new Error("RESPONSES_COMPACTION_WINDOW_MISMATCH");
        return await withSpan({
          kind:"compaction",primitive:"compaction",name:"compaction.summarize_for_profile",
          signal,...compactTelemetry,
        },()=>host.summarizeForProfile!(history,signal,guard));
      }catch(error){failed=true;throw error;}
    }});
  host.signal?.throwIfAborted();
  if(replacement===view)return {after:budget,failed};
  const after=count(replacement);
  if(after.estimatedInput>=budget.estimatedInput
    || (after.needsCompaction&&budget.estimatedInput-after.estimatedInput<Math.max(1024,Math.floor(budget.estimatedInput*.05))))
    return {after,failed:false};
  // Retained recovery rows are from the original transcript, never from the transient tool-clear view.
  const originals=view!==run.messages?new Map(view.map((message,index)=>[message,run.messages[index]!])):undefined;
  rotateDisclosureEpoch(run);
  run.messages=originals?replacement.map(message=>originals.get(message)??message):replacement;
  run.measuredUsage=undefined;
  host.onCompactionLifecycle?.({status:"committed",messageCountBefore:messageCount,messageCountAfter:replacement.length,cache:{...run.cache}});
  checkpoint(run);
  return {after,failed:false};
}
function planSendAuthority(run:AgentLoopRun):(()=>void)|undefined{
  const context=run.input.toolContext,original=context?.workspaceAuthority,id=context?.conversationId;
  if(run.input.conversationMode!=="code"||!id||original===undefined)return undefined;
  const previouslyPlanned=Boolean(run.input.planState&&run.input.planState!=="NORMAL");
  if(!previouslyPlanned&&getPlanState(id)==="NORMAL")return undefined;
  return ()=>{
    if(!original?.directoryCurrent()||getPlanState(id)==="NORMAL")throw Error("PLAN_WORKSPACE_NOT_CURRENT");
    assertPlanForRun(id,original);
    if(run.input.approvedPlan&&getApprovedPlan(id)!==run.input.approvedPlan)throw Error("PLAN_APPROVAL_NOT_CURRENT");
  };
}
async function callRoundLLM(run: AgentLoopRun, promptLayers: PromptLayers, roundId: string, view: ChatMessage[]): Promise<ChatResponse> {
  const reasoningId = `reasoning-${run.rounds}`;
  let thinking = false;
  const prefix = new ChatTimeStreamPrefixFilter();
  try {
    const observation = run.input.takeDesktopImage?.();
    const window = run.toolDispatchContext.artifactWindow;
    const ephemeral = Boolean(window?.hasPending);
    const { runId, toolContext } = run.input;
    const scope = runId && toolContext?.conversationId ? { runId, sessionId: toolContext.conversationId } : undefined;
    const expanded = window?.take(view, scope) ?? view;
    const frame=!run.input.memoryRun && (toolContext?.localRetrieval||toolContext?.guardWorkspaceFileResults) ? createSearchSendFrame(Object.freeze({})) : undefined;
    const scoped = frame ? projectRetrievalMessages(expanded,true,{run,frame},toolContext?.guardWorkspaceFileResults):undefined;
    const projected=scoped?.messages??expanded;
    const modelMessages = observation ? [...projected, observation] : projected;
    const validateRetrieval=scoped?.checks.length?()=>{
      if(scoped.checks.some(check=>!check(frame?.budget)))throw new ContextError("MEMORY_CONTEXT_TRANSCRIPT_STALE");
    }:undefined;
    return await callLLM(run.input.vendorConfig, promptLayers, modelMessages, run.allToolSpecs, run.config, run.input.signal,
      () => {
        if (!thinking) { thinking = true; run.input.onEvent?.({ type: "reasoning_start", messageId: reasoningId }); }
      },
      (delta) => {
        const shown = prefix.push(delta);
        if (shown) run.input.onEvent?.({ type: "candidate_text_delta", roundId, delta: shown });
      }, run.input.memoryRun, ephemeral, validateRetrieval, {
        sessionId: toolContext?.conversationId ?? null,
        runId: runId ?? null,
        round: run.rounds,
        ...(run.input.meterRates ? { rates: run.input.meterRates } : {}),
      },frame,(()=>{const plan=planSendAuthority(run), current=run.input.validateSessionModelSend;
        return current&&plan?()=>{plan();current();}:current??plan;})());
  } finally {
    const remainder = prefix.finish();
    if (remainder) run.input.onEvent?.({ type: "candidate_text_delta", roundId, delta: remainder });
    if (thinking) run.input.onEvent?.({ type: "reasoning_end", messageId: reasoningId });
  }
}

function checkpoint(run: AgentLoopRun): void {
  try { run.input.onCheckpoint?.({ messages: run.messages, state: run.state, toolOutputs: run.toolOutputs,
    rounds: run.rounds, cache: { ...run.cache }, insertions: run.insertions.map((receipt) => ({ ...receipt })), at: Date.now() }); }
  catch (cause) {
    const safe = publicRunFailure(cause);
    run.failure ??= safe;
    run.checkpointFailure = safe.code;
    console.error(`${logTag} checkpoint failed:`, { runId: run.input.runId, round: run.rounds, ...safe });
  }
}
function drainRunExecution(run: AgentLoopRun): Promise<void> {
  if (run.executionSettlement) return run.executionSettlement;
  const owner = run.input.toolContext?.execution;
  run.executionSettlement = owner ? owner.scope.childRunId === owner.scope.parentRunId
    ? owner.coordinator.closeGroup(owner.scope.groupId) : owner.coordinator.whenChildSettled(owner.scope.childRunId) : Promise.resolve();
  return run.executionSettlement;
}
async function settleRun(run: AgentLoopRun): Promise<void> {
  await drainRunExecution(run);
  run.clock.stopActive();
  const layers = withLocalResearchGuide(run, buildRoundPromptLayers(run.input, run.pluginContext?.value));
  emitContextUsage(run, "terminal", run.messages, layers.runtimeContext);
  checkpoint(run);
}
function abortedResult(run: AgentLoopRun): Promise<AgentLoopResult> {
  if (!run.deadlineExceeded) return cancelledResult(run);
  const reply = run.streamController.getBuffered() || buildTimeoutReply(run.state);
  run.input.onEvent?.({ type: "final_answer", content: reply });
  return finishRun(run, reply, true, "timeout");
}
async function cancelledResult(run: AgentLoopRun): Promise<AgentLoopResult> {
  run.input.quiesceExecution?.();
  await settleRun(run);
  if (run.checkpointFailure) return buildResult(`执行状态保存失败：${run.checkpointFailure}`, run.state, true, "error", run.rounds, run.failure);
  return { finalAnswer: "", finalState: run.state, terminated: true, terminateReason: "cancelled",
    terminal: { status: "cancelled", reason: "user_cancelled", externalEffectsMayContinue: true }, rounds: run.rounds };
}
async function finishRun(run: AgentLoopRun, finalAnswer: string, terminated: boolean,
  terminateReason: AgentLoopResult["terminateReason"]): Promise<AgentLoopResult> {
  if (terminated) run.input.quiesceExecution?.();
  await settleRun(run);
  if (run.checkpointFailure) {
    const detail = `执行状态保存失败：${run.checkpointFailure}`;
    const reply = run.toolExecutionFailure ? finalAnswer + (finalAnswer.includes(detail) ? "" : `\n${detail}`) : detail;
    return buildResult(reply, run.state, true, "error", run.rounds, run.failure);
  }
  return buildResult(finalAnswer, run.state, terminated, terminateReason, run.rounds, run.failure);
}
function interruptionReply(state: AgentState, heading: string[]): string {
  if (state.todoItems.length > 0) {
    heading.push("", "当前待办状态：");
    for (const entry of state.todoItems) heading.push(`  [${entry.status}] ${entry.content}`);
  }
  if (state.uncertainEffects.length > 0) {
    heading.push("", "⚠️ 以下副作用结果未知：");
    for (const entry of state.uncertainEffects) heading.push(`  - ${entry.toolName}: ${entry.message}`);
  }
  return heading.join("\n");
}
function buildTimeoutReply(state: AgentState): string {
  return interruptionReply(state, ["抱歉，任务执行时间较长，已达到时间上限。", "", "中断原因：执行超时"]);
}
function buildMaxRoundsReply(state: AgentState, maxRounds: number): string {
  return interruptionReply(state, [`任务已达到工具轮次上限（${maxRounds}），已停止继续执行。`, "", "中断原因：工具轮次上限"]);
}
function buildResult(finalAnswer: string, state: AgentState, terminated: boolean,
  terminateReason: AgentLoopResult["terminateReason"], rounds: number, failure?: RunFailure): AgentLoopResult {
  return { finalAnswer, finalState: state, terminated, terminateReason, rounds, ...(failure ? { failure } : {}) };
}
function recordFailure(run: AgentLoopRun, error: unknown, source: RunFailureSource, stage = ""): RunFailure {
  const safe = publicRunFailure(error, source);
  run.failure = safe;
  // The local log also names the internal code and the error chain (class names and codes, never a message)
  // that the public code folds away, and the stage that failed.
  // Only a fixed known failure vocabulary may be logged, never an arbitrary uppercase token.
  const { code: internal, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const identifier = [internal, message].find(isRunFailureCode);
  const cause = identifier && identifier !== safe.code ? { cause: identifier } : {};
  const chain = causeCodes(error);
  console.error(`${logTag} run failed:`, { runId: run.input.runId, round: run.rounds, ...safe, ...cause, ...(chain ? { chain } : {}), ...(stage ? { stage } : {}) });
  return safe;
}
function toAssistantMessage(response: ChatResponse): ChatMessage {
  return response.assistantMessage ?? { role: "assistant", content: response.text,
    ...(response.toolCalls?.length ? { toolCalls: response.toolCalls } : {}) };
}
function deepClone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
