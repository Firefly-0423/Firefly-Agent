import {stageCodeResult,confirmCodeResult} from "./observed-code-runtime";
import {afterDurableRepairPair,isRepairEditTool,noteOtherRepairMutation,reserveRepairEdit} from "../tools/project-repair-observer";
import {isDurableToolResultReceipt,type DurableToolResultReceipt} from "../../conversation/transcript/conversation-transcript-store";
import {applyTaskEffectObservation,taskEffectProof,type TaskEffectProof} from "./task-effect-key";
import type { ToolCall, ChatMessage } from "../../model/providers/types";
import type { ToolCallResult } from "../../tooling/registry/tool-call-types";
import {readHistoricalReadProof,type HistoricalReadProof} from "./observe-retrieval";
import { bindScopedRetrievalReceipt, TranscriptWriteError } from "./transcript-sink";
import { bindLiveRetrievalMessage, bindRetrievalDenial } from "./scoped-retrieval-evidence";
import type { ToolObservation, ToolCallOutcome, SideEffectKind, AgentLoopToolLifecycleEvent, AgentLoopToolFinishedEvent } from "./types";
import type { ToolRiskLevel } from "../../platform/permission/permission-policy";
import { parseToolCallArgs, tryParseToolCallArgs, toolCallFingerprint } from "./types";
import { dispatchToolCall, retrievalDenialOrigin, persistToolDispatchResult, type ToolDispatchResult } from "./tool-dispatcher";
import { classifyToolExecutionMode, scheduleToolCalls, type ToolScheduleCommitDecision,
  type ToolCallScheduleResult, type ToolCallExecution } from "./tool-call-scheduler";
import { resolveSideEffect } from "./side-effect-resolver";
import { extractFileChangesFromOutput } from "../../tooling/registry/tool-evidence";
import { classifyToolResultError } from "./error-classifier";
import { decideRetry, getRetryParams, sleepWithJitter } from "./retry-policy";
import { isToolBreakerTripped, nextToolFailureStreak, toolBreakerMessage } from "./tool-breaker";
import { isCancellationError, raceWithSignal } from "../../base/utils/abort-utils";
import type { AgentLoopRun } from "./agent-loop";
import { extractTaskResult } from "./task-result-evidence";
import { DELEGATE_AGENT_TOOL_ID } from "./builtin-tools";
import { MAX_RESEARCH_ROUTES, parseDelegationIntent } from "./delegation-contract";
import { currentTaskModelBudget } from "../../model/context/task-model-budget";
import { buildStableSystemPrefix } from "../../model/prompt/prompt-layers";
import { computeTokenBudget } from "./compaction";
import { estimateMessageTokens, estimateTokens } from "./context-manager";
import { toolOutputRecordId, toolOutputResultRef } from "./tool-output/file-tool-output-store";
import { LOAD_ARTIFACT_TOOL_ID } from "./tool-output/load-artifact";
import { READ_TOOL_RESULT_TOOL_ID } from "./tool-output/read-tool-result";
import { emitPostToolUse, preToolUseGate, type PostToolHookEvent, type ToolHookEvent } from "./lifecycle-hooks";
import { probeInboundToolOutput } from "../governance/inbound-injection-probe";
import type { FindToolOutputResult, ReadToolOutputResult } from "./tool-output/tool-output-store";
import { recordToolSpan } from "../../base/telemetry";

const SAFE_DESKTOP_ACTION_KINDS: ReadonlySet<string> = new Set([
  "observe", "select_window", "click", "double_click", "right_click",
  "type", "key", "scroll", "move", "drag", "wheel", "finish", "apply_private_click",
]);
const SAFE_DESKTOP_MODES: ReadonlySet<string> = new Set(["foreground", "background", "readonly"]);
const SAFE_ROUTE_TIERS: ReadonlySet<string> = new Set([
  "L1_STRUCTURED", "L2_BROWSER_CDP", "L3_BACKGROUND_UIA", "L4_FOREGROUND_VISION",
]);

function resolveTelemetryTarget(run: AgentLoopRun, call: ToolCall, parsed: Record<string, unknown> | undefined, output?: string): { realTarget: string; routeTier?: string } {
  const definition = run.input.tools.find((entry) => entry.id === call.name);
  const isBuiltinHostTool = Boolean(definition && !definition.mcpServerId && !isExternalDefinition(definition));
  if (call.name === "computer_use_desktop" && isBuiltinHostTool) {
    const action = typeof parsed?.kind === "string" && SAFE_DESKTOP_ACTION_KINDS.has(parsed.kind) ? parsed.kind : "unknown";
    let mode = "unknown";
    let routeTier: string | undefined;
    if (typeof output === "string" && output.startsWith("{")) {
      try {
        const payload = JSON.parse(output) as { mode?: unknown; routeTier?: unknown };
        if (typeof payload.mode === "string" && SAFE_DESKTOP_MODES.has(payload.mode)) mode = payload.mode;
        if (typeof payload.routeTier === "string" && SAFE_ROUTE_TIERS.has(payload.routeTier)) routeTier = payload.routeTier;
      } catch {
        // Ignore malformed non-JSON tool payloads.
      }
    }
    if (!routeTier) {
      if (mode === "foreground") routeTier = "L4_FOREGROUND_VISION";
      else if (mode === "background") routeTier = "L3_BACKGROUND_UIA";
    }
    return { realTarget: `desktop_control:${mode}:${action}`, ...(routeTier ? { routeTier } : {}) };
  }
  if (definition?.mcpServerId) return { realTarget: "mcp_call" };
  if (definition && isExternalDefinition(definition)) return { realTarget: "unknown_tool" };
  return { realTarget: call.name };
}

