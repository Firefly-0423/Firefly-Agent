import type { PluginPromptMode } from "../../../shared/plugin-host-events";

export type ScheduleConfig =
  | { kind: "cron"; expression: string; timezone?: string }
  | { runAt: string; kind: "once" }
  | { timeOfDay: string; kind: "daily" }
  | { timeOfDay: string; dayOfWeek: 0 | 1 | 2 | 3 | 4 | 5 | 6; kind: "weekly" }
  | { unit: "minutes" | "hours"; every: number; kind: "interval" };
export type ScheduleKind = ScheduleConfig["kind"];
export type SchedulerToolMode = "all-enabled" | "allow-list";

type ExecutionFields = {
  approvalFingerprint?: string;
  executionGeneration?: string;
  pluginUserEnabled?: boolean;
  mode?: PluginPromptMode;
  schedule: ScheduleConfig;
  prompt: string;
  title: string;
};
export type ScheduledTask = ExecutionFields & {
  ownerPluginId?: string;
  updatedAt: string;
  createdAt: string;
  allowedToolIds: string[];
  toolMode: SchedulerToolMode;
  lastFiredAt?: string;
  nextFireAt: string | null;
  enabled: boolean;
  id: string;
};
export type NewScheduledTaskInput = ExecutionFields & {
  ownerPluginId?: string;
  allowedToolIds?: string[];
  toolMode?: SchedulerToolMode;
  enabled?: boolean;
};
export type ScheduledTaskPatch = Partial<ExecutionFields & {
  allowedToolIds: string[];
  toolMode: SchedulerToolMode;
  lastFiredAt: string;
  nextFireAt: string | null;
  enabled: boolean;
}>;
export type ScheduledTaskHistoryEntry = {
  recoveredAt?: string;
  hostEpoch?: string;
  externalEffectsMayContinue?: boolean;
  executionOutcome?: "unknown";
  errorMessage?: string;
  outputPreview?: string;
  reason?: string;
  durationMs?: number;
  finishedAt?: string;
  appointmentAt?: string;
  executionGeneration?: string;
  grantId?: string;
  grantGeneration?: number;
  effectiveToolIds: string[];
  status: "running" | "success" | "failed" | "skipped" | "interrupted";
  firedAt: string;
  taskTitle: string;
  taskId: string;
  id: string;
};
export type ScheduledRunContext = {
  capturedExecutionGeneration?: string;
  oneShotDispatched?: boolean;
  reservedRunId?: string;
};
export type WorkspaceAutoTier = "workspace-auto";
export type WorkspaceAutoGrantState = "active" | "paused_for_review" | "revoked";
export type WorkspaceRootIdentity = {
  readonly deviceId: string;
  readonly fileId: string;
};
export const WORKSPACE_AUTO_CONTAINMENT_POLICY_VERSION = "workspace-auto-v1" as const;
export type PluginGrantIdentity = {
  pluginId: string;
  installationId: string;
  pluginVersion: string;
  authorizationRevision: number;
  grantedPermissionsDigest: string;
};
export type WorkspaceAutoGrant = {
  grantId: string;
  generation: number;
  issuedAt: string;
  tier: WorkspaceAutoTier;
  state: WorkspaceAutoGrantState;
  workspaceCanonicalPath: string;
  workspaceRootIdentity: WorkspaceRootIdentity;
  policyVersion: string;
  reviewedExecutionFingerprint: string;
  pluginId: string;
  pluginInstallationId: string;
  grantedPermissionsDigest: string;
  /** Set when a main-side check invalidated the grant; the grant stays revoked until fresh consent. */
  invalidatedReason?: "unattended_grant_invalidated";
};
export type WorkspaceAutoTaskRow = {
  task: ScheduledTask;
  grant: WorkspaceAutoGrant;
  staged: boolean;
  transactionId?: string;
  /** Only on a staged row: the active row it replaced, restored if the confirmation is rolled back. */
  previousRow?: WorkspaceAutoTaskRow;
};
export type RunReservationRequest = {
  taskId: string;
  taskTitle: string;
  executionGeneration: string;
  appointmentAt: string;
  kind: "scheduled" | "manual";
  manualInvocationId?: string;
  runId?: string;
  effectiveToolIds: string[];
  reason?: string;
  grantId?: string;
  grantGeneration?: number;
};
export type RunReservationResult =
  | { reserved: true; runId: string; reservationKey: string }
  | { reserved: false; existingRunId: string; reservationKey: string };
export type ScheduledRunResult = {
  error?: string;
  reply?: string;
  effectiveToolIds: string[];
  historyId: string;
  ok: boolean;
};
export type SchedulerIpcResult<T = unknown> = { reason?: string; error?: string; value?: T; ok: boolean };
