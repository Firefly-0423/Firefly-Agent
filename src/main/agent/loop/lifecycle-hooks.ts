import type { FireflyTerminalStatus } from "../../../shared/run-terminal";
import type { ToolObservation } from "./types";

export type BeginBuiltinAction = () => ToolObservation | undefined;

export type ToolHookEvent = Readonly<{ runId: string; toolCallId: string; toolName: string }>;
export type PostToolHookEvent = ToolHookEvent & Readonly<{ outcome: "success" | "failure" | "unknown" }>;
export type StopHookEvent = Readonly<{ runId: string; status: FireflyTerminalStatus }>;

export type PreCompactEvent = Readonly<{
  runId: string; reason: "auto" | "idle" | "manual"; beforeTokens: number;
  softCompactTriggerTokens: number; hardUsableInputTokens: number;
}>;
export type PostCompactEvent = PreCompactEvent & Readonly<{
  afterTokens: number; outcome: "success" | "no-benefit" | "failed" | "cancelled"; misses: number; tripped: boolean;
}>;

/** Main-only, synchronous observer ports. No model arguments, file contents or tool output. */
export interface RunLifecycleHooks {
  preToolUse?(event: ToolHookEvent): void | "deny";
  postToolUse?(event: PostToolHookEvent): void;
  stop?(event: StopHookEvent): void;
  preCompact?(event: PreCompactEvent): void;
  postCompact?(event: PostCompactEvent): void;
}

/** One decision for the logical invocation. Retries still recheck permission and protected targets. */
export function preToolUseGate(hooks: RunLifecycleHooks | undefined, event: ToolHookEvent): (() => boolean) | undefined {
  if (!hooks?.preToolUse) return undefined;
  let allowed: boolean | undefined;
  return () => {
    if (allowed !== undefined) return allowed;
    try {
      const decision: unknown = hooks.preToolUse?.(Object.freeze(event));
      allowed = decision === undefined;
      consumeUnexpectedPromise(decision);
    } catch { allowed = false; }
    return allowed;
  };
}

function consumeUnexpectedPromise(returned: unknown): void {
  // JS callers (and TS void callbacks) can accidentally return a promise.
  // Do not let the hook await or strand the actual operation, or reject globally.
  if (returned && (typeof returned === "object" || typeof returned === "function")
    && typeof Reflect.get(returned, "then") === "function") void Promise.resolve(returned).catch(() => {});
}

export function emitPostToolUse(hooks: RunLifecycleHooks | undefined, event: PostToolHookEvent): void {
  try { consumeUnexpectedPromise(hooks?.postToolUse?.(Object.freeze(event))); }
  catch { /* An observer cannot change a tool result or cause replay. */ }
}

export function emitStop(hooks: RunLifecycleHooks | undefined, event: StopHookEvent): void {
  try { consumeUnexpectedPromise(hooks?.stop?.(Object.freeze(event))); }
  catch { /* Cleanup and the terminal event still complete. */ }
}

export function emitPreCompact(hooks: RunLifecycleHooks | undefined, event: PreCompactEvent): void {
  try { consumeUnexpectedPromise(hooks?.preCompact?.(Object.freeze(event))); }
  catch { /* An observer cannot authorize or interrupt compaction. */ }
}

export function emitPostCompact(hooks: RunLifecycleHooks | undefined, event: PostCompactEvent): void {
  try { consumeUnexpectedPromise(hooks?.postCompact?.(Object.freeze(event))); }
  catch { /* An observer cannot change the result or cause replay. */ }
}