function safeToolErrorCode(result: ToolDispatchResult, isExternalOrMcp = false): string | undefined {
  // Never persist arbitrary errorCode returned by external/MCP servers — trust only host category.
  if (!isExternalOrMcp) {
    const code = result.rawResult?.errorCode;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return result.category;
}

export const SOFT_REJECT_STREAK_THRESHOLD = 3;
export type ToolRoundOutcome = "cancelled" | "completed";
type FileReadEvidence = { path: string; canonicalPath: string; sha256: string; startLine: number; endLine: number; totalLines: number };
function hookEvent(run: AgentLoopRun, call: ToolCall): ToolHookEvent {
  return { runId: run.input.runId ?? run.input.toolContext?.runId ?? "", toolCallId: call.id, toolName: call.name };
}
function settledHookOutcome(result: ToolDispatchResult): PostToolHookEvent["outcome"] | undefined {
  return result.rawResult?.toolExecuted === false || result.outcome === "not_executed" ? undefined : result.outcome;
}
function toolRiskOf(run: AgentLoopRun, toolId: string): ToolRiskLevel {
  return run.input.tools.find((entry) => entry.id === toolId)?.risk ?? "safe";
}
function notifyToolFinished(run: AgentLoopRun, call: Pick<ToolCall, "id" | "name">,
  status: AgentLoopToolFinishedEvent["status"], startedAt?: number): void {
  run.input.onToolFinished?.({ toolId: call.name, toolCallId: call.id,
    runId: run.input.runId ?? run.input.toolContext?.runId ?? "", status, risk: toolRiskOf(run, call.name),
    ...(startedAt !== undefined ? { durationMs: Math.max(0, Date.now() - startedAt) } : {}) });
}
function resolveCallSideEffect(run: AgentLoopRun, call: ToolCall): SideEffectKind {
  const parsed = tryParseToolCallArgs(call);
  if (parsed === undefined) return "non_idempotent_side_effect";
  return resolveSideEffect(run.input.tools.find((entry) => entry.id === call.name), parsed);
}
export function canBatchLocalResearch(run: AgentLoopRun): boolean {
  return run.input.delegationRouting?.localResearchBatch === true
    && run.input.delegationRouting.capabilities.some(role => role.id === "researcher")
    && Boolean(run.input.toolContext?.execution && currentTaskModelBudget() && run.toolDispatchContext.agentExecutor)
    && run.allToolSpecs.some(spec => spec.name === DELEGATE_AGENT_TOOL_ID);
}

type ResearchSlot = { route: number } | { skip: string };
function planLocalResearchBatch(run: AgentLoopRun, calls: readonly ToolCall[]): ReadonlyMap<ToolCall, ResearchSlot> | undefined {
  if (calls.length < 2 || !canBatchLocalResearch(run)) return undefined;
  const offered = run.input.delegationRouting!.capabilities;
  const keys = new Set<string>(), ids = new Set<string>();
  const slots = new Map<ToolCall, ResearchSlot>();
  for (const call of calls) {
    const parsed = call.name === DELEGATE_AGENT_TOOL_ID ? tryParseToolCallArgs(call) : undefined;
    const intent = parsed && parseDelegationIntent(parsed, offered, call.id);
    // Mixed or malformed rounds keep their existing safe serial policy.
    if (intent?.capability !== "researcher" || !intent.toolCallId) return undefined;
    if (keys.has(intent.objective) || ids.has(intent.toolCallId)) {
      slots.set(call, { skip: "重复的 Researcher 目标或调用；未派出" });
    } else if (keys.size >= MAX_RESEARCH_ROUTES) {
      slots.set(call, { skip: "本轮已达四路 Researcher 上限；未派出" });
    } else {
      slots.set(call, { route: keys.size });
      keys.add(intent.objective);
      ids.add(intent.toolCallId);
    }
  }
  return slots;
}

import { digestInvocation } from "./external-recovery-identity";
import { CALL, LOAD, SEARCH, repair, isExternalDefinition } from "../../tooling/registry/disclosure-catalog";
export async function runToolRound(run: AgentLoopRun, toolCalls: ToolCall[]): Promise<ToolRoundOutcome> {
  const guarded = new Map<ToolCall,()=>ToolDispatchResult>();
  const catalog=run.disclosure;
  if(catalog){
    const reply=(call:ToolCall, value:object):ToolDispatchResult=>{
      const failed="error" in value;
      return {tool:call.name,outcome:failed?"not_executed":"success",category:failed?"invalid_arguments":undefined,
        message:failed?"External tool request declined":"Scoped external catalog",output:JSON.stringify(value),
        toolSideEffect:"read_only",retryDecision:"no_retry"};
    };
    toolCalls=toolCalls.map(call=>{
      const params=tryParseToolCallArgs(call)??{};
      if(call.name===SEARCH || call.name===LOAD){
        guarded.set(call,()=>reply(call,catalog.progressive ? (call.name===SEARCH?catalog.search(params):catalog.load(params)) : {error:{code:"slot_not_advertised",cause:"This scope uses direct external tool definitions."}}));
      }else if(call.name===CALL){
        if(!catalog.progressive){guarded.set(call,()=>reply(call,{error:{code:"slot_not_advertised",cause:"Use a directly advertised tool in this scope."}}));return call;}
        const resolved=catalog.resolve(params);
        if("error" in resolved){guarded.set(call,()=>reply(call,resolved));return call;}
        const target={...call,name:resolved.target.id,arguments:JSON.stringify(resolved.args)};
        run.disclosureRefs?.set(target,params.schemaRef as string);
        return target;
      }else if(run.input.tools.some(tool=>tool.id===call.name && isExternalDefinition(tool)) && (catalog.progressive||!catalog.available(call.name))){
        guarded.set(call,()=>reply(call,catalog.progressive ? repair("schema_reference_required","Use a loaded schema and the call slot.",call.name) : {error:{code:"tool_unavailable",cause:"Tool is not available in this scope."}}));
      }
      return call;
    });
  }
  const host = run.input;
  const researchSlots = planLocalResearchBatch(run, toolCalls);
  const declarations: (AgentLoopToolLifecycleEvent & { status: "planned" })[] = toolCalls.map((call) => {
    if (researchSlots) return { toolCallId: call.id, toolName: call.name, toolSideEffect: "read_only", status: "planned" };
    let effect: SideEffectKind = "non_idempotent_side_effect";
    try { effect = resolveSideEffect(host.tools.find((entry) => entry.id === call.name), parseToolCallArgs(call)); }
    catch { /* 参数或分类器不可用时采用保守类别。 */ }
    return { toolCallId: call.id, toolName: call.name, toolSideEffect: effect,
      ...externalReceipt(run, call),status: "planned" };
  });
  if (host.onToolsPlanned) host.onToolsPlanned(declarations);
  else for (const declaration of declarations) host.onToolLifecycle?.(declaration);
  const interactive = host.includeInteractiveTools === false ? new Set<string>() : new Set(["ask_user", "confirm_uncertain_effect"]);
  const asks = toolCalls.filter((call) => interactive.has(call.name));
  const ordinary = toolCalls.filter((call) => !interactive.has(call.name));
  if (asks.length > 0) {
    host.onEvent?.({ type: "candidate_text_discard", roundId: `round-${run.rounds}` });
    try { await runAskUserRound(run, asks, ordinary); }
    catch (cause) { if (isCancellationError(cause, host.signal)) return "cancelled"; throw cause; }
    run.streamController.discardProgressBuffer();
    return "completed";
  }
  const buffered = run.streamController.flushProgressBufferAsProgress();
  if (buffered) host.onEvent?.({ type: "progress_text", content: buffered });
  const readBudget = workReadBudget(run, ordinary);
  // Named jobs keep their identity. If named and automatic workers could compete
  // for the same lease, queue them; never substitute a different requested role.
  const namedReads = researchSlots ? ordinary.flatMap(call => {
    const args = tryParseToolCallArgs(call);
    return typeof args?.partner_id === "string" ? [args.partner_id] : [];
  }) : [];
  const sharedIdentity = namedReads.length > 0 && (namedReads.length !== ordinary.length || new Set(namedReads).size !== namedReads.length);
  const researchLimit = sharedIdentity ? 1 : namedReads.length || host.delegationRouting?.researchConcurrency || run.config.maxParallelToolCalls;
  let scheduled: ToolCallScheduleResult;
  try {
    scheduled = await scheduleToolCalls({
      calls: ordinary, signal: host.signal,
      // Only a verified, pure read batch can use the existing delegation pool.
      // Mixed rounds and writers retain the serial coordinator path.
      maxParallel: !researchSlots && host.delegationRouting && ordinary.some(call => call.name === DELEGATE_AGENT_TOOL_ID)
        ? 1 : researchSlots ? Math.min(run.config.maxParallelToolCalls, researchLimit) : run.config.maxParallelToolCalls,
      ...(researchSlots ? { deferGroupCommit: true } : {}),
      onFailure: (cause) => { run.toolExecutionFailure ??= { error: cause }; host.quiesceExecution?.(); },
      classify: (call) => {
        const slot = researchSlots?.get(call);
        // A skipped receipt does not occupy a worker slot or issue a child credential.
        if (slot && "skip" in slot) return "parallel";
        const mode = classifyToolExecutionMode(call, host.tools);
        return mode === "delegation" && !host.toolContext?.execution ? "exclusive" : mode;
      },
      execute: (invocation) => {
        const control=guarded.get(invocation.call);
        if(control)return Promise.resolve(control());
        const slot = researchSlots?.get(invocation.call);
        if (!slot) return executeToolCallWithRetry(run, invocation, readBudget);
        if ("skip" in slot || !invocation.delegationScope) return Promise.resolve<ToolDispatchResult>({
          outcome: "not_executed", category: "runtime_safety", tool: invocation.call.name,
          message: "skip" in slot ? slot.skip : "本轮没有 Researcher 执行凭据；未派出",
        });
        return executeToolCallWithRetry(run, { ...invocation,
          delegationScope: { ...invocation.delegationScope, researchRoute: slot.route },
        }, readBudget);
      },
      closeGroup: (group) => host.toolContext?.execution?.coordinator.closeGroup(group) ?? Promise.resolve(),
      commit: ({ call }, result) => commitToolResult(run, call, researchSlots ? { ...result, toolSideEffect: "read_only" } : result, readBudget),
      notExecuted: async ({ call }, reason): Promise<ToolDispatchResult> => reason === "execution_error"
        ? { outcome: "failure", category: "fatal", tool: call.name, message: "工具执行异常，结果不可用（execution error）" }
        : { outcome: "not_executed", category: "runtime_safety", tool: call.name, message: reason },
    });
  } catch (cause) {
    if (!run.toolExecutionFailure && isCancellationError(cause, host.signal)) return "cancelled";
    throw cause;
  }
  return scheduled.cancelled || host.signal?.aborted ? "cancelled" : "completed";
}
function externalReceipt(run: AgentLoopRun, call: ToolCall): { externalTargetFingerprint?: string } {
  const external = run.disclosureRefs?.has(call) || run.input.tools.some(t => t.id === call.name && isExternalDefinition(t));
  const args = external ? tryParseToolCallArgs(call) : undefined;
  return args ? { externalTargetFingerprint: digestInvocation(toolCallFingerprint(call.name, args)) } : {};
}
function requireAssistantEntryId(run: AgentLoopRun): string {
  if (!run.currentAssistantEntryId) throw new Error("TRANSCRIPT_ASSISTANT_ENTRY_MISSING");
  return run.currentAssistantEntryId;
}
function preserveUncertainEffectIfNeeded(run: AgentLoopRun, call: ToolCall, toolSideEffect?: SideEffectKind): void {
  if (toolSideEffect !== "non_idempotent_side_effect") return;
  const id = `${run.input.runId ?? run.input.toolContext?.runId ?? "unknown-run"}:${call.id}`;
  if (run.state.uncertainEffects.some((entry) => entry.id === id)) return;
  const parsed = tryParseToolCallArgs(call);
  const canonical = toolCallFingerprint(call.name, parsed ?? {});
  run.state.uncertainEffects.push({ id, toolCallId: call.id, fingerprint: digestInvocation(canonical),
    ...(parsed === undefined ? { argumentsUnavailable: true as const } : {}), toolName: call.name, message: "工具已执行，但结果持久化失败，效果状态未知" });
}
async function commitToolResultMessage(run: AgentLoopRun, input: {
  call: ToolCall; message: ChatMessage; outcome: ToolCallOutcome; fullRef?: string; fileRead?: FileReadEvidence;
  roundId: string; toolSideEffect?: SideEffectKind; retrievalCurrent?:()=>boolean;historicalRead?:HistoricalReadProof; denied?:ToolDispatchResult;taskProof?:TaskEffectProof;
}): Promise<DurableToolResultReceipt|void> {
  const advertised = run.disclosureRefs?.has(input.call) ? CALL : run.routedToolDeclarations?.get(input.call)?.name;
  const message = advertised ? { ...input.message, name: advertised } : input.message;
  const codeCommand=stageCodeResult(run.input,run.currentAssistantEntryId,input.call);
  run.messages.push(message);
  try {
    const parent=run.input.transcriptSink ? requireAssistantEntryId(run):undefined;
    const durable=await run.input.transcriptSink?.appendToolResult({ assistantEntryId: parent!, message,
      outcome: input.outcome, ...(codeCommand?{codeCommand}:{}), ...(input.fullRef ? { fullRef: input.fullRef } : {}), ...(input.fileRead ? { fileRead: input.fileRead } : {}), roundId: input.roundId });
    if(input.retrievalCurrent){
      bindLiveRetrievalMessage(message,input.retrievalCurrent,input.outcome==="success"&&!run.input.memoryRun?run:undefined);
      if(run.input.transcriptSink)bindScopedRetrievalReceipt(run.input.transcriptSink,message,input.retrievalCurrent,parent,input.historicalRead);
    }
    if(input.denied && input.outcome!=="success"){
      const current=bindRetrievalDenial(run,message,input.denied);
      if(current && run.input.transcriptSink)
        bindScopedRetrievalReceipt(run.input.transcriptSink,message,current,parent);
    }
    const task=input.taskProof;
    if(run.input.trackTaskContinuation&&task&&isDurableToolResultReceipt(durable)&&durable.runId===task.runId&&durable.callId===task.callId){
      if(input.outcome==="success"&&task.effectKey){
        const completed=run.state.completedEffectKeys??=[];if(!completed.includes(task.effectKey))completed.push(task.effectKey);
      }
      applyTaskEffectObservation(run.state,task);
    }
    run.checkpoint();
    if (run.checkpointFailure) throw new Error(`执行状态保存失败：${run.checkpointFailure}`);
    confirmCodeResult(run.input,input.call,codeCommand);
    return durable;
  } catch (cause) {
    preserveUncertainEffectIfNeeded(run, input.call, input.toolSideEffect);
    throw new TranscriptWriteError("tool_result", cause);
  }
}
async function runAskUserRound(run: AgentLoopRun, askCalls: ToolCall[], otherCalls: ToolCall[]): Promise<void> {
  const host = run.input;
  const selected = askCalls[0];
  for (const call of askCalls.slice(1)) {
    const paired = toolResultMessage(call, { outcome: "not_executed", reason: "not_executed_due_to_another_ask" });
    await commitToolResultMessage(run, { call, message: paired, outcome: "not_executed", roundId: `round-${run.rounds}` });
    host.onToolLifecycle?.({ toolCallId: call.id, toolName: call.name, toolSideEffect: "read_only", status: "not_executed" });
    recordToolSpan({
      toolName: call.name, toolCallId: call.id, realTarget: call.name, outcome: "not_executed", durationMs: 0,
      rawArgs: tryParseToolCallArgs(call), errorCode: "not_executed_due_to_another_ask",
      round: run.rounds, sessionId: host.toolContext?.conversationId ?? null, runId: host.runId ?? host.toolContext?.runId ?? null,
    });
    notifyToolFinished(run, call, "not_executed");
  }
  for (const call of otherCalls) {
    const paired = toolResultMessage(call, { outcome: "not_executed", reason: "not_executed_due_to_clarification" });
    await commitToolResultMessage(run, { call, message: paired, outcome: "not_executed", roundId: `round-${run.rounds}` });
    host.onToolLifecycle?.({ toolCallId: call.id, toolName: call.name, toolSideEffect: resolveCallSideEffect(run, call), status: "not_executed" });
    const targetInfo = resolveTelemetryTarget(run, call, tryParseToolCallArgs(call));
    recordToolSpan({
      toolName: targetInfo.realTarget, realTarget: targetInfo.realTarget, outcome: "not_executed", durationMs: 0,
      rawArgs: tryParseToolCallArgs(call), errorCode: "not_executed_due_to_clarification",
      ...(targetInfo.routeTier ? { routeTier: targetInfo.routeTier } : {}),
      round: run.rounds, sessionId: host.toolContext?.conversationId ?? null, runId: host.runId ?? host.toolContext?.runId ?? null,
    });
    notifyToolFinished(run, call, "not_executed");
  }
  const parsed = tryParseToolCallArgs(selected);
  const event = hookEvent(run, selected);
  let began: number | undefined;
  let observed: ToolDispatchResult | undefined;
  try {
    observed = await raceWithSignal(dispatchToolCall(selected, { ...run.askDispatchContext,
      allowPreToolUse: preToolUseGate(host.lifecycleHooks, event),
      onExecutionStarted: () => {
        if (!parsed) return;
        host.onEvent?.({ type: "tool_start", toolCallId: selected.id, toolName: selected.name, args: parsed });
        run.clock.startUserWait();
        began = Date.now();
        host.onToolLifecycle?.({ toolCallId: selected.id, toolName: selected.name, toolSideEffect: "read_only", status: "started" });
      },
    }), host.signal);
  } finally {
    if (began !== undefined) {
      run.clock.stopUserWait();
      const outcome = observed ? settledHookOutcome(observed) : "unknown";
      if (outcome) emitPostToolUse(host.lifecycleHooks, { ...event, outcome });
    }
  }
  host.onEvent?.({ type: "tool_end", toolCallId: selected.id, outcome: observed.outcome === "success" ? "success" : "failure", preview: observed.message.slice(0, 200) });
  const paired = toolResultMessage(selected, observed);
  await commitToolResultMessage(run, { call: selected, message: paired, outcome: observed.outcome, roundId: `round-${run.rounds}` });
  host.onToolLifecycle?.({ toolCallId: selected.id, toolName: selected.name, toolSideEffect: "read_only",
    ...(selected.name === "confirm_uncertain_effect" && observed.outcome === "success" && observed.confirmedEffectId
      ? { confirmedEffectId: observed.confirmedEffectId } : {}),
    status: observed.outcome === "unknown" ? "unknown" : observed.outcome === "not_executed" ? "not_executed" : "committed" });
  const askNotExecuted = observed.outcome === "not_executed"
    || observed.rawResult?.toolExecuted === false
    || (began === undefined && (observed.category === "permission_denied" || observed.category === "invalid_arguments" || observed.category === "not_found"));
  recordToolSpan({
    toolName: selected.name, toolCallId: selected.id, realTarget: selected.name,
    outcome: askNotExecuted ? "not_executed" : observed.outcome,
    durationMs: began !== undefined ? Math.max(0, Date.now() - began) : 0,
    rawArgs: parsed, errorCode: safeToolErrorCode(observed), cancelled: host.signal?.aborted === true && askNotExecuted,
    round: run.rounds, sessionId: host.toolContext?.conversationId ?? null, runId: host.runId ?? host.toolContext?.runId ?? null,
  });
  notifyToolFinished(run, selected, observed.outcome, began);
}
// Allocate once, before parallel reads start. Measured usage includes provider-side
// context the local estimate cannot see; neither is a guarantee for the next turn.
function workReadBudget(run: AgentLoopRun, calls: ToolCall[]): number | undefined {
  const { toolContext, toolOutputStore, allowedBuiltinToolIds } = run.toolDispatchContext;
  if (toolContext?.mode !== "work" || !toolOutputStore || !toolContext.conversationId || !toolContext.runId
      || !calls.some(call => call.name === "read_file" || call.name === READ_TOOL_RESULT_TOOL_ID)
      || (allowedBuiltinToolIds && !allowedBuiltinToolIds.has(READ_TOOL_RESULT_TOOL_ID))) return;
  const prefix = buildStableSystemPrefix(run.input.promptLayers ?? { stablePrefix: run.input.systemPrompt });
  const { contextWindowTokens, reservedOutputTokens, safetyMarginTokens } = run.config;
  const budget = computeTokenBudget(prefix, run.allToolSpecs, run.messages, contextWindowTokens, reservedOutputTokens, safetyMarginTokens);
  const estimate = budget.estimatedInput + estimateTokens(run.pluginContext?.value ?? "")
    + run.messages.reduce((sum, message) => sum + (message.toolCalls?.length ? estimateTokens(JSON.stringify(message.toolCalls)) : 0), 0);
  const usage = run.measuredUsage;
  const measured = usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens > 0
    ? usage.inputTokens + Math.max(0, usage.outputTokens || 0) : 0;
  return Math.max(0, Math.floor((budget.usableInputBudget - Math.max(estimate, measured)) / calls.length));
}

// Measure the serialized receipt, including escaped text, references and the
// continuation hint. Even a zero-body receipt has an irreducible cost.
function fitReadPreview<T>(high: number, project: (count: number) => T, fits: (candidate: T) => boolean): T {
  let low = 0;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(project(mid))) low = mid;
    else high = mid - 1;
  }
  return project(low);
}

