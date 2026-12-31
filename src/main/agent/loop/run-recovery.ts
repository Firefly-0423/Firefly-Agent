import { digestInvocation, recoveredExternalIdentity } from "./external-recovery-identity";
import { CALL } from "../../tooling/registry/disclosure-catalog";
import type { ToolCall, ChatMessage } from "../../model/providers/types";
import { tryParseToolCallArgs, toolCallFingerprint, type AgentLoopCacheState, type AgentState } from "./types";
import { isNonWritingDesktopCall } from "./uncertain-effect-guard";
import type { AgentRunSession } from "./run-store";

import type { PrepareWorkCodeRecoveryState, WorkCodeRecoveryToolResult } from "./work-code-recovery-types";
import type { UncertainEffect } from "./types";

const hostEffectKey = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const hostJobId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9._-]{1,160}$/.test(value);
export const workCodeBackgroundEffectId = (jobId: string) => `task-background:${jobId}`;
export function workCodeBackgroundEffect(jobId: string): UncertainEffect {
  return { id:workCodeBackgroundEffectId(jobId), toolCallId:jobId, toolName:"run_shell",
    fingerprint:digestInvocation(toolCallFingerprint("shell_job",{job_id:jobId})), argumentsUnavailable:true,
    message:"上一轮后台任务尚未取得真实终态；请查询原任务或核对结果，不要自动重新启动。" };
}
function safeUncertainEffect(effect: UncertainEffect): UncertainEffect {
  return { id:effect.id,toolCallId:effect.toolCallId,toolName:effect.toolName,
    fingerprint:hostEffectKey(effect.fingerprint)?effect.fingerprint:digestInvocation(effect.fingerprint),
    ...(effect.argumentsUnavailable?{argumentsUnavailable:true as const}:{}),
    message:"历史操作的实际效果尚未确认；先核实，不能自动重试。" };
}

/** Only the canonical Main owner can supply matched typed receipts. Never load the old transcript here. */
export const prepareWorkCodeRecoveryState: PrepareWorkCodeRecoveryState = (checkpoint,evidence) => {
  if(checkpoint.status!=="interrupted")throw Error("AGENT_RUN_RECOVERY_NOT_INTERRUPTED");
  const completed = new Set(checkpoint.resumedFromRunId ? (checkpoint.state.priorCompletedEffectKeys??[]).filter(hostEffectKey) : []);
  const uncertain = new Map<string,UncertainEffect>();
  for(const e of [...checkpoint.state.uncertainEffects,...evidence.uncertainEffects])uncertain.set(e.id,safeUncertainEffect(e));
  const matched=new Map<string,WorkCodeRecoveryToolResult>();
  const duplicates=new Set<string>();
  for(const proof of evidence.toolResults){
    if(proof.runId!==checkpoint.runId||proof.conversationId!==checkpoint.conversationId||!proof.assistantEntryId)continue;
    if(matched.has(proof.toolCallId))duplicates.add(proof.toolCallId);
    matched.set(proof.toolCallId,proof);
  }
  const launched=new Set<string>();
  const confirmations=new Set<string>();
  for(const raw of checkpoint.toolCalls){
    // Optional fields are written by the Main journal owner only, after its durable pair.
    const lifecycle=raw as typeof raw & {completedEffectKey?:string;backgroundJobId?:string};
    const candidate=matched.get(lifecycle.toolCallId);
    const proof=(!duplicates.has(lifecycle.toolCallId)&&candidate?.toolName===lifecycle.toolName)?candidate:undefined;
    if(lifecycle.toolName==="confirm_uncertain_effect"&&lifecycle.status==="committed"&&proof?.outcome==="success"&&lifecycle.confirmedEffectId){
      confirmations.add(lifecycle.confirmedEffectId);continue;
    }
    if(lifecycle.sideEffect==="read_only"||lifecycle.status==="planned"||lifecycle.status==="not_executed")continue;
    const committed=lifecycle.status==="committed"&&proof?.outcome==="success";
    // The reserved update_todo builtin only replaces validated in-memory task notes.
    // Its exact committed success pair is not an external mutation, and must never mint an effect key.
    // Missing, mismatched, ambiguous or unsuccessful receipts retain the existing conservative path.
    if(committed&&lifecycle.toolName==="update_todo")continue;
    const confirmed=committed&&hostEffectKey(proof.effectKey)&&proof.effectKey===lifecycle.completedEffectKey;
    if(confirmed)completed.add(proof.effectKey!);
    const verifiedLaunch=committed&&hostJobId(proof.backgroundJobId)&&proof.backgroundJobId===lifecycle.backgroundJobId;
    if(verifiedLaunch)launched.add(proof.backgroundJobId!);
    if(confirmed&&(!lifecycle.backgroundJobId||verifiedLaunch)||proof?.outcome==="not_executed")continue;
    const id=`${checkpoint.runId}:${lifecycle.toolCallId}`;
    if(!uncertain.has(id)){
      const digest=lifecycle.externalTargetFingerprint;
      const exact=hostEffectKey(digest)&&lifecycle.toolName!==CALL;
      uncertain.set(id,{id,toolCallId:lifecycle.toolCallId,toolName:lifecycle.toolName,
        fingerprint:exact?digest:digestInvocation(toolCallFingerprint(lifecycle.toolName,{})),
        ...(!exact?{argumentsUnavailable:true as const}:{}),
        message:"历史操作缺少可靠的已执行回执；请先核实，不能自动重试。"});
    }
  }
  // The state list is changed only on a live host settlement; old snapshots have no list.
  // An absent job ID in a modern list may reflect a later verified settlement.
  const pending=(checkpoint.state.pendingShellJobIds??[...launched]).filter(id=>hostJobId(id)&&(launched.has(id)||!!checkpoint.resumedFromRunId));
  const jobs=[...new Set(pending)];
  for(const id of jobs)uncertain.set(workCodeBackgroundEffectId(id),workCodeBackgroundEffect(id));
  for(const id of confirmations)uncertain.delete(id);
  return {
    state:{
      todoItems:checkpoint.state.todoItems.map(({id,status,content,activeForm})=>({id,status,content,...(activeForm!==undefined?{activeForm}:{})})),
      uncertainEffects:[...uncertain.values()],completedEffectKeys:[],priorCompletedEffectKeys:[...completed],pendingShellJobIds:jobs,
    },
    cache:{cacheEpoch:checkpoint.cache.cacheEpoch+1,epochReason:"recovery"},
    recoveryContext:"继续同一任务的剩余步骤，已完成的操作不重复。历史批准不授权新调用。后台任务发起不代表完成；请查询原任务的真实状态，状态不可查时先核实实际效果。",
  };
};

