import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AtomicJsonStore } from "../../../main/base/storage/atomic-json-store";
import { computeInitialNextFireAt } from "../../../main/features/scheduler/schedule-calculator";
import {
  computeExecutionSpecFingerprint,
  computeReviewedExecutionFingerprint,
  isPluginTaskEffectivelyEnabled,
  taskExecutionSpec,
} from "../../../main/features/scheduler/execution-spec";
import {
  WORKSPACE_AUTO_CONTAINMENT_POLICY_VERSION,
  type NewScheduledTaskInput,
  type ScheduledRunContext,
  type ScheduledRunResult,
  type ScheduledTask,
  type ScheduledTaskPatch,
  type WorkspaceAutoTaskRow,
} from "../../../main/platform/schedule/schedule-types";
import { validateAndConvertSchedule } from "./cron";
import { computeProposalRevision } from "./proposal-revision";
import {
  UNATTENDED_APPROVAL_UNSUPPORTED_SKIP_REASON,
  UnattendedApprovalUnsupportedError,
} from "./unattended-approval-unsupported";
import {
  PluginError,
  UNATTENDED_APPROVAL_RISKS,
  type Disposable,
  type Mode,
  type PluginClientOptions,
  type PluginScheduleServiceOptions,
  type PluginSchedulesClient,
  type Schedule,
  type ScheduleAction,
  type ScheduleProposal,
  type ScheduleProposalSpec,
  type ScheduleProposalStatus,
  type TaskRecord,
  type ToolRisk,
  type TriggerEvent,
  type UnattendedApprovalRecord,
  type WorkspaceAutoCapabilityInput,
} from "./types";

const ALLOWED_MODES: ReadonlySet<Mode> = new Set<Mode>(["chat", "work", "code"]);
/** Stable code for a callback fire that found no active `schedules.onTrigger()` listener. */
export const CALLBACK_LISTENER_UNAVAILABLE_REASON = "ERR_UNAVAILABLE: no active callback listener";
const ONCE_LISTENER_RETRY_DELAY_MS = 60_000;
const ONCE_LISTENER_RETRY_WINDOW_MS = 10 * 60_000;

const ALLOWED_PLUGIN_RISKS: ReadonlySet<ToolRisk> = new Set<ToolRisk>([
  "fs-read",
  "fs-write",
  "shell",
  "network",
  "input-control",
]);

interface PluginTaskMetadata {
  taskId: string;
  storeTaskId: string;
  pluginId: string;
  schedule: Schedule;
  action: ScheduleAction;
  requiredRisks: ToolRisk[];
  executionGeneration?: string;
  transactionId?: string;
}

interface PendingWorkspaceAutoTransaction {
  transactionId: string;
  proposalId: string;
  taskId: string;
  storeTaskId: string;
  executionGeneration: string;
  previousMetadata?: PluginTaskMetadata;
  previousProposalStatus: ScheduleProposalStatus;
}

interface PersistedScheduleState {
  proposals: Record<string, ScheduleProposal>;
  metadata: Record<string, PluginTaskMetadata>;
  approvals: Record<string, UnattendedApprovalRecord>;
  pendingTransactions?: Record<string, PendingWorkspaceAutoTransaction>;
}

function emptyState(): PersistedScheduleState {
  return {
    proposals: {},
    metadata: {},
    approvals: {},
  };
}

function isPersistedState(value: unknown): value is PersistedScheduleState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PersistedScheduleState>;
  return (
    candidate.proposals !== null
    && typeof candidate.proposals === "object"
    && candidate.metadata !== null
    && typeof candidate.metadata === "object"
    && candidate.approvals !== null
    && typeof candidate.approvals === "object"
  );
}

function cloneValue<T>(value: T): T {
  return value === undefined ? undefined as T : structuredClone(value);
}

function normalizeRisks(risks: unknown): ToolRisk[] {
  if (risks === undefined) return [];
  if (!Array.isArray(risks)) {
    throw new PluginError("ERR_INVALID_ARGUMENT", "requiredRisks must be an array");
  }
  const seen = new Set<ToolRisk>();
  for (const risk of risks) {
    if (typeof risk !== "string" || !ALLOWED_PLUGIN_RISKS.has(risk as ToolRisk)) {
      throw new PluginError(
        "ERR_INVALID_ARGUMENT",
        `Invalid plugin schedule tool risk: ${String(risk)}`,
      );
    }
    seen.add(risk as ToolRisk);
  }
  return Array.from(seen);
}

function normalizeToolIds(toolIds: unknown): string[] {
  if (toolIds === undefined) return [];
  if (!Array.isArray(toolIds) || toolIds.some((id) => typeof id !== "string")) {
    throw new PluginError("ERR_INVALID_ARGUMENT", "allowedToolIds must be an array of strings");
  }
  return Array.from(new Set(toolIds.map((id) => id.trim()).filter(Boolean)));
}

function normalizeAction(action: unknown): ScheduleAction {
  if (!action || typeof action !== "object") {
    throw new PluginError("ERR_INVALID_ARGUMENT", "Schedule action must be an object");
  }
  const candidate = action as Partial<ScheduleAction>;
  if (candidate.type === "run") {
    if (typeof candidate.prompt !== "string" || candidate.prompt.trim().length === 0) {
      throw new PluginError("ERR_INVALID_ARGUMENT", "Run action prompt must be non-empty");
    }
    if (typeof candidate.mode !== "string" || !ALLOWED_MODES.has(candidate.mode as Mode)) {
      throw new PluginError("ERR_INVALID_ARGUMENT", `Invalid run mode: ${String(candidate.mode)}`);
    }
    return {
      type: "run",
      prompt: candidate.prompt.trim(),
      mode: candidate.mode as Mode,
    };
  }
  if (candidate.type === "callback") {
    let payload: unknown = undefined;
    if ("payload" in candidate && candidate.payload !== undefined) {
      // The payload is persisted as JSON, so it must survive a JSON round trip (no BigInt, no cycles).
      try {
        payload = JSON.parse(JSON.stringify(candidate.payload));
      } catch (cause) {
        throw new PluginError("ERR_INVALID_ARGUMENT", "Callback payload must be JSON-serializable", { cause });
      }
    }
    return payload === undefined ? { type: "callback" } : { type: "callback", payload };
  }
  throw new PluginError(
    "ERR_INVALID_ARGUMENT",
    `Unsupported schedule action type: ${String((action as { type?: unknown }).type)}`,
  );
}

function normalizeProposalSpec(spec: ScheduleProposalSpec, now: Date): ScheduleProposalSpec {
  if (!spec || typeof spec !== "object") {
    throw new PluginError("ERR_INVALID_ARGUMENT", "Schedule proposal spec must be an object");
  }
  if (typeof spec.title !== "string" || spec.title.trim().length === 0) {
    throw new PluginError("ERR_INVALID_ARGUMENT", "Schedule title must be a non-empty string");
  }
  validateAndConvertSchedule(spec.schedule, now, { checkOnceInFuture: true });
  const action = normalizeAction(spec.action);
  const requiredRisks = normalizeRisks(spec.requiredRisks);
  const allowedToolIds = normalizeToolIds(spec.allowedToolIds);

  return {
    title: spec.title.trim(),
    schedule: cloneValue(spec.schedule),
    action,
    ...(requiredRisks.length > 0 ? { requiredRisks } : {}),
    ...(allowedToolIds.length > 0 ? { allowedToolIds } : {}),
  };
}

function ensureNonEmptyId(id: unknown, label: string): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new PluginError("ERR_INVALID_ARGUMENT", `${label} must be a non-empty string`);
  }
  return id;
}

function buildStorePromptAndMode(
  pluginId: string,
  title: string,
  action: ScheduleAction,
): { prompt: string; mode: Mode } {
  if (action.type === "run") {
    return { prompt: action.prompt.trim(), mode: action.mode };
  }
  return {
    prompt: `[plugin-callback:${pluginId}] ${title}`,
    mode: "work",
  };
}