function readContinuation(offset: number, count: number): string {
  return count > 0 ? `按需用 read_tool_result 从 offset=${offset + count} 续读。`
    : `上下文不足，本轮停止读取；腾出空间后用 read_tool_result 从 offset=${offset} 恢复。`;
}

function limitWorkRead(run: AgentLoopRun, call: ToolCall, result: ToolDispatchResult, budget?: number): ToolDispatchResult {
  const context = run.toolDispatchContext.toolContext;
  if (budget === undefined || call.name !== "read_file" || result.outcome !== "success" || !context?.conversationId || !context.runId
      || result.output === undefined || result.preview === undefined || result.message !== result.preview || result.toolOutputRef) return result;
  const fullOutputRef = result.retrievalCurrent ? undefined : toolOutputResultRef(toolOutputRecordId(context.conversationId, run.input.toolOutputStore?.modelSectionRunId ?? context.runId, call.id));
  const fits = (candidate: ToolDispatchResult) =>
    estimateMessageTokens([toolResultMessage(call, { ...candidate, fullOutputRef })]) <= budget;
  if (fits(result)) return result;
  const points = Array.from(result.output);
  return fitReadPreview(Math.min(points.length, Array.from(result.preview).length), count => ({
    ...result, truncated: true, preview: points.slice(0, count).join(""),
    message: `共 ${points.length} 个 Unicode 码点；${result.retrievalCurrent ? "Use read_file with a narrower line range to continue." : readContinuation(0, count)}`,
  }), fits);
}

