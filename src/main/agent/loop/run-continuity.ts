import type { WorkCodeMode, RunRecoveryReason } from "../../../shared/run-recovery";
import type { FireflyRunTerminalResult } from "../../../shared/run-terminal";
import type { TodoItem } from "./types";

export function isWorkCodeMode(mode: string | undefined): mode is WorkCodeMode {
  return mode === "work" || mode === "code";
}

/** Classifies terminal evidence, not recovery authorization. Main separately checks ownership and current scope. */
export function workCodeRecoveryReason(
  mode: string | undefined,
  terminal: FireflyRunTerminalResult,
  todos: readonly TodoItem[],
  userStopped = false,
  trustedPendingBackgroundJob = false,
): RunRecoveryReason | undefined {
  if (!isWorkCodeMode(mode) || userStopped || terminal.status === "cancelled") return;
  if (terminal.status === "timeout") return terminal.reason === "max_rounds" ? "max_rounds" : "timeout";
  if (terminal.status === "runtime_error" && terminal.errorSource === "model" &&
    (terminal.reason === "E_MODEL_CONNECTION_LOST" || terminal.reason === "E_MODEL_REQUEST_TIMEOUT")) return "model_interrupted";
  if ((terminal.status === "success" && terminal.externalEffectsMayContinue) ||
    (terminal.status === "runtime_error" && terminal.reason === "E_BACKGROUND_JOB_UNCONFIRMED" && terminal.errorSource === "tool" && trustedPendingBackgroundJob)) return "unconfirmed_effect";
  if (terminal.status === "success" && todos.some(todo => todo.status === "pending" || todo.status === "in_progress")) return "unfinished";
}
