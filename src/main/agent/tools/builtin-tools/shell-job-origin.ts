import type { WorkspaceRunAuthority, ToolContext } from "../../../tooling/registry/tool-context";
import type { ExecutionScope } from "../../../tooling/execution/execution-coordinator";
import { captureHostBackgroundJob, sameHostExecutionScope, type HostBackgroundJobControl } from "./shell-job-manager";

export interface DirectBackgroundJobCreation {
  sessionId: string;
  runId: string;
  mode: "work" | "code";
  /** The original captured desktop run authority, never freshly rebound. */
  workspaceAuthority: WorkspaceRunAuthority;
  scope: Readonly<ExecutionScope>;
  control: HostBackgroundJobControl;
}
type NewJob = { jobId: string; completion: Promise<void> };
type CaptureControl = (started: NewJob, scope: Readonly<ExecutionScope>) => HostBackgroundJobControl | null;

const observers = new Set<(origin: DirectBackgroundJobCreation) => void>();

/** Host assembly only, not a tool registration or renderer channel. */
export function subscribeDirectBackgroundJobCreated(listener: (origin: DirectBackgroundJobCreation) => void): () => void {
  observers.add(listener);
  return () => { observers.delete(listener); };
}

/**
 * This is an additional metadata filter, not a new authorization path.
 * The old run_shell assertAllowed and actual job creation already happened.
 * Failing any provenance check hides the new Inspector metadata only.
 */
export function deriveDirectBackgroundJobCreation(
  args: Record<string, unknown>, context: ToolContext | undefined, started: NewJob,
  captureControl: CaptureControl = captureHostBackgroundJob,
): DirectBackgroundJobCreation | null {
  try {
    if (!context || context.caller !== "firefly" || !context.conversationId || !context.runId || !context.toolCallId
      || context.signal?.aborted || (context.mode !== "work" && context.mode !== "code")) return null;
    const auth = context.authorizedToolCall;
    const authority = context.workspaceAuthority;
    const execution = context.execution;
    if (auth?.toolId !== "run_shell" || auth.args !== args || !authority?.binding.bindingId
      || !authority.binding.workspaceRoot || context.resolvedWorkspaceRoot !== authority.binding.workspaceRoot
      || !execution?.permit) return null;

    // The coordinator, not structural fields supplied by a caller, proves the
    // invocation has a live permit for this exact actual main leaf.
    const scope = execution.coordinator.assertPermit(execution.permit);
    if (!sameHostExecutionScope(scope, execution.scope) || scope.workspaceId !== execution.coordinator.workspaceId
      || scope.parentRunId !== context.runId || scope.childRunId !== context.runId || scope.groupId !== context.runId
      || scope.agentId !== "main" || scope.toolCallId !== context.toolCallId
      || !authority.directoryCurrent() || context.signal?.aborted) return null;

    const control = captureControl(started, scope);
    if (!control || !authority.directoryCurrent() || context.signal?.aborted) return null;
    return Object.freeze({
      sessionId: context.conversationId, runId: context.runId, mode: context.mode,
      workspaceAuthority: authority, scope: Object.freeze({ ...scope }), control,
    });
  } catch {
    // A failed metadata observer must not alter the original tool outcome.
    return null;
  }
}

/** Call at the actual background creation site, never from a persisted/textual result. */
export function observeDirectBackgroundJobCreated(args: Record<string, unknown>, context: ToolContext | undefined, started: NewJob): void {
  if (!observers.size) return;
  const origin = deriveDirectBackgroundJobCreation(args, context, started);
  if (!origin) return;
  for (const observer of [...observers]) {
    try { observer(origin); }
    catch { /* Optional Inspector metadata cannot change the existing execution. */ }
  }
}
