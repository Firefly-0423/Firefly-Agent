import type { ConversationMode } from "./chat-types";

export type WorkCodeMode = Extract<ConversationMode, "work" | "code">;
export type RunRecoveryReason =
  | "unfinished" | "timeout" | "max_rounds" | "model_interrupted" | "unconfirmed_effect" | "process_interrupted";

type InterruptedRunDisplay = {
  runId: string;
  rounds: number;
  todoCount: number;
  updatedAt: number;
};

/** Display-only evidence. Supplying it back to Main does not authorize recovery or execution. */
export type InterruptedRunSummary = InterruptedRunDisplay & (
  | { kind: "work_code"; mode: WorkCodeMode; reason: RunRecoveryReason; desktopMode?: never }
  | { kind: "desktop"; desktopMode?: string; mode?: never; reason?: never }
);
