import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeExecutionSpecFingerprint, computeReviewedExecutionFingerprint } from "./execution-spec";
import { createSchedulerStore } from "./scheduler-store";
import {
  WORKSPACE_AUTO_STORE_VERSION,
  createWorkspaceAutoStore,
  decodeWorkspaceAutoGrant,
  decodeWorkspaceAutoStoreDocument,
} from "./workspace-auto-store";
import type { WorkspaceAutoGrant, WorkspaceAutoTaskRow } from "../../platform/schedule/schedule-types";

describe("workspace-auto grant codec and durable store (G58)", () => {
  let workdir: string;
  let now: Date;
  let counter: number;

  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), "ff-wa-store-"));
    now = new Date("2032-03-10T10:00:00.000Z");
    counter = 1;
  });

  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true });
  });

  function validGrant(overrides: Record<string, unknown> = {}): WorkspaceAutoGrant {
    return {
      grantId: "grant-1",
      generation: 1,
      issuedAt: "2032-03-10T10:00:00.000Z",
      tier: "workspace-auto",
      state: "active",
      workspaceCanonicalPath: "E:/Workspaces/Project",
      workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
      policyVersion: "workspace-auto-v1",
      reviewedExecutionFingerprint: "a".repeat(64),
      pluginId: "dev.firefly.alpha",
      pluginInstallationId: "install-uuid-1",
      grantedPermissionsDigest: "b".repeat(64),
      ...overrides,
    } as WorkspaceAutoGrant;
  }

  function validRow(overrides: Record<string, unknown> = {}): WorkspaceAutoTaskRow {
    const task = {
      id: "wa-task-1",
      title: "Workspace task",
      prompt: "Inspect repo",
      enabled: false as const,
      schedule: { kind: "interval" as const, every: 30, unit: "minutes" as const },
      nextFireAt: "2032-03-10T10:30:00.000Z",
      toolMode: "allow-list" as const,
      allowedToolIds: ["read_file"],
      createdAt: "2032-03-10T10:00:00.000Z",
      updatedAt: "2032-03-10T10:00:00.000Z",
      ownerPluginId: "dev.firefly.alpha",
      pluginUserEnabled: true,
      mode: "work" as const,
      approvalFingerprint: computeExecutionSpecFingerprint({
        schedule: { kind: "interval", every: 30, unit: "minutes" },
        prompt: "Inspect repo",
        mode: "work",
        allowedToolIds: ["read_file"],
      }),
      executionGeneration: "gen-1",
    };
    return {
      task,
      grant: validGrant(),
      staged: false,
      ...overrides,
    } as WorkspaceAutoTaskRow;
  }

  it("computes stable versioned reviewed execution fingerprints", () => {
    const execution = {
      schedule: { kind: "interval" as const, every: 30, unit: "minutes" as const },
      prompt: "Inspect",
      mode: "work" as const,
      allowedToolIds: ["write_file", "read_file", "read_file"],
    };
    const fp1 = computeReviewedExecutionFingerprint({
      ownerPluginId: "dev.firefly.alpha",
      actionType: "run",
      execution,
      requiredRisks: ["fs-write", "fs-read"],
    });
    const fp2 = computeReviewedExecutionFingerprint({
      ownerPluginId: "dev.firefly.alpha",
      actionType: "run",
      execution: { ...execution, allowedToolIds: ["read_file", "write_file"] },
      requiredRisks: ["fs-read", "fs-write", "fs-read"],
    });
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(
      computeReviewedExecutionFingerprint({
        ownerPluginId: "dev.firefly.alpha",
        actionType: "run",
        execution,
        requiredRisks: ["shell"],
      }),
    ).not.toBe(fp1);
  });

  const invalidGrantCases = [
    { name: "missing grantId", mutate: (g: Record<string, unknown>) => { delete g.grantId; } },
    { name: "missing generation", mutate: (g: Record<string, unknown>) => { delete g.generation; } },
    { name: "zero generation", mutate: (g: Record<string, unknown>) => { g.generation = 0; } },
    { name: "fractional generation", mutate: (g: Record<string, unknown>) => { g.generation = 1.5; } },
    { name: "invalid issuedAt", mutate: (g: Record<string, unknown>) => { g.issuedAt = "not-a-date"; } },
    { name: "wrong tier", mutate: (g: Record<string, unknown>) => { g.tier = "full"; } },
    { name: "unknown state", mutate: (g: Record<string, unknown>) => { g.state = "pending"; } },
    { name: "missing workspaceRootIdentity (legacy format)", mutate: (g: Record<string, unknown>) => { delete g.workspaceRootIdentity; } },
    { name: "short workspaceRootIdentity.deviceId", mutate: (g: Record<string, unknown>) => { g.workspaceRootIdentity = { deviceId: "1234", fileId: "2".repeat(32) }; } },
    { name: "uppercase workspaceRootIdentity.fileId", mutate: (g: Record<string, unknown>) => { g.workspaceRootIdentity = { deviceId: "1".repeat(32), fileId: "A".repeat(32) }; } },
    { name: "extra field on workspaceRootIdentity", mutate: (g: Record<string, unknown>) => { g.workspaceRootIdentity = { deviceId: "1".repeat(32), fileId: "2".repeat(32), extra: 1 }; } },
    { name: "missing policyVersion (legacy format)", mutate: (g: Record<string, unknown>) => { delete g.policyVersion; } },
    { name: "empty policyVersion", mutate: (g: Record<string, unknown>) => { g.policyVersion = "   "; } },
    { name: "short fingerprint", mutate: (g: Record<string, unknown>) => { g.reviewedExecutionFingerprint = "abc"; } },
    { name: "missing pluginId (legacy format)", mutate: (g: Record<string, unknown>) => { delete g.pluginId; } },
    { name: "missing pluginInstallationId (legacy format)", mutate: (g: Record<string, unknown>) => { delete g.pluginInstallationId; } },
    { name: "missing grantedPermissionsDigest (legacy format)", mutate: (g: Record<string, unknown>) => { delete g.grantedPermissionsDigest; } },
    { name: "short grantedPermissionsDigest", mutate: (g: Record<string, unknown>) => { g.grantedPermissionsDigest = "deadbeef"; } },
    { name: "extra expiresAt field", mutate: (g: Record<string, unknown>) => { g.expiresAt = "2033-01-01T00:00:00.000Z"; } },
    { name: "extra maxRuns field", mutate: (g: Record<string, unknown>) => { g.maxRuns = 5; } },
    { name: "extra unknown field", mutate: (g: Record<string, unknown>) => { g.unexpected = true; } },
  ];

  it.each(invalidGrantCases)("strictly rejects invalid grant: $name", ({ mutate }) => {
    const candidate = validGrant() as unknown as Record<string, unknown>;
    mutate(candidate);
    expect(() => decodeWorkspaceAutoGrant(candidate)).toThrow(/INVALID_WORKSPACE_AUTO_STORE/);
  });

  const invalidDocumentCases = [
    { name: "wrong version 2", doc: () => ({ version: 2, rows: [], reservations: [] }) },
    { name: "version 0", doc: () => ({ version: 0, rows: [], reservations: [] }) },
    { name: "string version", doc: () => ({ version: "1", rows: [], reservations: [] }) },
    { name: "missing reservations", doc: () => ({ version: 1, rows: [] }) },
    { name: "extra top-level field", doc: () => ({ version: 1, rows: [], reservations: [], extra: 1 }) },
    {
      name: "extra field on row",
      doc: () => ({ version: WORKSPACE_AUTO_STORE_VERSION, rows: [validRow({ rogue: 1 })], reservations: [] }),
    },
    {
      name: "staged row marked active",
      doc: () => ({
        version: WORKSPACE_AUTO_STORE_VERSION,
        rows: [validRow({ staged: true, transactionId: "tx-1" })],
        reservations: [],
      }),
    },
    {
      name: "missing reservation field",
      doc: () => ({
        version: WORKSPACE_AUTO_STORE_VERSION,
        rows: [],
        reservations: [{ key: "k", runId: "r" }],
      }),
    },
  ];

  it.each(invalidDocumentCases)("strictly rejects invalid document: $name", ({ doc }) => {
    expect(() => decodeWorkspaceAutoStoreDocument(doc())).toThrow(/INVALID_WORKSPACE_AUTO_STORE/);
  });

  it("restores the replaced active row on rollback, survives reload, and drops it on activation", () => {
    const file = join(workdir, "scheduled-tasks-workspace-auto.json");
    const original = validRow();
    const staged = validRow({
      staged: true,
      transactionId: "tx-1",
      grant: validGrant({ grantId: "grant-2", generation: 2, state: "paused_for_review" }),
      task: { ...original.task, title: "Edited", pluginUserEnabled: false },
    });
    // An active row only reaches the file through activation; seed it directly.
    writeFileSync(file, JSON.stringify({ version: WORKSPACE_AUTO_STORE_VERSION, rows: [original], reservations: [] }));
    const seeded = createWorkspaceAutoStore(file);
    seeded.load();
    seeded.stageRow(staged);

    const reloaded = createWorkspaceAutoStore(file);
    reloaded.load();
    expect(reloaded.getRows()).toEqual([{ ...staged, previousRow: original }]);
    expect(reloaded.rollbackStaged("tx-1")).toBe(true);
    expect(reloaded.getRows()).toEqual([original]);

    reloaded.stageRow(staged);
    const activated = reloaded.activateRow(original.task.id, "tx-1", null);
    expect(activated).not.toHaveProperty("previousRow");
    expect(reloaded.getRows()).toEqual([activated]);
  });

  it("reserves one run ID per generation and UTC instant across store reloads and blocks duplicates", () => {
    const open = () => {
      const store = createSchedulerStore({
        tasksFile: join(workdir, "scheduled-tasks.json"),
        historyFile: join(workdir, "scheduled-tasks-history.jsonl"),
        now: () => now,
        id: () => `id-${counter++}`,
      });
      store.load();
      return store;
    };

    const store1 = open();
    const first = store1.reserveRun({
      taskId: "wa-task-1",
      taskTitle: "Workspace task",
      executionGeneration: "gen-1",
      appointmentAt: "2032-03-10T10:30:00.000Z",
      kind: "scheduled",
      effectiveToolIds: ["read_file"],
      grantId: "grant-1",
      grantGeneration: 1,
    });
    expect(first).toEqual({
      reserved: true,
      runId: "id-1",
      reservationKey: "scheduled:wa-task-1:gen-1:2032-03-10T10:30:00.000Z",
    });

    const historyBefore = store1.getHistory("wa-task-1");
    expect(historyBefore).toHaveLength(1);
    expect(historyBefore[0]).toMatchObject({
      id: "id-1",
      status: "running",
      executionGeneration: "gen-1",
      appointmentAt: "2032-03-10T10:30:00.000Z",
      grantId: "grant-1",
      grantGeneration: 1,
    });

    // Reload store and attempt same UTC instant written with timezone offset +08:00.
    const store2 = open();
    const duplicate = store2.reserveRun({
      taskId: "wa-task-1",
      taskTitle: "Workspace task",
      executionGeneration: "gen-1",
      appointmentAt: "2032-03-10T18:30:00+08:00",
      kind: "scheduled",
      effectiveToolIds: ["read_file"],
    });
    expect(duplicate).toEqual({
      reserved: false,
      existingRunId: "id-1",
      reservationKey: "scheduled:wa-task-1:gen-1:2032-03-10T10:30:00.000Z",
    });
    expect(store2.getHistory("wa-task-1")).toHaveLength(1);

    // Next generation for same timestamp gets a fresh reservation.
    const nextGen = store2.reserveRun({
      taskId: "wa-task-1",
      taskTitle: "Workspace task",
      executionGeneration: "gen-2",
      appointmentAt: "2032-03-10T10:30:00.000Z",
      kind: "scheduled",
      effectiveToolIds: ["read_file"],
    });
    expect(nextGen.reserved).toBe(true);
  });

  it("blocks execution reservation if history file is unavailable", () => {
    const historyFile = join(workdir, "scheduled-tasks-history.jsonl");
    writeFileSync(historyFile, "{corrupt-jsonl");
    const store = createSchedulerStore({
      tasksFile: join(workdir, "scheduled-tasks.json"),
      historyFile,
      now: () => now,
      id: () => `id-${counter++}`,
    });
    store.load();

    expect(() => store.reserveRun({
      taskId: "wa-task-1",
      taskTitle: "Workspace task",
      executionGeneration: "gen-1",
      appointmentAt: "2032-03-10T10:30:00.000Z",
      kind: "scheduled",
      effectiveToolIds: ["read_file"],
    })).toThrow("SCHEDULER_HISTORY_UNAVAILABLE");

    const waStore = createWorkspaceAutoStore(join(workdir, "scheduled-tasks-workspace-auto.json"));
    waStore.load();
    expect(waStore.getReservations()).toEqual([]);
  });

  it("downgrade read: legacy scheduled-tasks.json decoder yields zero runnable workspace-auto tasks", () => {
    const tasksFile = join(workdir, "scheduled-tasks.json");
    const waFile = join(workdir, "scheduled-tasks-workspace-auto.json");
    const store = createSchedulerStore({
      tasksFile,
      historyFile: join(workdir, "scheduled-tasks-history.jsonl"),
      workspaceAutoFile: waFile,
      now: () => now,
      id: () => `id-${counter++}`,
    });
    store.load();

    const row = validRow();
    store.stageWorkspaceAutoTask({
      ...row,
      task: { ...row.task, pluginUserEnabled: false, nextFireAt: null },
      grant: { ...row.grant, state: "paused_for_review" },
      staged: true,
      transactionId: "tx-downgrade",
    });
    store.activateWorkspaceAutoTask("wa-task-1", "tx-downgrade", "2032-03-10T10:30:00.000Z");

    // Creating a workspace-auto row never creates a runnable entry in scheduled-tasks.json.
    expect(existsSync(tasksFile)).toBe(false);

    // Simulate an older build reading only legacy scheduled-tasks.json (isolated from workspace-auto file).
    const legacyDir = mkdtempSync(join(tmpdir(), "ff-wa-downgrade-"));
    try {
      const legacyTasksFile = join(legacyDir, "scheduled-tasks.json");
      writeFileSync(legacyTasksFile, existsSync(tasksFile) ? readFileSync(tasksFile, "utf8") : JSON.stringify({ tasks: [] }));
      const legacyOnlyStore = createSchedulerStore({
        tasksFile: legacyTasksFile,
        historyFile: join(legacyDir, "scheduled-tasks-history.jsonl"),
        now: () => now,
        id: () => "legacy",
      });
      legacyOnlyStore.load();
      expect(legacyOnlyStore.getTasks().filter((t) => t.pluginUserEnabled)).toEqual([]);

      // Also verify that even if a future row with workspace-auto markers is written into scheduled-tasks.json,
      // the legacy job decoder rejects it.
      writeFileSync(legacyTasksFile, JSON.stringify({
        tasks: [{ ...row.task, tier: "workspace-auto", grant: row.grant, staged: false }],
      }));
      legacyOnlyStore.load();
      expect(legacyOnlyStore.getTasks()).toEqual([]);
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
