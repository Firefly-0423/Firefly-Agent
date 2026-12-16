import type { FireflyTerminalStatus } from "../../../shared/run-terminal";
import type { ToolObservation } from "./types";

export type BeginBuiltinAction = () => ToolObservation | undefined;

export type ToolHookEvent = Readonly<{ runId: string; toolCallId: string; toolName: string }>;
export type PostToolHookEvent = ToolHookEvent & Readonly<{ outcome: "success" | "failure" | "unknown" }>;
export type StopHookEvent = Readonly<{ runId: string; status: FireflyTerminalStatus }>;

/** Main-only, synchronous observer ports. No model arguments, file contents or tool output. */
export interface RunLifecycleHooks {
  preToolUse?(event: ToolHookEvent): void | "deny";
  postToolUse?(event: PostToolHookEvent): void;
  stop?(event: StopHookEvent): void;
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
