import { findSafeCutPointForRetainedTokens } from "./compaction";
import type { AgentRunEvidence, AgentRunSession } from "./run-store";
import { digestInvocation, recoveredExternalIdentity } from "./external-recovery-identity";
import { CALL } from "../../tooling/registry/disclosure-catalog";
import { DEFAULT_AGENT_LOOP_CONFIG, tryParseToolCallArgs, toolCallFingerprint, type UncertainEffect } from "./types";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";
import { classifySAssistantSettlement } from "../../conversation/transcript/conversation-transcript-settlement";
import { frameRunInsertion, isRunInsertionEntry } from "./run-insertion-framing";
import type { ChatMessage, ToolCall } from "../../model/providers/types";
import type { ChatMessage as StoredChatMessage } from "../../../shared/chat-types";
import { autoCompactTriggerTokens, fitLocalContextReserves } from "../../../shared/context-window";

/** Run evidence for context assembly: identity, status and tool execution only (AgentRunStore.evidence). */
export interface TranscriptRunReader {
  get(runId: string): AgentRunEvidence | null;
  /** The whole run, for the rare recovery path that needs its messages. */
  session?(runId: string): AgentRunSession | null;
}
export interface MaterializedTranscript {
  throughSeq: number;
  uncertainEffects: UncertainEffect[];
  messageSources?: TranscriptEntry[];
  messages: ChatMessage[];
}
type UserEnvelope = Extract<TranscriptEntry, { kind: "user" | "turn_rewind" }>;
type AssistantEnvelope = Extract<TranscriptEntry, { kind: "assistant" }>;
type ActiveNode =
  | { kind: "user"; entry: UserEnvelope; text: string }
  | { kind: "assistant"; entry: AssistantEnvelope; toolResults: Map<string, { message: ChatMessage; entry: TranscriptEntry }> };

function findActiveUserIndex(active: ActiveNode[], turnId: string): number {
  let selected = -1, revision = -Infinity;
  active.forEach((node, offset) => {
    if (node.kind !== "user" || node.entry.turnId !== turnId) return;
    const candidate = node.entry.revision ?? 0;
    if (candidate > revision) { selected = offset; revision = candidate; }
  });
  return selected;
}
function syntheticToolMessage(call: ToolCall, outcome: "unknown" | "not_executed"): ChatMessage {
  return {
    role: "tool", toolCallId: call.id, name: call.name,
    content: JSON.stringify({
      outcome, tool: call.name,
      message: outcome === "unknown"
        ? "该工具已启动但结果未知（中断或轨迹写入失败）；不得自动重放，先查证或询问用户。"
        : "该工具从未执行（排队未启动即中断）；请根据当前任务自行决定是否重新调用。",
    }),
  };
}
function addUncertainEffect(effects: UncertainEffect[], runId: string | undefined, call: ToolCall, receipt?:import("./run-store").PersistedToolCall): void {
  if (effects.some((candidate) => candidate.id === `${runId ?? "unknown-run"}:${call.id}`)) return;
  const decoded = tryParseToolCallArgs(call);
  effects.push({
    id: `${runId ?? "unknown-run"}:${call.id}`, toolCallId: call.id,
    ...(call.name===CALL || receipt?.externalTargetFingerprint ? recoveredExternalIdentity(receipt) : {
      fingerprint:digestInvocation(toolCallFingerprint(call.name,decoded??{})),toolName:call.name,...(decoded===undefined?{argumentsUnavailable:true as const}:{})}),
    message: "该外部副作用在应用中断时尚未确认结果",
  });
}

