import type { FireflyTerminalStatus } from "../../../shared/run-terminal";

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
    try { allowed = hooks.preToolUse?.(Object.freeze(event)) === undefined; }
    catch { allowed = false; }
    return allowed;
  };
}

export function emitPostToolUse(hooks: RunLifecycleHooks | undefined, event: PostToolHookEvent): void {
  try { hooks?.postToolUse?.(Object.freeze(event)); }
  catch { /* An observer cannot change a tool result or cause replay. */ }
}

export function emitStop(hooks: RunLifecycleHooks | undefined, event: StopHookEvent): void {
  try { hooks?.stop?.(Object.freeze(event)); }
  catch { /* Cleanup and the terminal event still complete. */ }
}