export type AgentRunRecoveryEnvironment = { enabledToolIds?: string[]; model?: string; provider?: string; workspaceRoot?: string };
export type PreparedAgentRunRecovery = { recoveryContext: string; cache: AgentLoopCacheState; state: AgentState; messages: ChatMessage[] };

export function prepareAgentRunRecovery(session: AgentRunSession, environment: AgentRunRecoveryEnvironment): PreparedAgentRunRecovery {
  if (session.status !== "interrupted") throw new Error("AGENT_RUN_RECOVERY_NOT_INTERRUPTED");
  if (session.request.isolatedDesktopOperator) throw new Error("AGENT_RUN_DESKTOP_OPERATOR_START_FRESH");
  if (session.request.workspaceRoot && environment.workspaceRoot !== session.request.workspaceRoot) throw new Error("AGENT_RUN_RECOVERY_WORKSPACE_MISMATCH");
  const transcript = JSON.parse(JSON.stringify(session.messages)) as ChatMessage[];
  const restored = JSON.parse(JSON.stringify(session.state)) as AgentState;
  const paired = new Set(transcript.flatMap((entry) => entry.role === "tool" && entry.toolCallId ? [entry.toolCallId] : []));
  const declared = new Map<string, ToolCall>();
  for (const entry of transcript) for (const call of entry.toolCalls ?? []) declared.set(call.id, call);
  const recorded = new Map(session.toolCalls.map((entry) => [entry.toolCallId, entry]));
  // A resumed run receives a copy, never a rewrite of the old run or its provider transcript.
  // 1.2.x stored comparable raw identities; hash once on this new state, including inherited effects.
  for (const effect of restored.uncertainEffects) {
    if (!/^sha256:[a-f0-9]{64}$/.test(effect.fingerprint)) effect.fingerprint = digestInvocation(effect.fingerprint);
  }
  for (const call of declared.values()) {
    const id = `${session.runId}:${call.id}`;
    const parsed = tryParseToolCallArgs(call);
    // Legacy unscoped IDs are not proof of a specific retry. For malformed args
    // we may reuse an existing same-tool *blanket blocker*, never an approval.
    const pending = restored.uncertainEffects.find(entry => entry.id === id) ??
      (parsed === undefined ? restored.uncertainEffects.find(entry => !entry.id.includes(":") &&
        entry.toolCallId === call.id && entry.toolName === call.name) : undefined);
    const nonWritingDesktop = isNonWritingDesktopCall(call.name, parsed);
    if (nonWritingDesktop && pending?.toolName === call.name) {
      restored.uncertainEffects = restored.uncertainEffects.filter(effect => effect !== pending);
    }
    const lifecycle = recorded.get(call.id);
    const hasPair = paired.has(call.id);
    if (pending && parsed === undefined) pending.argumentsUnavailable = true;
    const external = call.name === CALL || !!lifecycle?.externalTargetFingerprint;
    if (pending && external) Object.assign(pending, recoveredExternalIdentity(lifecycle));
    // A tool-role message pairs the protocol, not the physical operation. Only a
    // committed host confirmation for this exact effect authorizes a repeat.
    if (call.name === "confirm_uncertain_effect" && hasPair && lifecycle?.toolName === call.name &&
        lifecycle.status === "committed" && lifecycle.confirmedEffectId && parsed?.effectId === lifecycle.confirmedEffectId) {
      restored.uncertainEffects = restored.uncertainEffects.filter(effect => effect.id !== lifecycle.confirmedEffectId);
    }
    const dispatched = lifecycle?.status === "started" || lifecycle?.status === "unknown"
      || (call.name === CALL && (!lifecycle || (!hasPair && lifecycle.status === "committed")))
      || (!hasPair && call.name === "computer_use_desktop" && lifecycle?.status === "committed");
    if (dispatched && !pending && !nonWritingDesktop && lifecycle?.sideEffect !== "read_only") {
      const identity = external ? recoveredExternalIdentity(lifecycle) : {
        toolName: call.name, fingerprint: digestInvocation(toolCallFingerprint(call.name, parsed ?? {})),
        ...(parsed === undefined ? { argumentsUnavailable: true as const } : {}),
      };
      restored.uncertainEffects.push({ id, toolCallId: call.id, ...identity,
        message: "该外部副作用在应用中断时尚未确认结果" });
    }
    if (hasPair) continue;
    transcript.push({ role: "tool", toolCallId: call.id, content: JSON.stringify({
      outcome: dispatched ? "unknown_after_interruption" : "not_executed_after_interruption", tool: call.name,
      message: dispatched ? "应用在该副作用完成前中断；不得自动重放，先查证或询问用户。" : "应用在工具执行完成前中断；请根据当前任务自行决定是否重新读取。",
    }) });
  }
  const notices: string[] = [];
  if (session.foregroundDesktopObserved === true || typeof session.foregroundDesktopGoal === "string") notices.push(
    "Resume the original desktop task, not a new task. First call computer_use_desktop with kind=observe and inspect its live screenshot before any action. Do not reuse old coordinates or snapshot IDs. Verify what actually changed; skip completed actions. Never retry a potentially consequential action whose effect cannot be verified; ask the user instead.",
  );
  if (environment.provider && environment.model && (environment.provider !== session.request.provider || environment.model !== session.request.model)) {
    notices.push(`模型已变化：原为 ${session.request.provider}/${session.request.model}，当前为 ${environment.provider}/${environment.model}。`);
  }
  if (environment.enabledToolIds && session.request.enabledToolIds) {
    const available = new Set(environment.enabledToolIds);
    const absent = session.request.enabledToolIds.filter((name) => !available.has(name));
    if (absent.length > 0) notices.push(`恢复时不可用的旧工具：${absent.join(", ")}。不得假装调用成功。`);
  }
  return { messages: transcript, state: restored, cache: { cacheEpoch: session.cache.cacheEpoch + 1, epochReason: "recovery" },
    recoveryContext: [
      `这是从意外中断的运行 ${session.runId} 恢复的任务。`, `已完成轮数：${session.rounds}；Todo 是可变工作笔记，应据真实进展更新。`,
      "中断中的外部副作用已标为未知：不得自动重放，必须先查证、询问用户，或诚实说明无法确认。",
      ...notices,
    ].join("\n"),
  };
}