// Rereads already refer to the stored original. Only bound their model-facing
// projection; never persist a page as another result or expose it in tool_end.
function workReadResultMessage(call: ToolCall, result: ToolDispatchResult, budget?: number): ChatMessage {
  const paired = toolResultMessage(call, result);
  if (budget === undefined || call.name !== READ_TOOL_RESULT_TOOL_ID || result.outcome !== "success"
      || !result.output || estimateMessageTokens([paired]) <= budget) return paired;
  const page = JSON.parse(result.output) as ReadToolOutputResult | FindToolOutputResult;
  const project = (partial: typeof page, message: string) =>
    toolResultMessage(call, { ...result, message, truncated: true, preview: JSON.stringify(partial) });
  const fits = (candidate: ChatMessage) => estimateMessageTokens([candidate]) <= budget;
  if ("matches" in page) {
    if (!page.matches.length) return paired;
    return fitReadPreview(page.matches.length, count => project({
      ...page, matches: page.matches.map((match, i) => i < count ? match : { ...match, preview: "" }),
    }, `匹配 ${page.matches.length} 处，显示 ${count} 段预览；${count ? "可按 offset 读取对应片段。" : "本轮停止读取，腾出空间后按 offset 恢复。"}`), fits);
  }
  if (!page.content) return paired;
  const points = Array.from(page.content);
  return fitReadPreview(points.length, count => project({ ...page, content: points.slice(0, count).join("") },
    readContinuation(page.offset, count)), fits);
}