export function materializeTranscript(entries: TranscriptEntry[], reader: TranscriptRunReader, options: { conversationId?: string; missingRunEvidence?: "unknown" } = {}): MaterializedTranscript {
  // A run with several tool rounds is referenced by several assistant entries; read each run once per pass.
  const read = new Map<string, AgentRunEvidence | null>();
  const runReader: TranscriptRunReader = { get: runId => { if (!read.has(runId)) read.set(runId, reader.get(runId)); return read.get(runId)!; } };
  const view: ActiveNode[] = [];
  const declarations = new Map<string, Extract<ActiveNode, {kind:"assistant"}>>();
  const unresolved: UncertainEffect[] = [];
  let lastSequence = 0;
  for (const envelope of entries) {
    lastSequence = Math.max(lastSequence, envelope.seq);
    switch (envelope.kind) {
      case "user": view.push({ kind: "user", entry: envelope, text: envelope.payload.text }); break;
      case "assistant": {
        const node = { kind: "assistant" as const, entry: envelope, toolResults: new Map() };
        declarations.set(envelope.id, node); view.push(node); break;
      }
      case "tool_result": {
        const owner = declarations.get(envelope.payload.assistantEntryId);
        if (owner && owner.kind === "assistant" && !owner.toolResults.has(envelope.payload.toolCallId)) {
          owner.toolResults.set(envelope.payload.toolCallId, { message: envelope.payload.message, entry: envelope });
        }
        break;
      }
      case "turn_rewind": {
        const anchor = findActiveUserIndex(view, envelope.payload.anchorUserTurnId);
        if (envelope.payload.disposition === "keep_user") {
          if (anchor >= 0) view.length = anchor + 1;
        } else {
          if (anchor >= 0) view.length = anchor;
          view.push({ kind: "user", entry: envelope, text: envelope.payload.replacementUser?.text ?? "" });
        }
        break;
      }
    }
  }
  // 同一 assistant turn 同时存在受控与常规写入时，受控条目是权威版本，常规条目跳过；
  // 多条受控视为与投影一致的 unknown，整轮都不进入上下文。
  // 只有常规条目时不做合并：工具循环的每一轮声明都有各自的 tool_result，必须保留。
  const dispositions = new Map<string, ReturnType<typeof classifySAssistantSettlement>>();
  const controlledTurns = new Map<string, AssistantEnvelope[]>();
  for (const node of view) {
    if (node.kind !== "assistant") continue;
    dispositions.set(node.entry.id, classifySAssistantSettlement(entries, node.entry.id));
    const turnId = node.entry.turnId;
    if (typeof turnId !== "string" || !turnId) continue;
    if (node.entry.sSettlement === undefined && node.entry.roundId !== "s-response") continue;
    const bucket = controlledTurns.get(turnId);
    if (bucket) bucket.push(node.entry); else controlledTurns.set(turnId, [node.entry]);
  }
  const authoritativeOf = new Map<string, string | null>();
  for (const [turnId, bucket] of controlledTurns)
    authoritativeOf.set(turnId, bucket.length === 1 ? bucket[0].id : null);
  const sessionOf = (node: Extract<ActiveNode, {kind:"assistant"}>) => {
    const candidate = node.entry.runId ? runReader.get(node.entry.runId) : null;
    const session = candidate && (!options.conversationId ||
      (candidate.runId === node.entry.runId && candidate.conversationId === options.conversationId)) ? candidate : null;
    return session;
  };
  const isUnpairedUnknown = (invocation: ToolCall, execution: import("./run-store").PersistedToolCall | undefined, session: AgentRunEvidence | null) =>
    (invocation.name === CALL && (!execution || execution.status === "committed")) || execution?.status === "started"
    || execution?.status === "unknown" || (!session && options.missingRunEvidence === "unknown");
  // A UI rewind edits the model's visible history, not the physical effects a prior run may have made.
  for (const node of declarations.values()) {
    if (!node.entry.payload.toolCalls?.length) continue;
    const session = sessionOf(node);
    const executions = new Map(session?.toolCalls.map(r => [r.toolCallId,r]));
    for (const invocation of node.entry.payload.toolCalls) {
      const execution = executions.get(invocation.id), committed = node.toolResults.get(invocation.id);
      if (committed) {
        const record = committed.entry;
        if (record.kind === "tool_result" && (record.payload.outcome === "unknown" || execution?.status === "unknown") && execution?.sideEffect !== "read_only")
          addUncertainEffect(unresolved, node.entry.runId, invocation, execution);
        // Never consume an "authorized" string from the model, a gateway or ordinary tool output.
        if (invocation.name === "confirm_uncertain_effect" && record.kind === "tool_result" &&
            record.runId === node.entry.runId && record.payload.outcome === "success" &&
            execution?.toolName === invocation.name && execution.status === "committed" &&
            execution.confirmedEffectId && tryParseToolCallArgs(invocation)?.effectId === execution.confirmedEffectId) {
          const index = unresolved.findIndex(effect => effect.id === execution.confirmedEffectId);
          if (index >= 0) unresolved.splice(index, 1);
        }
      } else if (isUnpairedUnknown(invocation, execution, session) && execution?.sideEffect !== "read_only") {
        addUncertainEffect(unresolved, node.entry.runId, invocation, execution);
      }
    }
  }
  const messages: ChatMessage[] = [];
  const sources: TranscriptEntry[] = [];
  for (const node of view) {
    if (node.kind === "user") {
      // An insertion carries its frame only in the model context; the entry itself keeps the original text.
      messages.push({ role: "user", content: isRunInsertionEntry(node.entry) ? frameRunInsertion(node.text) : node.text });
      sources.push(node.entry); continue;
    }
    const disposition = dispositions.get(node.entry.id);
    if (disposition !== "legacy" && disposition !== "success") continue;
    const turnId = node.entry.turnId;
    if (typeof turnId === "string" && turnId && authoritativeOf.has(turnId)
      && authoritativeOf.get(turnId) !== node.entry.id) continue;
    const assistant = node.entry.payload;
    messages.push(assistant);
    sources.push(node.entry);
    if (!assistant.toolCalls?.length) continue;
    const session = sessionOf(node);
    const executions = new Map(session?.toolCalls.map(e => [e.toolCallId, e]));
    for (const invocation of assistant.toolCalls) {
      const committed = node.toolResults.get(invocation.id);
      if (committed) { messages.push(committed.message); sources.push(committed.entry); continue; }
      sources.push(node.entry);
      messages.push(syntheticToolMessage(invocation, isUnpairedUnknown(invocation, executions.get(invocation.id), session) ? "unknown" : "not_executed"));
    }
  }
  return { messages, messageSources: sources, uncertainEffects: unresolved, throughSeq: lastSequence };
}

