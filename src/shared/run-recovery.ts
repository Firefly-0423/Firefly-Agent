import type { ConversationMode } from "./chat-types";

/** Exact user continuation text accepted by the existing desktop UI and Main intent gate. */
export function isExplicitContinuationText(value:unknown):value is string {
  return typeof value==="string"&&/^(继续|继续上次任务|继续此任务|continue|resume last task|continue this task)$/i.test(value.trim());
}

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
