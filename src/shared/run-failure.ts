/** Public failure metadata is a finite vocabulary, never an exception message/body. */
const sources = {
 AGENT_RUN_RECOVERY_NOT_CURRENT:"runtime", AGENT_RUN_RECOVERY_BUSY:"runtime", AGENT_RUN_RECOVERY_WORKSPACE_MISMATCH:"runtime",
 E_BACKGROUND_JOB_UNCONFIRMED:"tool", AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE:"runtime", AGENT_RUN_DESKTOP_RECOVERY_NOT_CURRENT:"runtime",
 PLAN_REQUEST_NEEDS_CONFIRMATION:"runtime", WORKSPACE_SELECTION_REQUIRED:"runtime",
 E_HARNESS_FAILURE:"runtime", E_CONTEXT_FAILURE:"context", E_TOOL_EXECUTION_FAILED:"tool",
 E_AGENT_NO_PROGRESS:"runtime", E_AGENT_GRAPH_ITERATION_LIMIT:"runtime", CODE_WRITE_PILOT_STALE:"runtime", CODE_WRITE_PILOT_LOCAL_MODEL_REQUIRED:"runtime",
 E_MODEL_REQUEST_FAILED:"model", E_MODEL_CONNECTION_LOST:"model", E_MODEL_REQUEST_TIMEOUT:"model", E_MODEL_HTTP_ERROR:"model", E_MODEL_RESPONSE_PARSE_FAILED:"model", E_MODEL_SAFETY_BLOCKED:"model",
 E_SHELL_EXIT:"tool", E_SHELL_SPAWN:"tool", E_TOOL_TIMEOUT:"tool",
 E_DESKTOP_BACKGROUND_NOT_APPROVED:"tool", E_DESKTOP_WINDOW_SELECTION_CANCELLED:"tool", E_DESKTOP_WINDOW_SELECTION_CHANGED:"tool", E_DESKTOP_WINDOW_LIST_UNAVAILABLE:"tool",
 E_DESKTOP_BACKGROUND_OBSERVATION_UNAVAILABLE:"tool",
 E_DESKTOP_BACKGROUND_ACTION_OBSERVATION_FAILED:"tool", E_DESKTOP_BACKGROUND_ACTION_UNKNOWN:"tool",
 MEMORY_CONTEXT_TRANSCRIPT_SECRET:"context", MEMORY_CONTEXT_INPUT_INVALID:"context",
 MEMORY_CONTEXT_TOOL_PAIR_INVALID:"context", MEMORY_CONTEXT_CAPTURE_FAILED:"context",
 MEMORY_CONTEXT_REQUEST_CHANGED:"context", MEMORY_CONTEXT_RECENT_INCOMPLETE:"context",
 MEMORY_CONTEXT_SEND_UNKNOWN:"context", MEMORY_CONTEXT_SETTLEMENT_UNKNOWN:"context",
 MEMORY_CONTEXT_PROVIDER_CONTINUATION_UNAVAILABLE:"context",
 MEMORY_CONTEXT_SOURCE_UNAVAILABLE:"context", MEMORY_CONTEXT_RESPONSE_FAILED:"context",
 MEMORY_CONTEXT_CANCELLED:"context", MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE:"context",
 MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE:"context", MEMORY_CONTEXT_OLLAMA_WINDOW_UNVERIFIED:"context",
 MEMORY_CONTEXT_BUDGET_EXCEEDED:"context", MEMORY_CONTEXT_BUDGET_UNKNOWN:"context", MEMORY_CONTEXT_BUDGET_UNPROVEN:"context",
 MEMORY_TASK_TOKEN_BUDGET_EXCEEDED:"context", MEMORY_TASK_TOKEN_BUDGET_UNAVAILABLE:"context", MEMORY_TASK_TOKEN_OUTPUT_UNVERIFIED:"context",
 MEMORY_CONTEXT_RECENT_OVER_BUDGET:"context", MEMORY_CONTEXT_FIXED_OVER_BUDGET:"context", MEMORY_CONTEXT_OVER_BUDGET:"context",
 MEMORY_CONTEXT_COUNT_FAILED:"context", MEMORY_CONTEXT_COUNTER_MISMATCH:"context", MEMORY_CONTEXT_COUNTER_UNSUPPORTED:"context",
 MEMORY_SOURCE_STALE:"context",
 MEMORY_ATTACHMENT_NEEDS_WORK_MODE:"context", MEMORY_ATTACHMENT_DENIED:"context", MEMORY_ATTACHMENT_DOCUMENT_UNAVAILABLE:"context",
} as const;

export function isOllamaContextLimitCode(code: unknown): code is "MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE" | "MEMORY_CONTEXT_OLLAMA_WINDOW_UNVERIFIED" {
 return code === "MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE" || code === "MEMORY_CONTEXT_OLLAMA_WINDOW_UNVERIFIED";
}

export type RunFailureSource = "context" | "model" | "tool" | "runtime";
export interface RunFailure { code: keyof typeof sources; source: RunFailureSource }
const fallbackCodes = {context:"E_CONTEXT_FAILURE",model:"E_MODEL_REQUEST_FAILED",tool:"E_TOOL_EXECUTION_FAILED",runtime:"E_HARNESS_FAILURE"} as const;

export function isRunFailureCode(value:unknown):value is RunFailure["code"] {
 return typeof value==="string"&&Object.hasOwn(sources,value);
}
export function publicRunFailure(error: unknown, fallback: RunFailureSource = "runtime"): RunFailure {
 const candidate = typeof error === "object" && error !== null ? error as {code?:unknown;message?:unknown} : {};
 for (const value of [candidate.code, candidate.message]) {
  if (isRunFailureCode(value)) {
   const code=value as keyof typeof sources;
   return {code,source:sources[code]};
  }
 }
 return {code:fallbackCodes[fallback],source:fallback};
}