export function projectSSettlementMessages(messages: readonly StoredChatMessage[], entries: TranscriptEntry[]): StoredChatMessage[] {
  const materialized = materializeTranscript(entries, { get: () => null });
  const liveIds = new Set(materialized.messageSources?.map((envelope) => envelope.id));
  const userEnvelopes = materialized.messageSources?.filter((envelope) => envelope.kind === "user" || envelope.kind === "turn_rewind") ?? [];
  return messages.map((display) => {
    const { sSettlement: discarded, ...projected } = display;
    if (display.role !== "model") return projected;
    const candidates = entries.filter((envelope) => envelope.kind === "assistant" && envelope.turnId === display.id && (envelope.sSettlement || envelope.roundId === "s-response"));
    const envelope = candidates.at(-1);
    if (!envelope || envelope.kind !== "assistant") return projected;
    let disposition = classifySAssistantSettlement(entries, envelope.id);
    if (disposition === "legacy") return projected;
    const user = [...userEnvelopes].reverse().find((candidate) => candidate.turnId === envelope.sSettlement?.userTurnId);
    if (candidates.length !== 1 || display.answersUserMessageId !== envelope.sSettlement?.userTurnId
      || user?.revision !== envelope.sSettlement?.userRevision || disposition === "success" && !liveIds.has(envelope.id)) disposition = "unknown";
    const settlement = { state: disposition, runId: envelope.runId ?? "", assistantEntryId: envelope.id, originalText: typeof envelope.payload.content === "string" ? envelope.payload.content : "" };
    if (disposition === "success") return {
      ...projected, content: settlement.originalText, sSettlement: settlement,
      runSnapshot: { ...display.runSnapshot, status: "terminal", terminalStatus: "success", runId: settlement.runId, updatedAt: envelope.at },
    };
    return { ...projected, content: "", sticker: undefined, ttsCacheKey: undefined, ttsCacheVersion: undefined, sSettlement: settlement };
  });
}

export async function buildModelContext(input: { store: ConversationTranscriptStore; conversationId: string; retainTokens: number; runReader: TranscriptRunReader }): Promise<MaterializedTranscript> {
  await input.store.waitForIdle(input.conversationId);
  const persisted = await input.store.read(input.conversationId);
  const context = materializeTranscript(persisted.entries, input.runReader, { conversationId: input.conversationId });
  const boundary = findSafeCutPointForRetainedTokens(context.messages, input.retainTokens);
  return { messages: context.messages.slice(boundary), messageSources: context.messageSources?.slice(boundary), uncertainEffects: context.uncertainEffects, throughSeq: persisted.throughSeq };
}
export function resolveTranscriptRetainTokens(contextWindowTokens: number, local = false): number {
  const {reservedOutputTokens, safetyMarginTokens} = DEFAULT_AGENT_LOOP_CONFIG;
  const reserves = local ? fitLocalContextReserves(contextWindowTokens, reservedOutputTokens, safetyMarginTokens) : { reservedOutputTokens, safetyMarginTokens };
  const budget = { ...reserves, threshold: DEFAULT_AGENT_LOOP_CONFIG.compactionThreshold };
  return autoCompactTriggerTokens(contextWindowTokens, budget);
}
