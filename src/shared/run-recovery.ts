import type { ConversationMode } from "./chat-types";

export type RunRecoveryReason = "unfinished" | "timeout" | "max_rounds" | "model_interrupted" | "unconfirmed_effect";

export interface InterruptedRunSummary {
  runId: string;
  rounds: number;
  todoCount: number;
  updatedAt: number;
  mode?: ConversationMode;
  desktopMode?: string;
  reason?: RunRecoveryReason;
}
