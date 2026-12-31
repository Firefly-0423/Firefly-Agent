import type { AgentRunSession } from "./run-store";
import type { AgentLoopCacheState, AgentState, UncertainEffect, ToolCallOutcome } from "./types";

/** Main-owned committed tool result metadata; no provider transcript, arguments, or approvals. */
export type WorkCodeRecoveryToolResult = Readonly<{
  conversationId: string;
  runId: string;
  assistantEntryId: string;
  toolCallId: string;
  toolName: string;
  outcome: ToolCallOutcome;
  /** Present only with current proven host operation identity; not derived from a result JSON field. */
  effectKey?: string;
  /** Only an independently proven host-owned launch, never a model or stale output job ID. */
  backgroundJobId?: string;
}>;

/** Obtained through the canonical transcript owner, not a renderer request or a copied provider history. */
export type WorkCodeRecoveryEvidence = Readonly<{
  /** Matched canonical assistant declaration + durable result + run lifecycle, in the owned conversation. */
  toolResults: readonly WorkCodeRecoveryToolResult[];
  uncertainEffects: readonly UncertainEffect[];
}>;

/** Main must project these fields explicitly, not hand the old provider session to recovery. */
export type WorkCodeRecoveryCheckpoint = Pick<AgentRunSession,
  "runId" | "conversationId" | "status" | "rounds" | "cache" | "toolCalls" | "recoveryReason" | "resumedFromRunId"> & {
  state: Pick<AgentState, "todoItems" | "uncertainEffects" | "completedEffectKeys" | "priorCompletedEffectKeys" | "pendingShellJobIds">;
};

export type PreparedWorkCodeRecoveryState = {
  state: AgentState;
  cache: AgentLoopCacheState;
  recoveryContext: string;
};

/** Restores only task state. The next model request gets fresh authorized canonical history separately. */
export type PrepareWorkCodeRecoveryState = (
  checkpoint: WorkCodeRecoveryCheckpoint,
  evidence: WorkCodeRecoveryEvidence,
) => PreparedWorkCodeRecoveryState;