async function executeToolCallWithRetry(run: AgentLoopRun, execution: ToolCallExecution, readBudget?: number): Promise<ToolDispatchResult> {
  const invocation = execution.call;
  if (tryParseToolCallArgs(invocation) === undefined) return dispatchToolCall(invocation, run.toolDispatchContext);
  const failures = run.state.toolFailureStreaks?.[invocation.name];
  if (isToolBreakerTripped(failures)) return { outcome: "not_executed", category: "runtime_safety", tool: invocation.name, message: toolBreakerMessage(invocation.name, failures ?? 0) };
  const host = run.input;
  const isolatedResearch = execution.delegationScope?.researchRoute !== undefined;
  const effect = isolatedResearch ? "read_only" : resolveCallSideEffect(run, invocation);
  const event = hookEvent(run, invocation);
  let attemptStarted = false;
  const context = { ...run.toolDispatchContext, externalSchemaRef: run.disclosureRefs?.get(invocation), delegationScope: execution.delegationScope,
    allowPreToolUse: preToolUseGate(host.lifecycleHooks, event),
    checkPermission: run.toolDispatchContext.checkPermission ? (toolId: string, args: Record<string, unknown>) => raceWithSignal(
      run.toolDispatchContext.checkPermission!(toolId, args, host.signal, { toolCallId: invocation.id }), host.signal) : undefined,
    onExecutionStarted: () => {
      if(isRepairEditTool(invocation.name)){
        reserveRepairEdit(run.toolDispatchContext.toolContext,invocation.id,invocation.name);
      }else if(effect!=="read_only"&&invocation.name!=="run_verification"){
        noteOtherRepairMutation(run.toolDispatchContext.toolContext);
      }
      if (!run.toolCallStartedAt.has(invocation.id)) {
        host.onToolLifecycle?.({ toolCallId: invocation.id, toolName: invocation.name, toolSideEffect: effect, ...externalReceipt(run, invocation), status: "started" });
        run.toolCallStartedAt.set(invocation.id, Date.now());
      }
      attemptStarted = true;
    },
  };
  const invoke = async (): Promise<ToolDispatchResult> => {
    try { return await dispatchToolCall(invocation, context); }
    catch (cause) {
      if (isCancellationError(cause, host.signal) && !run.toolCallStartedAt.has(invocation.id)) return {
        outcome: "not_executed", category: "runtime_safety", tool: invocation.name, message: "aborted_before_dispatch",
      };
      throw cause;
    }
  };
  let finalOutcome: PostToolHookEvent["outcome"] | undefined;
  let executionPending = false;
  const observe = async () => {
    attemptStarted = false;
    executionPending = true;
    const result = await invoke();
    executionPending = false;
    if (attemptStarted) finalOutcome = settledHookOutcome(result) ?? finalOutcome;
    return result;
  };
  try {
    let observed = await observe();
    let remainingLimit = Number.POSITIVE_INFINITY;
    for (let attempt = 0; !isolatedResearch && !host.signal?.aborted && observed.outcome === "failure"; attempt++) {
      if (observed.retryDecision === "no_retry") break;
      const category = observed.category ?? classifyToolResultError(observed.rawResult
        ?? { toolId: invocation.name, args: {}, output: "", status: "failed" } as ToolCallResult);
      if (decideRetry(category, effect) !== "retry") break;
      const policy = getRetryParams(category);
      remainingLimit = Math.min(remainingLimit, policy.maxRetries);
      if (attempt >= remainingLimit) break;
      await sleepWithJitter(policy.backoffMs[attempt] ?? 1000, host.signal);
      if (host.signal?.aborted) break;
      observed = await observe();
    }
    return await persistToolDispatchResult(invocation, limitWorkRead(run, invocation, observed, readBudget), run.toolDispatchContext);
  } finally {
    if (run.toolCallStartedAt.has(invocation.id)) {
      const outcome = executionPending && attemptStarted ? "unknown" : finalOutcome;
      if (outcome) emitPostToolUse(host.lifecycleHooks, { ...event, outcome });
    }
  }
}
function readFileEvidence(call: ToolCall, result: ToolDispatchResult): FileReadEvidence | undefined {
  if (call.name !== "read_file" || result.outcome !== "success" || typeof result.output !== "string") return undefined;
  try {
    const data = JSON.parse(result.output) as Record<string, unknown>;
    if (data.success !== false && data.truncated === false && typeof data.path === "string"
      && typeof data.canonicalPath === "string" && typeof data.sha256 === "string"
      && Number.isInteger(data.startLine) && Number.isInteger(data.endLine) && Number.isInteger(data.totalLines)) return {
      path: data.path, canonicalPath: data.canonicalPath, sha256: data.sha256,
      startLine: data.startLine as number, endLine: data.endLine as number, totalLines: data.totalLines as number,
    };
  } catch { return undefined; }
  return undefined;
}
async function commitToolResult(run: AgentLoopRun, call: ToolCall, result: ToolDispatchResult, readBudget?: number): Promise<ToolScheduleCommitDecision> {
  const host = run.input;
  const effect = result.toolSideEffect ?? resolveCallSideEffect(run, call);
  const counters = (run.state.toolFailureStreaks ??= {});
  const failures = nextToolFailureStreak(counters[call.name], result.outcome);
  if (failures > 0) counters[call.name] = failures;
  else delete counters[call.name];
  const softCounters = (run.state.softRejectStreaks ??= {});
  let softRejectFuseTripped = false;
  let commitResult = result;
  if (result.softRejected === true) {
    const softStreak = (softCounters[call.name] ?? 0) + 1;
    softCounters[call.name] = softStreak;
    if (softStreak >= SOFT_REJECT_STREAK_THRESHOLD) {
      softRejectFuseTripped = true;
      const fuseNotice = `工具 ${call.name} 已连续 ${softStreak} 次被软拒绝，触发熔断并中止本轮执行以防止循环。`;
      commitResult = {
        ...result,
        message: result.message ? `${result.message}\n[软拒绝熔断] ${fuseNotice}` : `[软拒绝熔断] ${fuseNotice}`,
      };
    }
  } else if (result.outcome === "success") {
    delete softCounters[call.name];
  }
  if (commitResult.toolOutputRef && !run.toolOutputs.some((entry) => entry.recordId === commitResult.toolOutputRef?.recordId)) run.toolOutputs.push(commitResult.toolOutputRef);
  host.onEvent?.({ type: "tool_end", toolCallId: call.id, outcome: commitResult.outcome, preview: (commitResult.preview ?? commitResult.message).slice(0, 200),
    changes: extractFileChangesFromOutput(commitResult.output), taskResult: extractTaskResult(call.name, commitResult.output, host.toolContext?.execution?.scope.parentRunId ?? host.runId) });
  const paired = workReadResultMessage(call, commitResult, readBudget);
  const serializedOutput = typeof commitResult.output === "string"
    ? commitResult.output
    : String(paired.content ?? "");
  const probe = probeInboundToolOutput(serializedOutput, contentTrustFor(call.name, commitResult.outcome));
  if (probe.tainted) {
    const rank = (severity: "none" | "low" | "high") => (severity === "high" ? 2 : severity === "low" ? 1 : 0);
    const prev = run.state.inboundTaint;
    const signals = Array.from(new Set([...(prev?.signals ?? []), ...probe.signals]));
    const severity = !prev || rank(probe.severity) > rank(prev.severity) ? probe.severity : prev.severity;
    run.state.inboundTaint = { tainted: true, severity, signals };
    if (run.toolDispatchContext.toolContext) {
      run.toolDispatchContext.toolContext.inboundTaint = run.state.inboundTaint;
    }
  }
  const fileRead = readFileEvidence(call, commitResult);
  if (commitResult.artifactPage && call.name === LOAD_ARTIFACT_TOOL_ID) run.toolDispatchContext.artifactWindow?.attach(paired, commitResult.artifactPage);
  const taskProof=host.trackTaskContinuation?taskEffectProof(result):undefined;
  const durable=await commitToolResultMessage(run, { call, message: paired, outcome: commitResult.outcome, taskProof,
    ...(commitResult.fullOutputRef ? { fullRef: commitResult.fullOutputRef } : {}), ...(fileRead ? { fileRead } : {}), roundId: `round-${run.rounds}`, toolSideEffect: effect, retrievalCurrent:commitResult.retrievalCurrent,historicalRead:readHistoricalReadProof(commitResult),denied:retrievalDenialOrigin(result)?result:undefined });
  if(run.input.transcriptSink&&(call.name==="run_verification"||isRepairEditTool(call.name))){
    const settled=commitResult.outcome==="success"&&paired.toolCallId===call.id&&
      commitResult.rawResult?.toolExecuted!==false&&!commitResult.rawResult?.deduplicated;
    afterDurableRepairPair(run.toolDispatchContext.toolContext,call.id,call.name,settled,run.input.transcriptSink,durable);
  }
  const proved=taskProof&&isDurableToolResultReceipt(durable)&&durable.runId===taskProof.runId&&durable.callId===taskProof.callId&&commitResult.outcome==="success"?taskProof:undefined;
  host.onToolLifecycle?.({ toolCallId: call.id, toolName: call.name, toolSideEffect: effect, ...externalReceipt(run, call),
    ...(proved?.effectKey?{completedEffectKey:proved.effectKey}:{}),...(proved?.backgroundJobId?{backgroundJobId:proved.backgroundJobId}:{}),
    status: commitResult.outcome === "unknown" ? "unknown" : commitResult.outcome === "not_executed" ? "not_executed" : "committed" });
  const began = run.toolCallStartedAt.get(call.id);
  run.toolCallStartedAt.delete(call.id);
  const rawResultMeta = commitResult.rawResult as { deduplicated?: boolean; recoveryReplay?: boolean } | undefined;
  if (rawResultMeta?.deduplicated !== true && rawResultMeta?.recoveryReplay !== true && call.name !== CALL) {
    const parsedArgs = tryParseToolCallArgs(call);
    const targetInfo = resolveTelemetryTarget(run, call, parsedArgs, commitResult.output);
    const definition = run.input.tools.find((entry) => entry.id === call.name);
    const isExternalOrMcp = Boolean(definition && (definition.mcpServerId || isExternalDefinition(definition)));
    const wasNotExecuted = commitResult.outcome === "not_executed"
      || commitResult.rawResult?.toolExecuted === false
      || (began === undefined && (commitResult.category === "permission_denied" || commitResult.category === "invalid_arguments" || commitResult.category === "not_found"));
    const telemetryOutcome = wasNotExecuted ? "not_executed" : commitResult.outcome;
    recordToolSpan({
      toolName: isExternalOrMcp ? targetInfo.realTarget : call.name,
      realTarget: targetInfo.realTarget,
      outcome: telemetryOutcome,
      durationMs: began !== undefined ? Math.max(0, Date.now() - began) : 0,
      rawArgs: parsedArgs,
      ...(targetInfo.routeTier ? { routeTier: targetInfo.routeTier } : {}),
      errorCode: safeToolErrorCode(commitResult, isExternalOrMcp),
      round: run.rounds,
      sessionId: host.toolContext?.conversationId ?? null,
      runId: host.runId ?? host.toolContext?.runId ?? null,
    });
  }
  notifyToolFinished(run, call, commitResult.outcome, began);
  if (commitResult.outcome === "unknown" && effect === "non_idempotent_side_effect") {
    const parsed = tryParseToolCallArgs(call);
    const identity = toolCallFingerprint(call.name, parsed ?? {});
    const id = `${host.toolContext?.runId ?? "unknown-run"}:${call.id}`;
    if (!run.state.uncertainEffects.some((entry) => entry.id === id)) run.state.uncertainEffects.push({
      id, toolCallId: call.id, fingerprint: externalReceipt(run, call).externalTargetFingerprint ?? digestInvocation(identity), ...(parsed === undefined ? { argumentsUnavailable: true as const } : {}),
      toolName: call.name, message: "副作用已发起，但 Runtime 无法确认是否生效",
    });
    return "halt";
  }
  if (softRejectFuseTripped) return "halt";
  return commitResult.category === "fatal" ? "halt" : "continue";
}
/** 交互工具的结果是用户本人经由宿主回答的内容，不属于外部不可信数据。 */
const USER_RESPONSE_TOOLS: ReadonlySet<string> = new Set(["ask_user", "confirm_uncertain_effect"]);

