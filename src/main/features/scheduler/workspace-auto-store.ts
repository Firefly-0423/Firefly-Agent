import { AtomicJsonStore } from "../../base/storage/atomic-json-store";
import { validateSchedule } from "./schedule-validation";
import type {
  RunReservationRequest,
  RunReservationResult,
  ScheduledTask,
  ScheduleConfig,
  WorkspaceAutoGrant,
  WorkspaceAutoGrantState,
  WorkspaceAutoTaskRow,
  WorkspaceRootIdentity,
} from "../../platform/schedule/schedule-types";

export const WORKSPACE_AUTO_STORE_VERSION = 1 as const;

export type RunReservationRecord = {
  key: string;
  runId: string;
  taskId: string;
  executionGeneration: string;
  appointmentAt: string;
  kind: "scheduled" | "manual";
  reservedAt: string;
};

export type WorkspaceAutoStoreDocument = {
  version: typeof WORKSPACE_AUTO_STORE_VERSION;
  rows: WorkspaceAutoTaskRow[];
  reservations: RunReservationRecord[];
};

const ALLOWED_DOCUMENT_KEYS = new Set(["version", "rows", "reservations"]);
const ALLOWED_GRANT_KEYS = new Set([
  "grantId",
  "generation",
  "issuedAt",
  "tier",
  "state",
  "workspaceCanonicalPath",
  "workspaceRootIdentity",
  "policyVersion",
  "reviewedExecutionFingerprint",
  "pluginId",
  "pluginInstallationId",
  "grantedPermissionsDigest",
]);
const ALLOWED_ROOT_IDENTITY_KEYS = new Set(["deviceId", "fileId"]);
const ALLOWED_ROW_KEYS = new Set(["task", "grant", "staged", "transactionId", "previousRow"]);
const ALLOWED_TASK_KEYS = new Set([
  "id",
  "title",
  "prompt",
  "enabled",
  "schedule",
  "nextFireAt",
  "lastFiredAt",
  "toolMode",
  "allowedToolIds",
  "createdAt",
  "updatedAt",
  "ownerPluginId",
  "pluginUserEnabled",
  "mode",
  "approvalFingerprint",
  "executionGeneration",
]);
const ALLOWED_RESERVATION_KEYS = new Set([
  "key",
  "runId",
  "taskId",
  "executionGeneration",
  "appointmentAt",
  "kind",
  "reservedAt",
]);
const GRANT_STATES: ReadonlySet<WorkspaceAutoGrantState> = new Set([
  "active",
  "paused_for_review",
  "revoked",
]);

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`INVALID_WORKSPACE_AUTO_STORE: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertExactKeys(
  record: Record<string, unknown>,
  requiredKeys: ReadonlySet<string>,
  optionalKeys: ReadonlySet<string>,
  label: string,
): void {
  for (const key of requiredKeys) {
    if (!optionalKeys.has(key) && !Object.prototype.hasOwnProperty.call(record, key)) {
      throw new Error(`INVALID_WORKSPACE_AUTO_STORE: ${label} missing required field "${key}"`);
    }
  }
  for (const key of Object.keys(record)) {
    if (!requiredKeys.has(key) && !optionalKeys.has(key)) {
      throw new Error(`INVALID_WORKSPACE_AUTO_STORE: ${label} contains unexpected field "${key}"`);
    }
  }
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`INVALID_WORKSPACE_AUTO_STORE: ${label} must be a non-empty string`);
  }
  return value;
}

function assertIsoTimestamp(value: unknown, label: string): string {
  const text = assertNonEmptyString(value, label);
  if (Number.isNaN(Date.parse(text))) {
    throw new Error(`INVALID_WORKSPACE_AUTO_STORE: ${label} must be a valid timestamp`);
  }
  return text;
}

/** Strictly decodes a versioned workspace-auto grant with no expiry or run count. */
export function decodeWorkspaceAutoGrant(raw: unknown): WorkspaceAutoGrant {
  const obj = assertPlainObject(raw, "grant");
  assertExactKeys(obj, ALLOWED_GRANT_KEYS, new Set(["invalidatedReason"]), "grant");
  if (obj.invalidatedReason !== undefined && obj.invalidatedReason !== "unattended_grant_invalidated") {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: grant.invalidatedReason is invalid");
  }

  const grantId = assertNonEmptyString(obj.grantId, "grant.grantId");
  if (typeof obj.generation !== "number" || !Number.isInteger(obj.generation) || obj.generation <= 0) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: grant.generation must be a positive integer");
  }
  const issuedAt = assertIsoTimestamp(obj.issuedAt, "grant.issuedAt");
  if (obj.tier !== "workspace-auto") {
    throw new Error('INVALID_WORKSPACE_AUTO_STORE: grant.tier must be "workspace-auto"');
  }
  if (typeof obj.state !== "string" || !GRANT_STATES.has(obj.state as WorkspaceAutoGrantState)) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: grant.state is invalid");
  }
  const workspaceCanonicalPath = assertNonEmptyString(
    obj.workspaceCanonicalPath,
    "grant.workspaceCanonicalPath",
  );
  const rawRootIdentity = assertPlainObject(obj.workspaceRootIdentity, "grant.workspaceRootIdentity");
  assertExactKeys(rawRootIdentity, ALLOWED_ROOT_IDENTITY_KEYS, new Set(), "grant.workspaceRootIdentity");
  const deviceId = assertNonEmptyString(rawRootIdentity.deviceId, "grant.workspaceRootIdentity.deviceId");
  const fileId = assertNonEmptyString(rawRootIdentity.fileId, "grant.workspaceRootIdentity.fileId");
  if (!/^[0-9a-f]{32}$/.test(deviceId) || !/^[0-9a-f]{32}$/.test(fileId)) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: grant.workspaceRootIdentity fields must be 32-char lowercase hex");
  }
  const workspaceRootIdentity: WorkspaceRootIdentity = { deviceId, fileId };
  const policyVersion = assertNonEmptyString(obj.policyVersion, "grant.policyVersion");
  const reviewedExecutionFingerprint = assertNonEmptyString(
    obj.reviewedExecutionFingerprint,
    "grant.reviewedExecutionFingerprint",
  );
  if (!/^[0-9a-f]{64}$/.test(reviewedExecutionFingerprint)) {
    throw new Error(
      "INVALID_WORKSPACE_AUTO_STORE: grant.reviewedExecutionFingerprint must be a 64-char sha256 hex digest",
    );
  }
  const pluginId = assertNonEmptyString(obj.pluginId, "grant.pluginId");
  const pluginInstallationId = assertNonEmptyString(
    obj.pluginInstallationId,
    "grant.pluginInstallationId",
  );
  const grantedPermissionsDigest = assertNonEmptyString(
    obj.grantedPermissionsDigest,
    "grant.grantedPermissionsDigest",
  );
  if (!/^[0-9a-f]{64}$/.test(grantedPermissionsDigest)) {
    throw new Error(
      "INVALID_WORKSPACE_AUTO_STORE: grant.grantedPermissionsDigest must be a 64-char sha256 hex digest",
    );
  }

  return {
    grantId,
    generation: obj.generation,
    issuedAt,
    tier: "workspace-auto",
    state: obj.state as WorkspaceAutoGrantState,
    workspaceCanonicalPath,
    workspaceRootIdentity,
    policyVersion,
    reviewedExecutionFingerprint,
    pluginId,
    pluginInstallationId,
    grantedPermissionsDigest,
    ...(obj.invalidatedReason !== undefined ? { invalidatedReason: obj.invalidatedReason } : {}),
  };
}

function decodeWorkspaceAutoTask(raw: unknown): ScheduledTask {
  const obj = assertPlainObject(raw, "row.task");
  const requiredTaskKeys = new Set([
    "id",
    "title",
    "prompt",
    "enabled",
    "schedule",
    "nextFireAt",
    "toolMode",
    "allowedToolIds",
    "createdAt",
    "updatedAt",
    "ownerPluginId",
    "pluginUserEnabled",
    "approvalFingerprint",
    "executionGeneration",
  ]);
  const optionalTaskKeys = new Set(["mode", "lastFiredAt"]);
  assertExactKeys(obj, requiredTaskKeys, optionalTaskKeys, "row.task");

  const id = assertNonEmptyString(obj.id, "row.task.id");
  const title = assertNonEmptyString(obj.title, "row.task.title");
  const prompt = assertNonEmptyString(obj.prompt, "row.task.prompt");
  if (obj.enabled !== false) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: row.task.enabled must be false");
  }
  if (obj.toolMode !== "allow-list") {
    throw new Error('INVALID_WORKSPACE_AUTO_STORE: row.task.toolMode must be "allow-list"');
  }
  validateSchedule(obj.schedule as ScheduleConfig);
  if (obj.nextFireAt !== null && typeof obj.nextFireAt !== "string") {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: row.task.nextFireAt must be string or null");
  }
  if (obj.nextFireAt !== null && Number.isNaN(Date.parse(obj.nextFireAt))) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: row.task.nextFireAt must be a valid timestamp");
  }
  if (obj.lastFiredAt !== undefined) {
    assertIsoTimestamp(obj.lastFiredAt, "row.task.lastFiredAt");
  }
  if (!Array.isArray(obj.allowedToolIds) || obj.allowedToolIds.some((toolId) => typeof toolId !== "string" || !toolId.trim())) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: row.task.allowedToolIds must be an array of non-empty strings");
  }
  const createdAt = assertIsoTimestamp(obj.createdAt, "row.task.createdAt");
  const updatedAt = assertIsoTimestamp(obj.updatedAt, "row.task.updatedAt");
  const ownerPluginId = assertNonEmptyString(obj.ownerPluginId, "row.task.ownerPluginId");
  if (typeof obj.pluginUserEnabled !== "boolean") {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: row.task.pluginUserEnabled must be boolean");
  }
  const approvalFingerprint = assertNonEmptyString(obj.approvalFingerprint, "row.task.approvalFingerprint");
  const executionGeneration = assertNonEmptyString(obj.executionGeneration, "row.task.executionGeneration");
  if (obj.mode !== undefined && obj.mode !== "chat" && obj.mode !== "work" && obj.mode !== "code") {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: row.task.mode is invalid");
  }
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_TASK_KEYS.has(key)) {
      throw new Error(`INVALID_WORKSPACE_AUTO_STORE: row.task unexpected key "${key}"`);
    }
  }

  return {
    id,
    title: title.trim(),
    prompt: prompt.trim(),
    enabled: false,
    schedule: structuredClone(obj.schedule as ScheduleConfig),
    nextFireAt: obj.nextFireAt,
    ...(obj.lastFiredAt !== undefined ? { lastFiredAt: obj.lastFiredAt as string } : {}),
    toolMode: "allow-list",
    allowedToolIds: [...(obj.allowedToolIds as string[])],
    createdAt,
    updatedAt,
    ownerPluginId,
    pluginUserEnabled: obj.pluginUserEnabled,
    ...(obj.mode !== undefined ? { mode: obj.mode } : {}),
    approvalFingerprint,
    executionGeneration,
  };
}

function decodeWorkspaceAutoRow(raw: unknown, allowPreviousRow = true): WorkspaceAutoTaskRow {
  const obj = assertPlainObject(raw, "row");
  const required = new Set(["task", "grant", "staged"]);
  const optional = new Set(allowPreviousRow ? ["transactionId", "previousRow"] : ["transactionId"]);
  assertExactKeys(obj, required, optional, "row");
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ROW_KEYS.has(key)) {
      throw new Error(`INVALID_WORKSPACE_AUTO_STORE: row unexpected field "${key}"`);
    }
  }
  if (typeof obj.staged !== "boolean") {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: row.staged must be boolean");
  }
  const transactionId = obj.transactionId !== undefined
    ? assertNonEmptyString(obj.transactionId, "row.transactionId")
    : undefined;
  const task = decodeWorkspaceAutoTask(obj.task);
  const grant = decodeWorkspaceAutoGrant(obj.grant);
  if (obj.staged && (task.pluginUserEnabled || grant.state !== "paused_for_review" || !transactionId)) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: staged row must be disabled, paused_for_review, and carry transactionId");
  }
  let previousRow: WorkspaceAutoTaskRow | undefined;
  if (obj.previousRow !== undefined) {
    if (!obj.staged) {
      throw new Error("INVALID_WORKSPACE_AUTO_STORE: only a staged row may carry previousRow");
    }
    previousRow = decodeWorkspaceAutoRow(obj.previousRow, false);
    if (previousRow.staged || previousRow.task.id !== task.id) {
      throw new Error("INVALID_WORKSPACE_AUTO_STORE: previousRow must be the active row of the same task");
    }
  }
  return {
    task,
    grant,
    staged: obj.staged,
    ...(transactionId !== undefined ? { transactionId } : {}),
    ...(previousRow ? { previousRow } : {}),
  };
}

function decodeRunReservationRecord(raw: unknown): RunReservationRecord {
  const obj = assertPlainObject(raw, "reservation");
  assertExactKeys(obj, ALLOWED_RESERVATION_KEYS, new Set(), "reservation");
  const key = assertNonEmptyString(obj.key, "reservation.key");
  const runId = assertNonEmptyString(obj.runId, "reservation.runId");
  const taskId = assertNonEmptyString(obj.taskId, "reservation.taskId");
  const executionGeneration = assertNonEmptyString(obj.executionGeneration, "reservation.executionGeneration");
  const appointmentAt = assertIsoTimestamp(obj.appointmentAt, "reservation.appointmentAt");
  if (obj.kind !== "scheduled" && obj.kind !== "manual") {
    throw new Error('INVALID_WORKSPACE_AUTO_STORE: reservation.kind must be "scheduled" or "manual"');
  }
  const reservedAt = assertIsoTimestamp(obj.reservedAt, "reservation.reservedAt");
  return { key, runId, taskId, executionGeneration, appointmentAt, kind: obj.kind, reservedAt };
}

/** Strictly decodes the versioned workspace-auto task/grant/reservation document. */
export function decodeWorkspaceAutoStoreDocument(raw: unknown): WorkspaceAutoStoreDocument {
  const obj = assertPlainObject(raw, "document");
  assertExactKeys(obj, ALLOWED_DOCUMENT_KEYS, new Set(), "document");
  if (obj.version !== WORKSPACE_AUTO_STORE_VERSION) {
    throw new Error(`INVALID_WORKSPACE_AUTO_STORE: unsupported version ${String(obj.version)}`);
  }
  if (!Array.isArray(obj.rows)) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: rows must be an array");
  }
  if (!Array.isArray(obj.reservations)) {
    throw new Error("INVALID_WORKSPACE_AUTO_STORE: reservations must be an array");
  }
  const rows = obj.rows.map((row) => decodeWorkspaceAutoRow(row));
  const reservations = obj.reservations.map(decodeRunReservationRecord);
  return { version: WORKSPACE_AUTO_STORE_VERSION, rows, reservations };
}

function emptyDocument(): WorkspaceAutoStoreDocument {
  return { version: WORKSPACE_AUTO_STORE_VERSION, rows: [], reservations: [] };
}

export function buildRunReservationKey(input: {
  taskId: string;
  executionGeneration: string;
  appointmentAt: string;
  kind: "scheduled" | "manual";
  manualInvocationId?: string;
}): string {
  const canonicalUtc = new Date(input.appointmentAt);
  if (Number.isNaN(canonicalUtc.getTime())) {
    throw new Error("INVALID_RESERVATION_APPOINTMENT");
  }
  const executionGeneration = input.executionGeneration.trim();
  if (!executionGeneration) {
    throw new Error("INVALID_RESERVATION_GENERATION");
  }
  if (input.kind === "manual") {
    const manualId = input.manualInvocationId?.trim();
    if (!manualId) {
      throw new Error("INVALID_MANUAL_RESERVATION_ID");
    }
    return `manual:${input.taskId}:${executionGeneration}:${manualId}`;
  }
  return `scheduled:${input.taskId}:${executionGeneration}:${canonicalUtc.toISOString()}`;
}

export function createWorkspaceAutoStore(filePath: string) {
  let doc: WorkspaceAutoStoreDocument = emptyDocument();
  let readFailure: Error | undefined;

  const atomicStore = new AtomicJsonStore<WorkspaceAutoStoreDocument>(filePath, (candidate) => {
    decodeWorkspaceAutoStoreDocument(candidate);
    return true;
  });

  function requireReadable(): void {
    if (readFailure) throw readFailure;
  }

  function cloneRow(row: WorkspaceAutoTaskRow): WorkspaceAutoTaskRow {
    return structuredClone(row);
  }

  function persist(nextDoc: WorkspaceAutoStoreDocument): void {
    requireReadable();
    const decoded = decodeWorkspaceAutoStoreDocument(nextDoc);
    atomicStore.write(decoded);
    doc = decoded;
  }

  function load(): void {
    try {
      const loaded = atomicStore.read(emptyDocument());
      doc = decodeWorkspaceAutoStoreDocument(loaded);
      readFailure = undefined;
    } catch (cause) {
      readFailure = new Error("WORKSPACE_AUTO_STORE_UNAVAILABLE", { cause });
    }
  }

  function getRows(): WorkspaceAutoTaskRow[] {
    requireReadable();
    return doc.rows.map(cloneRow);
  }

  function getActiveTasks(): ScheduledTask[] {
    requireReadable();
    return doc.rows.filter((row) => !row.staged).map((row) => structuredClone(row.task));
  }

  function getStagedRows(): WorkspaceAutoTaskRow[] {
    requireReadable();
    return doc.rows.filter((row) => row.staged).map(cloneRow);
  }

  function findRowByTaskId(taskId: string): WorkspaceAutoTaskRow | undefined {
    requireReadable();
    const found = doc.rows.find((row) => row.task.id === taskId);
    return found ? cloneRow(found) : undefined;
  }

  /** True for an active (non-staged) workspace-auto row; never throws, so ordinary tasks do not depend on this file. */
  function hasActiveRow(taskId: string): boolean {
    if (readFailure) return false;
    return doc.rows.some((row) => row.task.id === taskId && !row.staged);
  }

  function findRowByTransaction(transactionId: string): WorkspaceAutoTaskRow | undefined {
    requireReadable();
    const found = doc.rows.find((row) => row.transactionId === transactionId);
    return found ? cloneRow(found) : undefined;
  }

  function stageRow(candidate: WorkspaceAutoTaskRow): WorkspaceAutoTaskRow {
    requireReadable();
    if (!candidate.staged || candidate.task.pluginUserEnabled || candidate.grant.state !== "paused_for_review" || !candidate.transactionId) {
      throw new Error("INVALID_STAGE_ROW: staged row must be disabled with paused_for_review grant and transactionId");
    }
    const incoming = decodeWorkspaceAutoRow(candidate);
    const existingIndex = doc.rows.findIndex(
      (row) => row.transactionId === incoming.transactionId || row.task.id === incoming.task.id,
    );
    // Keep the active row being replaced so a failed confirmation can restore it exactly.
    const existing = existingIndex >= 0 ? doc.rows[existingIndex] : undefined;
    let previousRow: WorkspaceAutoTaskRow | undefined;
    if (existing?.staged) {
      previousRow = existing.previousRow;
    } else if (existing) {
      const { previousRow: _nested, ...active } = structuredClone(existing);
      previousRow = active;
    }
    const decoded: WorkspaceAutoTaskRow = previousRow ? { ...incoming, previousRow } : incoming;
    const nextRows = existingIndex >= 0
      ? [...doc.rows.slice(0, existingIndex), decoded, ...doc.rows.slice(existingIndex + 1)]
      : [...doc.rows, decoded];
    persist({ ...doc, rows: nextRows });
    return cloneRow(decoded);
  }

  function activateRow(
    taskId: string,
    transactionId: string | undefined,
    nextFireAt: string | null,
  ): WorkspaceAutoTaskRow {
    requireReadable();
    const index = doc.rows.findIndex(
      (row) => row.task.id === taskId && (transactionId === undefined || row.transactionId === transactionId),
    );
    if (index < 0) {
      throw new Error(`WORKSPACE_AUTO_ROW_NOT_FOUND: ${taskId}`);
    }
    const target = doc.rows[index];
    const activated: WorkspaceAutoTaskRow = {
      task: {
        ...structuredClone(target.task),
        pluginUserEnabled: true,
        nextFireAt,
      },
      grant: {
        ...structuredClone(target.grant),
        state: "active",
      },
      staged: false,
    };
    const nextRows = [...doc.rows.slice(0, index), activated, ...doc.rows.slice(index + 1)];
    persist({ ...doc, rows: nextRows });
    return cloneRow(activated);
  }

  function rollbackStaged(transactionId: string): boolean {
    requireReadable();
    const index = doc.rows.findIndex((row) => row.staged && row.transactionId === transactionId);
    if (index < 0) {
      return false;
    }
    const restored = doc.rows[index].previousRow;
    const nextRows = restored
      ? [...doc.rows.slice(0, index), structuredClone(restored), ...doc.rows.slice(index + 1)]
      : [...doc.rows.slice(0, index), ...doc.rows.slice(index + 1)];
    persist({ ...doc, rows: nextRows });
    return true;
  }

  function updateRowTask(taskId: string, nextTask: ScheduledTask, nextGrant?: WorkspaceAutoGrant): WorkspaceAutoTaskRow {
    requireReadable();
    const index = doc.rows.findIndex((row) => row.task.id === taskId && !row.staged);
    if (index < 0) {
      throw new Error(`WORKSPACE_AUTO_ROW_NOT_FOUND: ${taskId}`);
    }
    const updated: WorkspaceAutoTaskRow = {
      ...cloneRow(doc.rows[index]),
      task: decodeWorkspaceAutoTask(nextTask),
      ...(nextGrant ? { grant: decodeWorkspaceAutoGrant(nextGrant) } : {}),
    };
    const nextRows = [...doc.rows.slice(0, index), updated, ...doc.rows.slice(index + 1)];
    persist({ ...doc, rows: nextRows });
    return cloneRow(updated);
  }

  function invalidateGrantsByOwner(ownerPluginId: string, updatedAt?: string): WorkspaceAutoTaskRow[] {
    requireReadable();
    const invalidated: WorkspaceAutoTaskRow[] = [];
    let changed = false;
    const nextRows = doc.rows.map((row) => {
      if (row.staged || row.task.ownerPluginId !== ownerPluginId) {
        return row;
      }
      const needsUpdate =
        row.grant.state !== "revoked"
        || row.grant.invalidatedReason !== "unattended_grant_invalidated"
        || row.task.pluginUserEnabled !== false
        || row.task.nextFireAt !== null;
      if (!needsUpdate) {
        return row;
      }
      changed = true;
      const nextRow: WorkspaceAutoTaskRow = {
        ...cloneRow(row),
        task: {
          ...structuredClone(row.task),
          pluginUserEnabled: false,
          nextFireAt: null,
          ...(updatedAt ? { updatedAt } : {}),
        },
        grant: {
          ...structuredClone(row.grant),
          state: "revoked",
          invalidatedReason: "unattended_grant_invalidated",
        },
      };
      invalidated.push(cloneRow(nextRow));
      return nextRow;
    });
    if (changed) {
      persist({ ...doc, rows: nextRows });
    }
    return invalidated;
  }

  function invalidateGrantByTaskId(taskId: string, updatedAt?: string): WorkspaceAutoTaskRow | undefined {
    requireReadable();
    const index = doc.rows.findIndex((row) => !row.staged && row.task.id === taskId);
    if (index < 0) {
      return undefined;
    }
    const row = doc.rows[index];
    const needsUpdate =
      row.grant.state !== "revoked"
      || row.grant.invalidatedReason !== "unattended_grant_invalidated"
      || row.task.pluginUserEnabled !== false
      || row.task.nextFireAt !== null;
    if (!needsUpdate) {
      return cloneRow(row);
    }
    const nextRow: WorkspaceAutoTaskRow = {
      ...cloneRow(row),
      task: {
        ...structuredClone(row.task),
        pluginUserEnabled: false,
        nextFireAt: null,
        ...(updatedAt ? { updatedAt } : {}),
      },
      grant: {
        ...structuredClone(row.grant),
        state: "revoked",
        invalidatedReason: "unattended_grant_invalidated",
      },
    };
    const nextRows = [...doc.rows.slice(0, index), nextRow, ...doc.rows.slice(index + 1)];
    persist({ ...doc, rows: nextRows });
    return cloneRow(nextRow);
  }

  function deleteRow(taskId: string): boolean {
    requireReadable();
    const nextRows = doc.rows.filter((row) => row.task.id !== taskId);
    if (nextRows.length === doc.rows.length) {
      return false;
    }
    persist({ ...doc, rows: nextRows });
    return true;
  }

  function deleteRowsByOwner(ownerPluginId: string): number {
    requireReadable();
    const before = doc.rows.length;
    const nextRows = doc.rows.filter((row) => row.task.ownerPluginId !== ownerPluginId);
    if (nextRows.length === before) {
      return 0;
    }
    persist({ ...doc, rows: nextRows });
    return before - nextRows.length;
  }

  function reserveRun(
    req: RunReservationRequest & { runId: string; reservedAt: string },
  ): RunReservationResult {
    requireReadable();
    const key = buildRunReservationKey(req);
    const existing = doc.reservations.find((entry) => entry.key === key);
    if (existing) {
      return { reserved: false, existingRunId: existing.runId, reservationKey: key };
    }
    const record: RunReservationRecord = decodeRunReservationRecord({
      key,
      runId: req.runId,
      taskId: req.taskId,
      executionGeneration: req.executionGeneration,
      appointmentAt: new Date(req.appointmentAt).toISOString(),
      kind: req.kind,
      reservedAt: new Date(req.reservedAt).toISOString(),
    });
    const nextReservations = [...doc.reservations, record].slice(-2000);
    persist({ ...doc, reservations: nextReservations });
    return { reserved: true, runId: record.runId, reservationKey: key };
  }

  function hasReservation(key: string): boolean {
    requireReadable();
    return doc.reservations.some((entry) => entry.key === key);
  }

  function getReservations(): RunReservationRecord[] {
    requireReadable();
    return structuredClone(doc.reservations);
  }

  return {
    load,
    requireReadable,
    getRows,
    getActiveTasks,
    getStagedRows,
    findRowByTaskId,
    hasActiveRow,
    findRowByTransaction,
    stageRow,
    activateRow,
    rollbackStaged,
    updateRowTask,
    invalidateGrantsByOwner,
    invalidateGrantByTaskId,
    deleteRow,
    deleteRowsByOwner,
    reserveRun,
    hasReservation,
    getReservations,
  };
}

export type WorkspaceAutoStore = ReturnType<typeof createWorkspaceAutoStore>;
