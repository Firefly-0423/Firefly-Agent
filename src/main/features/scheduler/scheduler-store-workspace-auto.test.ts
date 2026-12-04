import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSchedulerStore } from "./scheduler-store";
import { computeExecutionSpecFingerprint } from "./execution-spec";
import type { ScheduledTaskPatch, WorkspaceAutoTaskRow } from "../../platform/schedule/schedule-types";

// Workspace-auto grants: an execution edit must invalidate consent before the new spec can run.
let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ff-schedule-wa-")); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function open() {
  let n = 0;
  const store = createSchedulerStore({ tasksFile: join(directory, "tasks.json"), historyFile: join(directory, "history.jsonl"),
    now: () => new Date("2026-10-21T06:00:00Z"), id: () => `id-${++n}` });
  store.load();
  return store;
}
function activeWorkspaceAutoStore() {
  const store = open();
  const schedule = { kind: "interval" as const, every: 30, unit: "minutes" as const };
  const row: WorkspaceAutoTaskRow = {
    task: { id: "wa-1", title: "WA", prompt: "Inspect", enabled: false, schedule, nextFireAt: null, toolMode: "allow-list",
      allowedToolIds: ["read_file"], createdAt: "2026-10-21T06:00:00.000Z", updatedAt: "2026-10-21T06:00:00.000Z",
      ownerPluginId: "dev.firefly.alpha", pluginUserEnabled: false, mode: "work",
      approvalFingerprint: computeExecutionSpecFingerprint({ schedule, prompt: "Inspect", mode: "work", allowedToolIds: ["read_file"] }),
      executionGeneration: "gen-1" },
    grant: { grantId: "g1", generation: 1, issuedAt: "2026-10-21T06:00:00.000Z", tier: "workspace-auto", state: "paused_for_review",
      workspaceCanonicalPath: "E:/Workspaces/Project", workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
      policyVersion: "workspace-auto-v1", reviewedExecutionFingerprint: "a".repeat(64),
      pluginId: "dev.firefly.alpha", pluginInstallationId: "install-1", grantedPermissionsDigest: "b".repeat(64) },
    staged: true, transactionId: "tx-1",
  };
  store.stageWorkspaceAutoTask(row);
  store.activateWorkspaceAutoTask("wa-1", "tx-1", "2026-10-21T06:30:00.000Z");
  return store;
}

it.each<[string, ScheduledTaskPatch, boolean]>([
  ["title only", { title: "Renamed" }, false],
  ["prompt", { prompt: "Inspect more" }, true],
  ["mode", { mode: "code" }, true],
  ["schedule interval", { schedule: { kind: "interval", every: 60, unit: "minutes" } }, true],
  ["schedule timezone", { schedule: { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" } }, true],
  ["tool list", { allowedToolIds: ["read_file", "write_file"] }, true],
])("workspace-auto update (%s) invalidates grant: %s", (_name, patch, invalidates) => {
  const store = activeWorkspaceAutoStore();
  const updated = store.updateTask("wa-1", patch);
  const row = store.findWorkspaceAutoByTaskId("wa-1")!;
  if (invalidates) {
    expect(row.grant).toEqual({ grantId: "g1", generation: 1, issuedAt: "2026-10-21T06:00:00.000Z", tier: "workspace-auto",
      state: "revoked", invalidatedReason: "unattended_grant_invalidated",
      workspaceCanonicalPath: "E:/Workspaces/Project", workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
      policyVersion: "workspace-auto-v1", reviewedExecutionFingerprint: "a".repeat(64),
      pluginId: "dev.firefly.alpha", pluginInstallationId: "install-1", grantedPermissionsDigest: "b".repeat(64) });
    expect(row.task.pluginUserEnabled).toBe(false);
    expect(row.task.executionGeneration).not.toBe("gen-1");
    expect(updated.pluginUserEnabled).toBe(false);
  } else {
    expect(row.grant.state).toBe("active");
    expect(row.grant).not.toHaveProperty("invalidatedReason");
    expect(row.task.pluginUserEnabled).toBe(true);
    expect(row.task.executionGeneration).toBe("gen-1");
    expect(row.task.title).toBe("Renamed");
  }
  expect(store.getTasks().map(t => t.id)).toEqual(["wa-1"]);
});

it("keeps an invalidated workspace-auto grant revoked and the task disabled after the spec is edited back", () => {
  const store = activeWorkspaceAutoStore();
  store.updateTask("wa-1", { prompt: "Inspect more" });
  const generation = store.findWorkspaceAutoByTaskId("wa-1")!.task.executionGeneration;
  store.updateTask("wa-1", { prompt: "Inspect", pluginUserEnabled: true });
  const row = store.findWorkspaceAutoByTaskId("wa-1")!;
  expect(row.grant.state).toBe("revoked");
  expect(row.grant.invalidatedReason).toBe("unattended_grant_invalidated");
  expect(row.task.pluginUserEnabled).toBe(false);
  expect(row.task.prompt).toBe("Inspect");
  expect(row.task.executionGeneration).not.toBe(generation);
});

it("sums legacy and workspace-auto rows removed by owner", () => {
  const store = activeWorkspaceAutoStore();
  store.addTask({ title: "L1", prompt: "p", schedule: { kind: "daily", timeOfDay: "10:00" }, ownerPluginId: "dev.firefly.alpha" });
  store.addTask({ title: "L2", prompt: "p", schedule: { kind: "daily", timeOfDay: "10:00" }, ownerPluginId: "dev.firefly.alpha" });
  store.addTask({ title: "Other", prompt: "p", schedule: { kind: "daily", timeOfDay: "10:00" }, ownerPluginId: "dev.firefly.other" });
  expect(store.deleteTasksByOwner("dev.firefly.alpha")).toBe(3);
  expect(store.getTasks().map(t => t.title)).toEqual(["Other"]);
  expect(store.findWorkspaceAutoByTaskId("wa-1")).toBeUndefined();
});