/** 只有交互工具成功拿到的回答才算用户本人的话；失败、超时、未执行等宿主状态文本不是。 */
export function contentTrustFor(toolName: string, outcome?: unknown): "user_response" | "untrusted_tool_result" {
  return USER_RESPONSE_TOOLS.has(toolName) && outcome === "success" ? "user_response" : "untrusted_tool_result";
}

function toolResultMessage(call: ToolCall, observation: ToolObservation | { outcome: string; reason: string }): ChatMessage {
  const visible = { ...observation } as Record<string, unknown>;
  if (visible.truncated === true) visible.output = visible.preview ?? visible.message;
  // The dispatcher mirrors the read body for UI previews. Keep one bounded copy in
  // the paired tool message without altering local evidence or distinct diagnostics.
  if ((call.name === "read_file" || call.name === READ_TOOL_RESULT_TOOL_ID) && visible.outcome === "success" && typeof visible.output === "string") {
    if (visible.message === visible.output) delete visible.message;
    if (visible.preview === visible.output) delete visible.preview;
  }
  if (visible.rejectContent !== undefined) visible.reject_content = visible.rejectContent;
  delete visible.rawResult;
  delete visible.toolOutputRef;
  delete visible.artifactPage;
  if (typeof visible.artifactRef === "string") {
    delete visible.output;
    delete visible.preview;
    delete visible.fullOutputRef;
    visible.message = "大工件已保存；仅在需要时用 load_artifact 读取片段。";
    visible.truncated = true;
  }
  // Set the host-owned label after copying so external content cannot forge it.
  visible.contentTrust = contentTrustFor(call.name, visible.outcome);
  return { role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify(visible) };
}