export function createPluginScheduleService(options: PluginScheduleServiceOptions) {
  const { store } = options;
  const clock = options.now ?? (() => new Date());
  const nextId = options.id ?? (() => randomUUID());

  const backingFile = options.stateFile
    ? new AtomicJsonStore<PersistedScheduleState>(options.stateFile, isPersistedState)
    : undefined;

  let state: PersistedScheduleState = backingFile ? backingFile.read(emptyState()) : emptyState();

  const triggerListeners = new Map<string, Set<(event: TriggerEvent) => Promise<void> | void>>();
  const activeTriggerControllers = new Map<string, Set<AbortController>>();
  /** The stop signal of the plugin client that registered each listener. */
  const listenerSignals = new WeakMap<(event: TriggerEvent) => Promise<void> | void, AbortSignal>();

  function persistState(): void {
    if (!backingFile) return;
    try {
      backingFile.write(state);
    } catch (cause) {
      // Never keep an unsaved change in memory: go back to the last state on disk.
      state = backingFile.read(emptyState());
      throw new PluginError("ERR_INTERNAL", "Failed to persist plugin schedule state", { cause });
    }
    notifyStateChanged();
  }

  function notifyStateChanged(): void {
    try {
      options.onStateChanged?.();
    } catch {
      // A failing UI refresh must never turn a saved change into a failed operation.
    }
  }

  function findMetadataByAnyId(id: string): PluginTaskMetadata | undefined {
    if (state.metadata[id]) return state.metadata[id];
    return Object.values(state.metadata).find((entry) => entry.storeTaskId === id);
  }

  function findStoreTaskByAnyId(id: string): ScheduledTask | undefined {
    const meta = findMetadataByAnyId(id);
    const targetStoreId = meta?.storeTaskId ?? id;
    return store.getTasks().find((task) => task.id === targetStoreId || task.id === id);
  }

  function findPendingProposalForTask(taskId: string): ScheduleProposal | undefined {
    const matches = Object.values(state.proposals).filter(
      (proposal) => proposal.taskId === taskId && proposal.status === "pending_approval",
    );
    return matches[matches.length - 1];
  }

  function findLatestProposalForTask(taskId: string): ScheduleProposal | undefined {
    const matches = Object.values(state.proposals).filter((proposal) => proposal.taskId === taskId);
    return matches[matches.length - 1];
  }

  function resolveOwnership(
    taskId: string,
  ): { ownerPluginId: string | undefined; hasStoreTask: boolean; hasProposal: boolean } {
    const storeTask = findStoreTaskByAnyId(taskId);
    const meta = findMetadataByAnyId(taskId);
    const proposal = findLatestProposalForTask(taskId);
    if (storeTask) {
      return { ownerPluginId: storeTask.ownerPluginId, hasStoreTask: true, hasProposal: Boolean(proposal) };
    }
    if (meta) {
      return { ownerPluginId: meta.pluginId, hasStoreTask: false, hasProposal: Boolean(proposal) };
    }
    if (proposal) {
      return { ownerPluginId: proposal.pluginId, hasStoreTask: false, hasProposal: true };
    }
    return { ownerPluginId: undefined, hasStoreTask: false, hasProposal: false };
  }

  function assertPluginOwnsTarget(pluginId: string, taskId: string, missingIsError: boolean): boolean {
    const { ownerPluginId, hasStoreTask, hasProposal } = resolveOwnership(taskId);
    if (!hasStoreTask && !hasProposal) {
      if (missingIsError) {
        throw new PluginError("ERR_INVALID_ARGUMENT", `Schedule task not found: ${taskId}`);
      }
      return false;
    }
    if (ownerPluginId !== pluginId) {
      throw new PluginError(
        "ERR_PERMISSION",
        `Plugin "${pluginId}" does not own schedule task "${taskId}"`,
      );
    }
    return true;
  }

  /** The schedule a store task actually runs on, expressed as a plugin Schedule. */
  function scheduleFromStore(task: ScheduledTask): Schedule {
    return task.schedule.kind === "cron"
      ? task.schedule
      : task.schedule.kind === "once"
      ? { kind: "once", at: Date.parse(task.schedule.runAt) }
      : task.schedule.kind === "interval"
        ? {
            kind: "interval",
            minutes: task.schedule.unit === "hours" ? task.schedule.every * 60 : task.schedule.every,
          }
        : task.schedule.kind === "daily"
          ? { kind: "cron", expression: `${Number(task.schedule.timeOfDay.slice(3, 5))} ${Number(task.schedule.timeOfDay.slice(0, 2))} * * *` }
          : {
              kind: "cron",
              expression: `${Number(task.schedule.timeOfDay.slice(3, 5))} ${Number(task.schedule.timeOfDay.slice(0, 2))} * * ${task.schedule.dayOfWeek}`,
            };
  }

  /**
   * What the task effectively does now. The SchedulerStore is authoritative because the user can edit
   * a plugin task there; the plugin metadata only supplies the original representation while it still
   * matches the store (exact cron timezone etc.) and the callback action, which the store cannot express.
   */
  function effectiveScheduleAndAction(task: ScheduledTask, meta?: PluginTaskMetadata): { schedule: Schedule; action: ScheduleAction } {
    let schedule: Schedule | undefined;
    if (meta) {
      try {
        const { storeSchedule } = validateAndConvertSchedule(meta.schedule, clock(), { checkOnceInFuture: false });
        if (isDeepStrictEqual(storeSchedule, task.schedule)) schedule = meta.schedule;
      } catch {
        // Metadata that no longer converts cannot describe the stored task.
      }
    }
    const storeAction: ScheduleAction = { type: "run", prompt: task.prompt, mode: task.mode ?? "work" };
    const action = meta?.action.type === "callback"
      ? meta.action
      : meta?.action.type === "run"
        && meta.action.prompt.trim() === task.prompt
        && meta.action.mode === (task.mode ?? "work")
        ? meta.action
        : storeAction;
    return { schedule: cloneValue(schedule ?? scheduleFromStore(task)), action: cloneValue(action) };
  }

  function toTaskRecordFromStore(task: ScheduledTask, meta?: PluginTaskMetadata): TaskRecord {
    const v2TaskId = meta?.taskId ?? task.id;
    const pendingProposal = findPendingProposalForTask(v2TaskId);
    const pendingApproval = Object.values(state.approvals).find(
      (record) => record.taskId === v2TaskId && record.status === "pending_approval",
    );
    const enabled = isPluginTaskEffectivelyEnabled(task);
    const { schedule, action } = effectiveScheduleAndAction(task, meta);

    return {
      taskId: v2TaskId,
      pluginId: task.ownerPluginId ?? meta?.pluginId ?? "",
      title: task.title,
      schedule,
      action,
      status: pendingProposal || pendingApproval ? "pending_approval" : enabled ? "active" : "paused",
      requiredRisks: [...(meta?.requiredRisks ?? [])],
      allowedToolIds: [...task.allowedToolIds],
      nextFireAt: task.nextFireAt,
      ...(task.lastFiredAt ? { lastFiredAt: task.lastFiredAt } : {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(pendingProposal ? { pendingProposalId: pendingProposal.proposalId } : {}),
      ...(pendingApproval ? { pendingApprovalRunId: pendingApproval.runId } : {}),
    };
  }

  function toTaskRecordFromProposal(proposal: ScheduleProposal): TaskRecord {
    return {
      taskId: proposal.taskId,
      pluginId: proposal.pluginId,
      title: proposal.spec.title,
      schedule: cloneValue(proposal.spec.schedule),
      action: cloneValue(proposal.spec.action),
      status: "pending_approval",
      requiredRisks: [...(proposal.spec.requiredRisks ?? [])],
      allowedToolIds: [...(proposal.spec.allowedToolIds ?? [])],
      nextFireAt: null,
      createdAt: proposal.createdAt,
      updatedAt: proposal.updatedAt,
      pendingProposalId: proposal.proposalId,
    };
  }

  function collectTaskRisks(task: ScheduledTask, meta?: PluginTaskMetadata): ToolRisk[] {
    const merged = new Set<ToolRisk>(meta?.requiredRisks ?? []);
    if (options.resolveTaskRisks) {
      let resolved: ToolRisk[];
      try {
        resolved = options.resolveTaskRisks(task);
      } catch {
        // Fail closed: if the effective risks cannot be determined, treat the run as privileged.
        resolved = ["shell"];
      }
      for (const risk of resolved) {
        merged.add(risk);
      }
    }
    return Array.from(merged);
  }

  function blockingRisksOf(task: ScheduledTask, meta?: PluginTaskMetadata): ToolRisk[] {
    return collectTaskRisks(task, meta).filter((risk) => UNATTENDED_APPROVAL_RISKS.has(risk));
  }

  /**
   * Firefly 1.2.0 cannot approve an unattended run, so a plugin task that would need approval
   * (declared, registry-derived or unresolved tool risks) must not be confirmed or enabled.
   * Uses the same resolution as dispatch so what is accepted here is what would run there.
   */
  function assertCandidateCanRunUnattended(task: ScheduledTask, meta: PluginTaskMetadata): void {
    const blocking = blockingRisksOf(task, meta);
    if (blocking.length > 0) throw new UnattendedApprovalUnsupportedError(blocking);
  }

  /** For the scheduler IPC: refuse to enable a v2 plugin task (as it would be saved) that would need approval. Other tasks pass. */
  function assertTaskCanRunUnattended(task: ScheduledTask): void {
    const meta = findMetadataByAnyId(task.id);
    if (meta) assertCandidateCanRunUnattended(task, meta);
  }

  /** A scheduled fire that would need approval: execute nothing, record why, and stop a recurring task. */
  function refuseUnattendedRun(
    task: ScheduledTask,
    v2TaskId: string,
    appointment: Date,
  ): ScheduledRunResult {
    const settledAt = clock().toISOString();
    let settledApprovals = false;
    for (const approval of Object.values(state.approvals)) {
      if (approval.taskId === v2TaskId && approval.status === "pending_approval") {
        approval.status = "cancelled";
        approval.reason = UNATTENDED_APPROVAL_UNSUPPORTED_SKIP_REASON;
        approval.settledAt = settledAt;
        settledApprovals = true;
      }
    }
    if (settledApprovals) persistState();

    const historyId = `skip-${nextId()}`;
    store.recordHistory({
      id: historyId,
      taskId: task.id,
      taskTitle: task.title,
      firedAt: appointment.toISOString(),
      status: "skipped",
      reason: UNATTENDED_APPROVAL_UNSUPPORTED_SKIP_REASON,
      effectiveToolIds: [...task.allowedToolIds],
    });
    // A one-shot task was already stopped by the engine; a recurring one would skip the same way every time.
    if (task.schedule.kind !== "once") {
      store.updateTask(task.id, { pluginUserEnabled: false, nextFireAt: null });
    }
    return {
      ok: false,
      error: UNATTENDED_APPROVAL_UNSUPPORTED_SKIP_REASON,
      historyId,
      effectiveToolIds: [...task.allowedToolIds],
    };
  }

  /**
   * A callback fire with no live `onTrigger` listener never reached the plugin: record it as skipped (not success)
   * and report the stable unavailable code. The engine has already stopped a one-shot task before dispatching, so
   * for a scheduled fire it is re-armed for a short retry while the plugin may still be registering its listener.
   */
  function settleCallbackWithoutListener(
    task: ScheduledTask,
    appointment: Date,
    requestedByUser: boolean,
    runId: string,
  ): ScheduledRunResult {
    store.recordHistory({
      id: runId,
      taskId: task.id,
      taskTitle: task.title,
      firedAt: appointment.toISOString(),
      status: "skipped",
      reason: CALLBACK_LISTENER_UNAVAILABLE_REASON,
      effectiveToolIds: [...task.allowedToolIds],
    });
    if (!requestedByUser && task.schedule.kind === "once") {
      // The deadline hangs off the task's fixed original time: `appointment` follows nextFireAt, which each retry moves.
      const originalAt = Date.parse(task.schedule.runAt);
      const deadline = (Number.isFinite(originalAt) ? originalAt : appointment.getTime()) + ONCE_LISTENER_RETRY_WINDOW_MS;
      const retryAt = clock().getTime() + ONCE_LISTENER_RETRY_DELAY_MS;
      if (retryAt < deadline) {
        store.updateTask(task.id, { pluginUserEnabled: true, nextFireAt: new Date(retryAt).toISOString() });
        refreshEngine();
      }
    }
    return {
      ok: false,
      error: CALLBACK_LISTENER_UNAVAILABLE_REASON,
      historyId: runId,
      effectiveToolIds: [...task.allowedToolIds],
    };
  }

  async function executeConfirmedAction(
    v2TaskId: string,
    task: ScheduledTask,
    meta: PluginTaskMetadata | undefined,
    appointment: Date,
    requestedByUser: boolean,
    runId: string,
  ): Promise<ScheduledRunResult> {
    const action: ScheduleAction = meta?.action ?? {
      type: "run",
      prompt: task.prompt,
      mode: task.mode ?? "work",
    };

    const workspaceAutoRow = store.findWorkspaceAutoByTaskId?.(task.id);
    const shouldReserveRun = (action.type === "run" || Boolean(workspaceAutoRow)) && typeof store.reserveRun === "function";
    let effectiveRunId = runId;
    if (shouldReserveRun && store.reserveRun) {
      const executionGeneration = task.executionGeneration ?? task.approvalFingerprint ?? "legacy";
      const reservation = store.reserveRun({
        taskId: task.id,
        taskTitle: task.title,
        executionGeneration,
        appointmentAt: appointment.toISOString(),
        kind: requestedByUser ? "manual" : "scheduled",
        ...(requestedByUser ? { manualInvocationId: runId } : {}),
        runId,
        effectiveToolIds: [...task.allowedToolIds],
        ...(workspaceAutoRow ? { grantId: workspaceAutoRow.grant.grantId, grantGeneration: workspaceAutoRow.grant.generation } : {}),
        ...(requestedByUser ? { reason: "manual fireNow" } : {}),
      });
      if (!reservation.reserved) {
        return {
          ok: false,
          error: "run already reserved",
          historyId: reservation.existingRunId,
          effectiveToolIds: [],
        };
      }
      effectiveRunId = reservation.runId;
    }

    if (action.type === "callback") {
      const listeners = Array.from(triggerListeners.get(task.ownerPluginId ?? "") ?? [])
        .filter(listener => !listenerSignals.get(listener)?.aborted);
      if (listeners.length === 0) {
        return settleCallbackWithoutListener(task, appointment, requestedByUser, effectiveRunId);
      }
      const controller = new AbortController();
      const pluginControllers = activeTriggerControllers.get(task.ownerPluginId ?? "") ?? new Set();
      pluginControllers.add(controller);
      activeTriggerControllers.set(task.ownerPluginId ?? "", pluginControllers);

      const startedAt = clock();
      try {
        for (const listener of listeners) {
          const stopped = listenerSignals.get(listener);
          // A stopped plugin instance never receives triggers, and stopping it aborts the one it is handling.
          if (stopped?.aborted) continue;
          await listener({
            taskId: v2TaskId,
            ...(action.payload !== undefined ? { payload: cloneValue(action.payload) } : {}),
            signal: stopped ? AbortSignal.any([controller.signal, stopped]) : controller.signal,
          });
        }
        const finishedAt = clock();
        store.recordHistory({
          id: effectiveRunId,
          taskId: task.id,
          taskTitle: task.title,
          firedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
          status: "success",
          effectiveToolIds: [...task.allowedToolIds],
        });
        return {
          ok: true,
          historyId: effectiveRunId,
          effectiveToolIds: [...task.allowedToolIds],
        };
      } catch (failure) {
        const finishedAt = clock();
        const message = failure instanceof Error ? failure.message : String(failure);
        store.recordHistory({
          id: effectiveRunId,
          taskId: task.id,
          taskTitle: task.title,
          firedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
          status: "failed",
          errorMessage: message,
          effectiveToolIds: [...task.allowedToolIds],
        });
        return {
          ok: false,
          error: message,
          historyId: effectiveRunId,
          effectiveToolIds: [...task.allowedToolIds],
        };
      } finally {
        pluginControllers.delete(controller);
        if (pluginControllers.size === 0 && task.ownerPluginId) {
          activeTriggerControllers.delete(task.ownerPluginId);
        }
      }
    }

    if (!options.runAgentTask) {
      throw new PluginError("ERR_UNAVAILABLE", "No agent run delegate configured for schedule execution");
    }
    return options.runAgentTask(
      task,
      appointment,
      requestedByUser,
      shouldReserveRun ? { reservedRunId: effectiveRunId } : undefined,
    );
  }

  function refreshEngine(): void {
    options.refreshEngine?.();
  }

  function createApprovalSuspension(
    task: ScheduledTask,
    v2TaskId: string,
    appointment: Date,
    blockingRisks: ToolRisk[],
    reason?: string,
  ): UnattendedApprovalRecord {
    const runId = `run-approval-${nextId()}`;
    const record: UnattendedApprovalRecord = {
      runId,
      taskId: v2TaskId,
      pluginId: task.ownerPluginId ?? "",
      title: task.title,
      appointmentAt: appointment.toISOString(),
      status: "pending_approval",
      requiredRisks: [...blockingRisks],
      ...(reason ? { reason } : {}),
      createdAt: clock().toISOString(),
    };
    state.approvals[runId] = record;
    persistState();

    store.recordHistory({
      id: runId,
      taskId: task.id,
      taskTitle: task.title,
      firedAt: appointment.toISOString(),
      status: "skipped",
      reason: "pending_approval",
      effectiveToolIds: [...task.allowedToolIds],
    });

    options.notifyApprovalRequired?.({
      runId,
      taskId: v2TaskId,
      pluginId: record.pluginId,
      title: record.title,
      requiredRisks: [...blockingRisks],
      ...(reason ? { reason } : {}),
    });

    return cloneValue(record);
  }

  function forPlugin(pluginId: string, clientOptions?: PluginClientOptions): PluginSchedulesClient {
    const ownerPluginId = ensureNonEmptyId(pluginId, "pluginId");

    function assertActiveAndPermitted(): void {
      if (clientOptions?.signal?.aborted) {
        throw new PluginError("ERR_CANCELLED", `Plugin "${ownerPluginId}" is stopped`);
      }
      if (clientOptions?.hasPermission && !clientOptions.hasPermission()) {
        throw new PluginError(
          "ERR_PERMISSION",
          `Plugin "${ownerPluginId}" does not hold "schedules" permission`,
        );
      }
    }

    return {
      async propose(spec) {
        assertActiveAndPermitted();
        const now = clock();
        const normalizedSpec = normalizeProposalSpec(spec, now);

        let taskId = `psched-${nextId()}`;
        while (state.metadata[taskId] || findLatestProposalForTask(taskId)) {
          taskId = `psched-${nextId()}`;
        }
        const proposalId = `prop-${nextId()}`;
        const timestamp = now.toISOString();

        // Proposals never write to SchedulerStore until explicit user confirmation.
        state.proposals[proposalId] = {
          proposalId,
          taskId,
          pluginId: ownerPluginId,
          kind: "create",
          status: "pending_approval",
          spec: normalizedSpec,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        persistState();

        return { taskId, status: "pending_approval" };
      },

      async update(taskId, patch) {
        assertActiveAndPermitted();
        ensureNonEmptyId(taskId, "taskId");
        if (!patch || typeof patch !== "object") {
          throw new PluginError("ERR_INVALID_ARGUMENT", "Update patch must be an object");
        }
        assertPluginOwnsTarget(ownerPluginId, taskId, true);

        const now = clock();
        const pending = findPendingProposalForTask(taskId);
        const liveTask = findStoreTaskByAnyId(taskId);
        const meta = findMetadataByAnyId(taskId);

        const baseSpec: ScheduleProposalSpec = pending
          ? pending.spec
          : meta
            ? {
                title: liveTask?.title ?? "",
                ...(liveTask ? effectiveScheduleAndAction(liveTask, meta) : { schedule: meta.schedule, action: meta.action }),
                requiredRisks: meta.requiredRisks,
                allowedToolIds: liveTask?.allowedToolIds ?? [],
              }
            : {
                title: liveTask!.title,
                schedule: toTaskRecordFromStore(liveTask!).schedule,
                action: {
                  type: "run",
                  prompt: liveTask!.prompt,
                  mode: liveTask!.mode ?? "work",
                },
                allowedToolIds: liveTask!.allowedToolIds,
              };

        const mergedRaw: ScheduleProposalSpec = {
          title: patch.title !== undefined ? patch.title : baseSpec.title,
          schedule: patch.schedule !== undefined ? patch.schedule : baseSpec.schedule,
          action: patch.action !== undefined ? patch.action : baseSpec.action,
          requiredRisks: patch.requiredRisks !== undefined ? patch.requiredRisks : baseSpec.requiredRisks,
          allowedToolIds: patch.allowedToolIds !== undefined ? patch.allowedToolIds : baseSpec.allowedToolIds,
        };
        const normalizedSpec = normalizeProposalSpec(mergedRaw, now);
        const timestamp = now.toISOString();

        if (pending) {
          state.proposals[pending.proposalId] = {
            ...pending,
            spec: normalizedSpec,
            updatedAt: timestamp,
          };
          persistState();
          return { status: "pending_approval" };
        }

        const proposalId = `prop-${nextId()}`;
        state.proposals[proposalId] = {
          proposalId,
          taskId,
          pluginId: ownerPluginId,
          kind: "update",
          status: "pending_approval",
          spec: normalizedSpec,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        persistState();

        return { status: "pending_approval" };
      },

      async remove(taskId) {
        assertActiveAndPermitted();
        ensureNonEmptyId(taskId, "taskId");

        const owned = assertPluginOwnsTarget(ownerPluginId, taskId, false);
        if (!owned) return false;

        let removed = false;
        const meta = state.metadata[taskId];
        const storeTaskId = meta?.storeTaskId ?? taskId;
        // Delete the scheduled task first: if that fails, the plugin state (action metadata, approvals) must stay,
        // or a surviving callback task would later run as a plain agent prompt.
        try {
          if (store.deleteTask(storeTaskId)) {
            removed = true;
          }
        } catch (cause) {
          throw new PluginError("ERR_INTERNAL", "Failed to delete scheduled task", { cause });
        }
        for (const [proposalId, proposal] of Object.entries(state.proposals)) {
          if (proposal.taskId === taskId && proposal.pluginId === ownerPluginId) {
            delete state.proposals[proposalId];
            removed = true;
          }
        }
        if (meta) {
          delete state.metadata[taskId];
          removed = true;
        }
        for (const [runId, approval] of Object.entries(state.approvals)) {
          if (approval.taskId === taskId && approval.pluginId === ownerPluginId) {
            delete state.approvals[runId];
          }
        }
        persistState();
        return removed;
      },

      async list() {
        assertActiveAndPermitted();
        const records: TaskRecord[] = [];
        const seenTaskIds = new Set<string>();

        for (const task of store.getTasks()) {
          if (task.ownerPluginId !== ownerPluginId) continue;
          const meta = findMetadataByAnyId(task.id);
          const record = toTaskRecordFromStore(task, meta);
          seenTaskIds.add(record.taskId);
          records.push(record);
        }

        for (const proposal of Object.values(state.proposals)) {
          if (
            proposal.pluginId === ownerPluginId
            && proposal.kind === "create"
            && proposal.status === "pending_approval"
            && !seenTaskIds.has(proposal.taskId)
          ) {
            records.push(toTaskRecordFromProposal(proposal));
          }
        }

        return records;
      },

      onTrigger(fn) {
        assertActiveAndPermitted();
        if (typeof fn !== "function") {
          throw new PluginError("ERR_INVALID_ARGUMENT", "onTrigger listener must be a function");
        }
        let listeners = triggerListeners.get(ownerPluginId);
        if (!listeners) {
          listeners = new Set();
          triggerListeners.set(ownerPluginId, listeners);
        }
        listeners.add(fn);
        const dispose = (): void => {
          listeners?.delete(fn);
          if (listeners && listeners.size === 0 && triggerListeners.get(ownerPluginId) === listeners) {
            triggerListeners.delete(ownerPluginId);
          }
        };
        const stop = clientOptions?.signal;
        if (stop) {
          listenerSignals.set(fn, stop);
          stop.addEventListener("abort", dispose, { once: true });
        }

        return { dispose };
      },
    };
  }

  function listPendingProposals(pluginId?: string): ScheduleProposal[] {
    return Object.values(state.proposals)
      .filter(
        (proposal) =>
          proposal.status === "pending_approval"
          && (pluginId === undefined || proposal.pluginId === pluginId),
      )
      .map((proposal) => cloneValue(proposal));
  }

  /** The current record of a task that already exists in the scheduler store, or undefined (e.g. a still-unconfirmed create). */
  function getTaskRecord(taskId: string): TaskRecord | undefined {
    const task = findStoreTaskByAnyId(taskId);
    if (!task) return undefined;
    return toTaskRecordFromStore(task, findMetadataByAnyId(taskId));
  }

  function confirmProposal(taskId: string, expectedRevision?: string): TaskRecord {
    ensureNonEmptyId(taskId, "taskId");
    const proposal = findPendingProposalForTask(taskId);
    if (!proposal) {
      const latest = findLatestProposalForTask(taskId);
      if (latest?.status === "rejected") {
        throw new PluginError("ERR_REJECTED", `Proposal for task "${taskId}" was already rejected`);
      }
      throw new PluginError("ERR_INVALID_ARGUMENT", `No pending proposal found for task "${taskId}"`);
    }
    // The user approved the spec they were shown; a plugin edit since then must be reviewed again.
    if (expectedRevision !== undefined && expectedRevision !== computeProposalRevision(proposal)) {
      throw new PluginError("ERR_UNAVAILABLE", `Proposal for task "${taskId}" changed since it was reviewed`, true);
    }

    const now = clock();
    const { storeSchedule } = validateAndConvertSchedule(
      proposal.spec.schedule,
      now,
      { checkOnceInFuture: true },
    );
    const { prompt, mode } = buildStorePromptAndMode(
      proposal.pluginId,
      proposal.spec.title,
      proposal.spec.action,
    );
    const allowedToolIds = normalizeToolIds(proposal.spec.allowedToolIds);
    const requiredRisks = normalizeRisks(proposal.spec.requiredRisks);
    const fingerprint = computeExecutionSpecFingerprint({
      schedule: storeSchedule,
      prompt,
      mode,
      allowedToolIds,
    });

    // Refuse before any write; the proposal stays pending so it can still be rejected or revised.
    const existing = proposal.kind === "update" ? findStoreTaskByAnyId(proposal.taskId) : undefined;
    const timestamp = now.toISOString();
    assertCandidateCanRunUnattended(
      {
        id: existing?.id ?? proposal.taskId,
        enabled: false,
        toolMode: "allow-list",
        nextFireAt: null,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
        ...existing,
        ownerPluginId: proposal.pluginId,
        title: proposal.spec.title,
        schedule: storeSchedule,
        prompt,
        mode,
        allowedToolIds,
      },
      {
        taskId: proposal.taskId,
        storeTaskId: existing?.id ?? "",
        pluginId: proposal.pluginId,
        schedule: proposal.spec.schedule,
        action: proposal.spec.action,
        requiredRisks,
      },
    );

    const executionGeneration = nextId();

    if (proposal.kind === "create") {
      const input: NewScheduledTaskInput = {
        title: proposal.spec.title,
        prompt,
        enabled: false,
        schedule: storeSchedule,
        toolMode: "allow-list",
        allowedToolIds,
        ownerPluginId: proposal.pluginId,
        pluginUserEnabled: true,
        approvalFingerprint: fingerprint,
        executionGeneration,
        mode,
      };
      const created = store.addTask(input);
      // The task store and the plugin state are two files: if the second write fails, remove the task again so a
      // retry cannot create a duplicate and no task without its action metadata is left to run.
      const undoCreate = () => { try { store.deleteTask(created.id); } catch { /* Best effort; surfaced below. */ } };
      const meta: PluginTaskMetadata = {
        taskId: proposal.taskId,
        storeTaskId: created.id,
        pluginId: proposal.pluginId,
        schedule: cloneValue(proposal.spec.schedule),
        action: cloneValue(proposal.spec.action),
        requiredRisks,
        executionGeneration,
      };
      state.metadata[proposal.taskId] = meta;
      state.proposals[proposal.proposalId] = {
        ...proposal,
        status: "confirmed",
        updatedAt: now.toISOString(),
      };
      try {
        persistState();
      } catch (failure) {
        undoCreate();
        throw failure;
      }
      return toTaskRecordFromStore(created, meta);
    }

    const existingTask = findStoreTaskByAnyId(proposal.taskId);
    if (!existingTask || existingTask.ownerPluginId !== proposal.pluginId) {
      throw new PluginError(
        "ERR_INVALID_ARGUMENT",
        `Target task "${proposal.taskId}" no longer exists for update confirmation`,
      );
    }

    const patch: ScheduledTaskPatch = {
      title: proposal.spec.title,
      schedule: storeSchedule,
      prompt,
      mode,
      allowedToolIds,
      pluginUserEnabled: true,
      approvalFingerprint: fingerprint,
      executionGeneration,
    };
    const previous: ScheduledTaskPatch = {
      title: existingTask.title,
      schedule: existingTask.schedule,
      prompt: existingTask.prompt,
      mode: existingTask.mode,
      allowedToolIds: existingTask.allowedToolIds,
      pluginUserEnabled: existingTask.pluginUserEnabled,
      approvalFingerprint: existingTask.approvalFingerprint,
      executionGeneration: existingTask.executionGeneration,
      nextFireAt: existingTask.nextFireAt,
    };
    const updated = store.updateTask(existingTask.id, patch);
    // A run waiting for approval was requested for the old specification; it must not run the new one.
    for (const approval of Object.values(state.approvals)) {
      if (approval.taskId === proposal.taskId && approval.status === "pending_approval") {
        approval.status = "cancelled";
        approval.reason = "task updated";
        approval.settledAt = now.toISOString();
      }
    }
    const meta: PluginTaskMetadata = {
      taskId: proposal.taskId,
      storeTaskId: updated.id,
      pluginId: proposal.pluginId,
      schedule: cloneValue(proposal.spec.schedule),
      action: cloneValue(proposal.spec.action),
      requiredRisks,
      executionGeneration,
    };
    state.metadata[proposal.taskId] = meta;
    state.proposals[proposal.proposalId] = {
      ...proposal,
      status: "confirmed",
      updatedAt: now.toISOString(),
    };
    try {
      persistState();
    } catch (failure) {
      try { store.updateTask(existingTask.id, previous); } catch { /* Best effort; surfaced below. */ }
      throw failure;
    }
    return toTaskRecordFromStore(updated, meta);
  }

  /**
   * 4-step crash-recoverable confirmation for workspace-auto grants:
   * (1) disable legacy row -> (2) stage new row disabled -> (3) persist metadata & generation ->
   * (4) atomically enable both row and grant. Not exposed to production confirmProposal in 1.2.x G58.
   */
  function confirmWorkspaceAutoProposal(
    taskId: string,
    expectedRevision: string | undefined,
    capability: WorkspaceAutoCapabilityInput,
  ): TaskRecord {
    ensureNonEmptyId(taskId, "taskId");
    ensureNonEmptyId(capability?.workspaceCanonicalPath ?? "", "workspaceCanonicalPath");
    const rootIdentity = capability?.workspaceRootIdentity;
    if (
      !rootIdentity
      || typeof rootIdentity.deviceId !== "string"
      || !/^[0-9a-f]{32}$/.test(rootIdentity.deviceId)
      || typeof rootIdentity.fileId !== "string"
      || !/^[0-9a-f]{32}$/.test(rootIdentity.fileId)
    ) {
      throw new PluginError("ERR_INVALID_ARGUMENT", "workspaceRootIdentity must contain 32-char lowercase hex deviceId and fileId");
    }
    const policyVersion = capability?.policyVersion ?? WORKSPACE_AUTO_CONTAINMENT_POLICY_VERSION;
    if (policyVersion !== WORKSPACE_AUTO_CONTAINMENT_POLICY_VERSION) {
      throw new PluginError("ERR_INVALID_ARGUMENT", `Unsupported workspace containment policyVersion "${policyVersion}"`);
    }
    if (
      typeof store.stageWorkspaceAutoTask !== "function"
      || typeof store.activateWorkspaceAutoTask !== "function"
    ) {
      throw new PluginError("ERR_UNAVAILABLE", "Workspace-auto store port is not configured");
    }

    const proposal = findPendingProposalForTask(taskId);
    if (!proposal) {
      const latest = findLatestProposalForTask(taskId);
      if (latest?.status === "rejected") {
        throw new PluginError("ERR_REJECTED", `Proposal for task "${taskId}" was already rejected`);
      }
      throw new PluginError("ERR_INVALID_ARGUMENT", `No pending proposal found for task "${taskId}"`);
    }
    const proposalRevision = computeProposalRevision(proposal);
    if (expectedRevision !== undefined && expectedRevision !== proposalRevision) {
      throw new PluginError("ERR_UNAVAILABLE", `Proposal for task "${taskId}" changed since it was reviewed`, true);
    }

    const now = clock();
    const timestamp = now.toISOString();
    const { storeSchedule } = validateAndConvertSchedule(proposal.spec.schedule, now, { checkOnceInFuture: true });
    const { prompt, mode } = buildStorePromptAndMode(proposal.pluginId, proposal.spec.title, proposal.spec.action);
    const allowedToolIds = normalizeToolIds(proposal.spec.allowedToolIds);
    const requiredRisks = normalizeRisks(proposal.spec.requiredRisks);
    const execution = { schedule: storeSchedule, prompt, mode, allowedToolIds };
    const approvalFingerprint = computeExecutionSpecFingerprint(execution);
    const reviewedExecutionFingerprint = computeReviewedExecutionFingerprint({
      ownerPluginId: proposal.pluginId,
      actionType: proposal.spec.action.type,
      execution,
      requiredRisks,
    });
    const transactionId = `tx-${createHash("sha256").update(`${proposal.proposalId}:${proposalRevision}`).digest("hex").slice(0, 24)}`;
    const existingStaged = store.findWorkspaceAutoByTransaction?.(transactionId);
    const existingTask = proposal.kind === "update" ? findStoreTaskByAnyId(proposal.taskId) : undefined;
    if (proposal.kind === "update" && (!existingTask || existingTask.ownerPluginId !== proposal.pluginId)) {
      throw new PluginError("ERR_INVALID_ARGUMENT", `Target task "${proposal.taskId}" no longer exists for update confirmation`);
    }

    const priorPendingTx = state.pendingTransactions?.[transactionId];
    const executionGeneration = existingStaged?.task.executionGeneration ?? priorPendingTx?.executionGeneration ?? nextId();
    const storeTaskId = existingStaged?.task.id ?? existingTask?.id ?? `wa-${proposal.taskId}-${executionGeneration}`;

    const pluginIdentity = options.resolvePluginGrantIdentity
      ? options.resolvePluginGrantIdentity(proposal.pluginId)
      : capability.pluginIdentity;
    if (
      !pluginIdentity
      || pluginIdentity.pluginId !== proposal.pluginId
      || typeof pluginIdentity.installationId !== "string"
      || pluginIdentity.installationId.trim().length === 0
      || typeof pluginIdentity.grantedPermissionsDigest !== "string"
      || !/^[0-9a-f]{64}$/.test(pluginIdentity.grantedPermissionsDigest)
    ) {
      throw new PluginError(
        "ERR_UNAVAILABLE",
        `Plugin "${proposal.pluginId}" is not installed, enabled, or granted schedules permission`,
      );
    }

    const existingWaRow = store.findWorkspaceAutoByTaskId?.(storeTaskId);
    const baselineRow = existingWaRow?.staged ? existingWaRow.previousRow : existingWaRow;
    const previousGeneration = baselineRow?.grant.generation ?? 0;
    const nextGrantGeneration = capability.grantGeneration ?? (previousGeneration + 1);
    if (!Number.isInteger(nextGrantGeneration) || nextGrantGeneration <= previousGeneration) {
      throw new PluginError(
        "ERR_INVALID_ARGUMENT",
        `Re-confirmation must issue a grant generation higher than ${previousGeneration}`,
      );
    }
    const nextGrantId = capability.grantId ?? `grant-${nextId()}`;
    if (baselineRow && nextGrantId === baselineRow.grant.grantId) {
      throw new PluginError(
        "ERR_INVALID_ARGUMENT",
        `Re-confirmation must issue a new grantId instead of reusing "${baselineRow.grant.grantId}"`,
      );
    }

    // Step 1: disable old row first (no-op if creating or already disabled).
    if (existingTask && (existingTask.pluginUserEnabled || existingTask.nextFireAt !== null)) {
      store.updateTask(existingTask.id, { pluginUserEnabled: false, nextFireAt: null });
    }

    // Step 2: stage new workspace-auto row in disabled state with idempotent transactionId.
    const stagedRow: WorkspaceAutoTaskRow = {
      task: {
        id: storeTaskId,
        title: proposal.spec.title,
        prompt,
        enabled: false,
        schedule: cloneValue(storeSchedule),
        nextFireAt: null,
        toolMode: "allow-list",
        allowedToolIds,
        createdAt: existingTask?.createdAt ?? timestamp,
        updatedAt: timestamp,
        ownerPluginId: proposal.pluginId,
        pluginUserEnabled: false,
        mode,
        approvalFingerprint,
        executionGeneration,
      },
      grant: {
        grantId: nextGrantId,
        generation: nextGrantGeneration,
        issuedAt: timestamp,
        tier: "workspace-auto",
        state: "paused_for_review",
        workspaceCanonicalPath: capability.workspaceCanonicalPath,
        workspaceRootIdentity: {
          deviceId: rootIdentity.deviceId,
          fileId: rootIdentity.fileId,
        },
        policyVersion,
        reviewedExecutionFingerprint,
        pluginId: pluginIdentity.pluginId,
        pluginInstallationId: pluginIdentity.installationId,
        grantedPermissionsDigest: pluginIdentity.grantedPermissionsDigest,
      },
      staged: true,
      transactionId,
    };
    store.stageWorkspaceAutoTask(stagedRow);

    // Step 3: persist matching metadata and executionGeneration in plugin-schedules-state.json.
    for (const approval of Object.values(state.approvals)) {
      if (approval.taskId === proposal.taskId && approval.status === "pending_approval") {
        approval.status = "cancelled";
        approval.reason = "task updated";
        approval.settledAt = timestamp;
      }
    }
    const previousMetadata = state.metadata[proposal.taskId] ? cloneValue(state.metadata[proposal.taskId]) : undefined;
    const meta: PluginTaskMetadata = {
      taskId: proposal.taskId,
      storeTaskId,
      pluginId: proposal.pluginId,
      schedule: cloneValue(proposal.spec.schedule),
      action: cloneValue(proposal.spec.action),
      requiredRisks,
      executionGeneration,
      transactionId,
    };
    state.metadata[proposal.taskId] = meta;
    state.proposals[proposal.proposalId] = {
      ...proposal,
      status: "confirmed",
      updatedAt: timestamp,
    };
    state.pendingTransactions = {
      ...(state.pendingTransactions ?? {}),
      [transactionId]: {
        transactionId,
        proposalId: proposal.proposalId,
        taskId: proposal.taskId,
        storeTaskId,
        executionGeneration,
        ...(previousMetadata ? { previousMetadata } : {}),
        previousProposalStatus: proposal.status,
      },
    };
    persistState();

    // Step 4: atomically enable both the new row and the grant together.
    const nextFireAt = computeInitialNextFireAt(storeSchedule, now)?.toISOString() ?? null;
    const activated = store.activateWorkspaceAutoTask(storeTaskId, transactionId, nextFireAt);
    // The transaction is complete; leaving it pending would let a later restart "recover" it against a newer staged row.
    // Best effort: if this save fails, restart reconciliation sees the active row and clears it.
    if (state.pendingTransactions?.[transactionId]) {
      delete state.pendingTransactions[transactionId];
      if (Object.keys(state.pendingTransactions).length === 0) delete state.pendingTransactions;
      if (state.metadata[proposal.taskId]?.transactionId === transactionId) {
        delete state.metadata[proposal.taskId].transactionId;
      }
      try {
        persistState();
      } catch {
        // persistState restored the on-disk state, which still carries the pending record.
      }
    }
    return toTaskRecordFromStore(activated.task, meta);
  }

  function rejectProposal(taskId: string): ScheduleProposal {
    ensureNonEmptyId(taskId, "taskId");
    const proposal = findPendingProposalForTask(taskId);
    if (!proposal) {
      const latest = findLatestProposalForTask(taskId);
      if (latest?.status === "rejected") {
        throw new PluginError("ERR_REJECTED", `Proposal for task "${taskId}" was already rejected`);
      }
      throw new PluginError("ERR_INVALID_ARGUMENT", `No pending proposal found for task "${taskId}"`);
    }

    const updated: ScheduleProposal = {
      ...proposal,
      status: "rejected",
      updatedAt: clock().toISOString(),
    };
    state.proposals[proposal.proposalId] = updated;
    persistState();
    return cloneValue(updated);
  }

  /** Store task ids with an action in progress, from the engine or from an approved run. */
  const runningTasks = new Set<string>();

  async function runScheduledTask(
    task: ScheduledTask,
    appointment: Date,
    requestedByUser: boolean,
    context?: ScheduledRunContext,
  ): Promise<ScheduledRunResult> {
    if (runningTasks.has(task.id)) {
      const historyId = `skip-${nextId()}`;
      store.recordHistory({ id: historyId, taskId: task.id, taskTitle: task.title, firedAt: appointment.toISOString(), status: "skipped", reason: "task already running", effectiveToolIds: [] });
      return { ok: false, error: "task already running", historyId, effectiveToolIds: [] };
    }
    runningTasks.add(task.id);
    try {
      return await runScheduledTaskOnce(task, appointment, requestedByUser, context);
    } finally {
      runningTasks.delete(task.id);
    }
  }

  async function runScheduledTaskOnce(
    task: ScheduledTask,
    appointment: Date,
    requestedByUser: boolean,
    context?: ScheduledRunContext,
  ): Promise<ScheduledRunResult> {
    if (!task.ownerPluginId) {
      if (!options.runAgentTask) {
        throw new PluginError("ERR_UNAVAILABLE", "No agent run delegate configured");
      }
      return options.runAgentTask(task, appointment, requestedByUser);
    }

    const recordAdmissionSkip = (reason: string): ScheduledRunResult => {
      const historyId = `skip-${nextId()}`;
      store.recordHistory({
        id: historyId,
        taskId: task.id,
        taskTitle: task.title,
        firedAt: appointment.toISOString(),
        status: "skipped",
        reason,
        effectiveToolIds: [],
      });
      return { ok: false, error: reason, historyId, effectiveToolIds: [] };
    };

    // Reload authoritative record and metadata inside the exclusive slot.
    const authoritative = store.getTasks().find((entry) => entry.id === task.id);
    if (!authoritative || authoritative.ownerPluginId !== task.ownerPluginId) {
      return recordAdmissionSkip("task not found");
    }

    // Re-verify workspace-auto grant state and live plugin installation/permission identity on every admission gate.
    const workspaceAutoRow = store.findWorkspaceAutoByTaskId?.(authoritative.id);
    if (workspaceAutoRow && !workspaceAutoRow.staged) {
      const grant = workspaceAutoRow.grant;
      const recordGrantInvalidated = (): ScheduledRunResult => {
        const historyId = `skip-${nextId()}`;
        store.recordHistory({
          id: historyId,
          taskId: authoritative.id,
          taskTitle: authoritative.title,
          firedAt: appointment.toISOString(),
          status: "skipped",
          reason: "unattended_grant_invalidated",
          effectiveToolIds: [],
          grantId: grant.grantId,
          grantGeneration: grant.generation,
        });
        return { ok: false, error: "unattended_grant_invalidated", historyId, effectiveToolIds: [] };
      };
      if (grant.state !== "active") {
        return recordGrantInvalidated();
      }
      const hasValidWorkspaceBinding =
        typeof grant.workspaceRootIdentity?.deviceId === "string"
        && /^[0-9a-f]{32}$/.test(grant.workspaceRootIdentity.deviceId)
        && typeof grant.workspaceRootIdentity?.fileId === "string"
        && /^[0-9a-f]{32}$/.test(grant.workspaceRootIdentity.fileId)
        && grant.policyVersion === WORKSPACE_AUTO_CONTAINMENT_POLICY_VERSION;
      const hasBoundIdentity =
        hasValidWorkspaceBinding
        && typeof grant.pluginId === "string"
        && grant.pluginId === authoritative.ownerPluginId
        && typeof grant.pluginInstallationId === "string"
        && grant.pluginInstallationId.trim().length > 0
        && typeof grant.grantedPermissionsDigest === "string"
        && /^[0-9a-f]{64}$/.test(grant.grantedPermissionsDigest);
      const liveIdentity = options.resolvePluginGrantIdentity
        ? options.resolvePluginGrantIdentity(authoritative.ownerPluginId)
        : undefined;
      const identityMatches = hasBoundIdentity && (
        !options.resolvePluginGrantIdentity
        || (
          liveIdentity !== undefined
          && liveIdentity.pluginId === grant.pluginId
          && liveIdentity.installationId === grant.pluginInstallationId
          && liveIdentity.grantedPermissionsDigest === grant.grantedPermissionsDigest
        )
      );
      if (!identityMatches) {
        try {
          store.invalidateWorkspaceAutoGrant?.(authoritative.id);
        } catch {
          // Best-effort persistence on admission; refusal holds even if the grant file cannot be written.
        }
        return recordGrantInvalidated();
      }
    }

    if (options.isPluginRunnable && !options.isPluginRunnable(authoritative.ownerPluginId)) {
      return recordAdmissionSkip("plugin not running");
    }

    const currentGeneration = authoritative.executionGeneration ?? authoritative.approvalFingerprint;
    if (context?.capturedExecutionGeneration !== undefined && currentGeneration !== context.capturedExecutionGeneration) {
      return recordAdmissionSkip("execution generation mismatch");
    }

    const isDueOneShot = Boolean(context?.oneShotDispatched && !requestedByUser && authoritative.schedule.kind === "once");
    if (isDueOneShot) {
      const hasValidFingerprint = Boolean(
        authoritative.approvalFingerprint
          && authoritative.approvalFingerprint === computeExecutionSpecFingerprint(taskExecutionSpec(authoritative)),
      );
      if (!hasValidFingerprint) {
        return recordAdmissionSkip("task is disabled");
      }
    } else if (!isPluginTaskEffectivelyEnabled(authoritative)) {
      return recordAdmissionSkip("task is disabled");
    }

    const meta = findMetadataByAnyId(authoritative.id);
    if (!meta || meta.pluginId !== authoritative.ownerPluginId) {
      return recordAdmissionSkip("plugin task metadata missing");
    }

    // Enforce the same unattended risk gate on scheduled fires and manual fireNow.
    if (blockingRisksOf(authoritative, meta).length > 0) {
      return refuseUnattendedRun(authoritative, meta.taskId, appointment);
    }

    return executeConfirmedAction(meta.taskId, authoritative, meta, appointment, requestedByUser, `run-${nextId()}`);
  }

  function suspendUnattendedRun(
    taskId: string,
    risks: ToolRisk[],
    reason?: string,
  ): UnattendedApprovalRecord {
    ensureNonEmptyId(taskId, "taskId");
    const normalized = normalizeRisks(risks);
    const blocking = normalized.filter((risk) => UNATTENDED_APPROVAL_RISKS.has(risk));
    if (blocking.length === 0) {
      throw new PluginError(
        "ERR_INVALID_ARGUMENT",
        "Unattended approval suspension requires at least one privileged risk (fs-write, shell, input-control)",
      );
    }
    const task = findStoreTaskByAnyId(taskId);
    if (!task || !task.ownerPluginId) {
      throw new PluginError("ERR_INVALID_ARGUMENT", `Plugin task not found: ${taskId}`);
    }
    const meta = findMetadataByAnyId(taskId);
    return createApprovalSuspension(task, meta?.taskId ?? task.id, clock(), blocking, reason);
  }

  function listPendingRunApprovals(pluginId?: string): UnattendedApprovalRecord[] {
    return Object.values(state.approvals)
      .filter(
        (record) =>
          record.status === "pending_approval"
          && (pluginId === undefined || record.pluginId === pluginId),
      )
      .map((record) => cloneValue(record));
  }

  function getRunApproval(runId: string): UnattendedApprovalRecord | undefined {
    const record = state.approvals[runId];
    return record ? cloneValue(record) : undefined;
  }

  async function approveRun(
    runId: string,
  ): Promise<{ approval: UnattendedApprovalRecord; result: ScheduledRunResult }> {
    ensureNonEmptyId(runId, "runId");
    const record = state.approvals[runId];
    if (!record) {
      throw new PluginError("ERR_INVALID_ARGUMENT", `Run approval not found: ${runId}`);
    }
    if (record.status === "rejected") {
      throw new PluginError("ERR_REJECTED", `Run "${runId}" was already rejected`);
    }
    if (record.status === "cancelled") {
      throw new PluginError("ERR_CANCELLED", record.error ?? `Run "${runId}" was cancelled`);
    }
    if (record.status !== "pending_approval") {
      throw new PluginError(
        "ERR_INVALID_ARGUMENT",
        `Run "${runId}" is already settled with status "${record.status}"`,
      );
    }

    const task = findStoreTaskByAnyId(record.taskId);
    if (!task || task.ownerPluginId !== record.pluginId) {
      record.status = "cancelled";
      record.settledAt = clock().toISOString();
      persistState();
      throw new PluginError(
        "ERR_CANCELLED",
        `Plugin task "${record.taskId}" is no longer available`,
      );
    }

    // An approved run shares the task's exclusive slot with scheduled runs; while busy it stays pending.
    if (runningTasks.has(task.id)) {
      throw new PluginError("ERR_UNAVAILABLE", `Task "${record.taskId}" is running; approve again when it finishes`, true);
    }
    const meta = findMetadataByAnyId(record.taskId);
    if (!meta || meta.pluginId !== task.ownerPluginId) {
      record.status = "cancelled";
      record.reason = "plugin task metadata missing";
      record.settledAt = clock().toISOString();
      persistState();
      store.recordHistory({
        id: `skip-${nextId()}`,
        taskId: task.id,
        taskTitle: task.title,
        firedAt: record.appointmentAt,
        status: "skipped",
        reason: "plugin task metadata missing",
        effectiveToolIds: [],
      });
      throw new PluginError(
        "ERR_CANCELLED",
        `Plugin task "${record.taskId}" is missing its schedule metadata`,
      );
    }
    if (options.isPluginRunnable && !options.isPluginRunnable(task.ownerPluginId)) {
      store.recordHistory({
        id: `skip-${nextId()}`,
        taskId: task.id,
        taskTitle: task.title,
        firedAt: record.appointmentAt,
        status: "skipped",
        reason: "plugin not running",
        effectiveToolIds: [],
      });
      throw new PluginError(
        "ERR_UNAVAILABLE",
        `Plugin "${task.ownerPluginId}" is not running`,
        true,
      );
    }
    const blocking = blockingRisksOf(task, meta);
    if (blocking.length > 0) {
      refuseUnattendedRun(task, meta.taskId, new Date(record.appointmentAt));
      throw new UnattendedApprovalUnsupportedError(blocking);
    }
    if (meta.action.type === "callback") {
      const listeners = triggerListeners.get(record.pluginId);
      if (!listeners || !Array.from(listeners).some(listener => !listenerSignals.get(listener)?.aborted)) {
        throw new PluginError(
          "ERR_UNAVAILABLE",
          `No active callback listener for plugin "${record.pluginId}"; approve again when it registers one`,
          true,
        );
      }
    }

    runningTasks.add(task.id);
    record.status = "approved";
    try {
      persistState();
    } catch (failure) {
      runningTasks.delete(task.id);
      throw failure;
    }

    try {
      const result = await executeConfirmedAction(
        record.taskId,
        task,
        meta,
        new Date(record.appointmentAt),
        true,
        runId,
      );
      // State may have been reloaded after a failed save, or the approval may have been removed.
      const settled = state.approvals[runId];
      if (!settled) {
        throw new PluginError("ERR_CANCELLED", `Run approval "${runId}" was removed before settlement`);
      }
      settled.status = result.ok ? "completed" : "failed";
      if (!result.ok && result.error) {
        settled.error = result.error;
      }
      settled.settledAt = clock().toISOString();
      persistState();
      return { approval: cloneValue(settled), result };
    } catch (failure) {
      const settled = state.approvals[runId];
      if (settled) {
        settled.status = "failed";
        settled.error = failure instanceof Error ? failure.message : String(failure);
        settled.settledAt = clock().toISOString();
        persistState();
      }
      throw failure;
    } finally {
      runningTasks.delete(task.id);
    }
  }

  function rejectRun(runId: string, reason?: string): UnattendedApprovalRecord {
    ensureNonEmptyId(runId, "runId");
    const record = state.approvals[runId];
    if (!record) {
      throw new PluginError("ERR_INVALID_ARGUMENT", `Run approval not found: ${runId}`);
    }
    if (record.status === "rejected") {
      throw new PluginError("ERR_REJECTED", `Run "${runId}" was already rejected`);
    }
    if (record.status === "cancelled") {
      throw new PluginError("ERR_CANCELLED", record.error ?? `Run "${runId}" was cancelled`);
    }
    if (record.status !== "pending_approval") {
      throw new PluginError(
        "ERR_INVALID_ARGUMENT",
        `Run "${runId}" is already settled with status "${record.status}"`,
      );
    }

    const settledAt = clock().toISOString();
    record.status = "rejected";
    if (reason) record.reason = reason;
    record.settledAt = settledAt;
    persistState();

    const meta = findMetadataByAnyId(record.taskId);
    store.recordHistory({
      id: `${runId}-rejected`,
      taskId: meta?.storeTaskId ?? record.taskId,
      taskTitle: record.title,
      firedAt: record.appointmentAt,
      finishedAt: settledAt,
      status: "skipped",
      reason: reason ? `rejected: ${reason}` : "rejected",
      effectiveToolIds: [],
    });

    return cloneValue(record);
  }

  function invalidateWorkspaceAutoGrants(pluginId: string): number {
    const ownerPluginId = ensureNonEmptyId(pluginId, "pluginId");
    if (typeof store.invalidateWorkspaceAutoGrantsByOwner !== "function") {
      return 0;
    }
    const invalidated = store.invalidateWorkspaceAutoGrantsByOwner(ownerPluginId);
    if (invalidated.length > 0) {
      refreshEngine();
      options.onStateChanged?.();
    }
    return invalidated.length;
  }

  function reconcileWorkspaceAutoGrants(pluginId: string): number {
    const ownerPluginId = ensureNonEmptyId(pluginId, "pluginId");
    if (
      typeof store.getWorkspaceAutoRows !== "function"
      || typeof store.invalidateWorkspaceAutoGrant !== "function"
    ) {
      return 0;
    }
    let rows: WorkspaceAutoTaskRow[];
    try {
      rows = store.getWorkspaceAutoRows();
    } catch (cause) {
      if (cause instanceof Error && cause.message === "WORKSPACE_AUTO_STORE_UNAVAILABLE") {
        return 0;
      }
      throw cause;
    }
    const liveIdentity = options.resolvePluginGrantIdentity?.(ownerPluginId);
    let invalidatedCount = 0;
    for (const row of rows) {
      if (row.staged || row.task.ownerPluginId !== ownerPluginId) continue;
      if (row.grant.state !== "active" && row.task.pluginUserEnabled === false && row.task.nextFireAt === null) {
        continue;
      }
      const matches = Boolean(
        liveIdentity
        && row.grant.state === "active"
        && typeof row.grant.workspaceRootIdentity?.deviceId === "string"
        && /^[0-9a-f]{32}$/.test(row.grant.workspaceRootIdentity.deviceId)
        && typeof row.grant.workspaceRootIdentity?.fileId === "string"
        && /^[0-9a-f]{32}$/.test(row.grant.workspaceRootIdentity.fileId)
        && row.grant.policyVersion === WORKSPACE_AUTO_CONTAINMENT_POLICY_VERSION
        && row.grant.pluginId === ownerPluginId
        && row.grant.pluginId === liveIdentity.pluginId
        && row.grant.pluginInstallationId === liveIdentity.installationId
        && row.grant.grantedPermissionsDigest === liveIdentity.grantedPermissionsDigest,
      );
      if (!matches) {
        store.invalidateWorkspaceAutoGrant(row.task.id);
        invalidatedCount += 1;
      }
    }
    if (invalidatedCount > 0) {
      refreshEngine();
      options.onStateChanged?.();
    }
    return invalidatedCount;
  }

  function uninstallPlugin(pluginId: string): {
    removedTasks: number;
    removedProposals: number;
    cancelledApprovals: number;
  } {
    const ownerPluginId = ensureNonEmptyId(pluginId, "pluginId");

    // Delete the scheduled tasks first: if that fails, keep every piece of plugin state so no task is left
    // running without its action metadata.
    let removedTasks: number;
    try {
      removedTasks = store.deleteTasksByOwner(ownerPluginId);
    } catch (cause) {
      throw new PluginError("ERR_INTERNAL", "Failed to delete the plugin's scheduled tasks", { cause });
    }

    let removedProposals = 0;
    for (const [proposalId, proposal] of Object.entries(state.proposals)) {
      if (proposal.pluginId === ownerPluginId) {
        delete state.proposals[proposalId];
        removedProposals++;
      }
    }

    for (const [taskId, meta] of Object.entries(state.metadata)) {
      if (meta.pluginId === ownerPluginId) {
        delete state.metadata[taskId];
      }
    }

    let cancelledApprovals = 0;
    for (const [runId, approval] of Object.entries(state.approvals)) {
      if (approval.pluginId === ownerPluginId) {
        if (approval.status === "pending_approval") {
          cancelledApprovals++;
        }
        delete state.approvals[runId];
      }
    }

    triggerListeners.delete(ownerPluginId);
    const controllers = activeTriggerControllers.get(ownerPluginId);
    if (controllers) {
      for (const controller of controllers) {
        controller.abort();
      }
      activeTriggerControllers.delete(ownerPluginId);
    }

    persistState();
    refreshEngine();

    return {
      removedTasks,
      removedProposals,
      cancelledApprovals,
    };
  }

  // Reconcile any incomplete workspace-auto confirmation transactions left by a crash at Step 3 or Step 4.
  let reconciledTransactions = false;
  // An unreadable grant file must never block host init: skip recovery (pending transactions stay recorded for the
  // next start) and leave workspace-auto tasks non-runnable, since the store hides them while the file is unreadable.
  const grantFileReadable = (() => {
    try {
      store.listStagedWorkspaceAutoTasks?.();
      return true;
    } catch (cause) {
      if (cause instanceof Error && cause.message === "WORKSPACE_AUTO_STORE_UNAVAILABLE") {
        console.warn("[plugin-schedules] workspace-auto grant file is unreadable; skipping staged-transaction recovery", cause);
        return false;
      }
      throw cause;
    }
  })();
  if (grantFileReadable && state.pendingTransactions) {
    for (const tx of Object.values(state.pendingTransactions)) {
      const waRow = store.findWorkspaceAutoByTaskId?.(tx.storeTaskId);
      // An active row only proves this transaction committed when it carries this transaction's generation; an update
      // that failed at Step 4 and was already rolled back leaves the OLD active row (previous generation) behind.
      if (waRow && !waRow.staged && waRow.grant.state === "active"
        && waRow.task.executionGeneration === tx.executionGeneration) {
        delete state.pendingTransactions[tx.transactionId];
        if (state.metadata[tx.taskId]?.transactionId === tx.transactionId) {
          delete state.metadata[tx.taskId].transactionId;
        }
        reconciledTransactions = true;
        continue;
      }
      if (waRow?.staged && waRow.transactionId !== tx.transactionId) {
        // A newer confirmation owns the staged row; this transaction already finished earlier.
        delete state.pendingTransactions[tx.transactionId];
        reconciledTransactions = true;
        continue;
      }
      const currentMeta = state.metadata[tx.taskId];
      if (currentMeta && currentMeta.transactionId !== tx.transactionId
        && currentMeta.executionGeneration !== tx.executionGeneration) {
        // Metadata already belongs to a later confirmation; this stale record must not overwrite it.
        delete state.pendingTransactions[tx.transactionId];
        reconciledTransactions = true;
        continue;
      }
      // Idempotent: a no-op when an earlier recovery already restored the previous row.
      store.rollbackWorkspaceAutoTask?.(tx.transactionId);
      if (state.proposals[tx.proposalId]) {
        state.proposals[tx.proposalId].status = tx.previousProposalStatus;
      }
      if (tx.previousMetadata) {
        state.metadata[tx.taskId] = cloneValue(tx.previousMetadata);
      } else {
        delete state.metadata[tx.taskId];
      }
      delete state.pendingTransactions[tx.transactionId];
      reconciledTransactions = true;
    }
    if (Object.keys(state.pendingTransactions).length === 0) {
      delete state.pendingTransactions;
    }
  }
  for (const orphanStaged of grantFileReadable ? store.listStagedWorkspaceAutoTasks?.() ?? [] : []) {
    if (orphanStaged.transactionId) {
      store.rollbackWorkspaceAutoTask?.(orphanStaged.transactionId);
    }
  }
  if (reconciledTransactions) {
    persistState();
  }

  // These approvals were persisted before execution, so the previous host may have already produced side effects.
  const interruptedApprovals = Object.values(state.approvals).filter(
    (approval) => approval.status === "approved",
  );
  if (interruptedApprovals.length > 0) {
    const settledAt = clock().toISOString();
    for (const approval of interruptedApprovals) {
      approval.status = "cancelled";
      approval.reason = "host_interrupted";
      approval.error = "Host restarted before the approval was settled. Check run history and side effects before starting a new run.";
      approval.settledAt = settledAt;
    }
    persistState();
  }

  return {
    forPlugin,
    listPendingProposals,
    getTaskRecord,
    confirmProposal,
    confirmWorkspaceAutoProposal,
    rejectProposal,
    runScheduledTask,
    assertTaskCanRunUnattended,
    suspendUnattendedRun,
    listPendingRunApprovals,
    getRunApproval,
    approveRun,
    rejectRun,
    invalidateWorkspaceAutoGrants,
    reconcileWorkspaceAutoGrants,
    uninstallPlugin,
  };
}

export type PluginScheduleService = ReturnType<typeof createPluginScheduleService>;
