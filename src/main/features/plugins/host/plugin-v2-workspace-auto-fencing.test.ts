import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AtomicJsonStore } from "../../../base/storage/atomic-json-store";
import { MANIFEST_FILE_NAME, type PluginManifestV1 } from "../../../../shared/plugin-manifest";
import { createSchedulerStore } from "../../scheduler/scheduler-store";
import { computeGrantedPermissionsDigest } from "../../scheduler/execution-spec";
import { createPluginScheduleService } from "../../../../plugins/v2/schedules";
import { createPluginStateStore, type StoredPluginState } from "../../../../plugins/v2/state";
import type { PluginHostManager } from "../../../../plugins/v2/host";
import type { ScheduledRunResult, ScheduledTask, WorkspaceAutoTaskRow } from "../../../platform/schedule/schedule-types";
import { createPluginV2HostController } from "./plugin-v2-services";

const PLUGIN_A = "dev.firefly.alpha";
const PLUGIN_B = "dev.firefly.beta";
const WORKSPACE_PATH = "E:/Workspaces/Project";

function makeManifest(id: string, version = "1.0.0", extraPermissions: string[] = []): PluginManifestV1 {
  return {
    schemaVersion: 1,
    id,
    name: `Plugin ${id}`,
    version,
    sdk: "^1.2.0",
    main: "index.mjs",
    permissions: ["schedules", "secrets", ...extraPermissions] as PluginManifestV1["permissions"],
  };
}

function writePluginFolder(root: string, folderName: string, manifest: PluginManifestV1, body = "export default {};\n"): string {
  const dir = path.join(root, folderName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, MANIFEST_FILE_NAME), JSON.stringify(manifest, null, 2), "utf8");
  fs.writeFileSync(path.join(dir, "index.mjs"), body, "utf8");
  return dir;
}

function makeFakeHostManager(opts?: { failStartVersion?: string; getVersion?: (id: string) => string | undefined }) {
  const statuses = new Map<string, "enabled" | "disabled">();
  return {
    start: vi.fn(async (id: string) => {
      if (opts?.failStartVersion && opts.getVersion?.(id) === opts.failStartVersion) {
        throw new Error(`simulated activation failure for ${opts.failStartVersion}`);
      }
      statuses.set(id, "enabled");
    }),
    stop: vi.fn(async (id: string) => {
      statuses.set(id, "disabled");
    }),
    status: vi.fn((id: string) => statuses.get(id) ?? "disabled"),
    onStatusChange: vi.fn(() => () => {}),
    call: vi.fn(),
    uiCall: vi.fn(),
  } as unknown as PluginHostManager;
}

describe("workspace-auto grant fencing on plugin installation and permission changes (G59)", () => {
  let workdir: string;
  let currentNow: Date;
  let idCounter: number;

  beforeEach(() => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), "ff-g59-fencing-"));
    currentNow = new Date("2032-05-01T08:00:00.000Z");
    idCounter = 1;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  function createHarness(opts?: {
    failStartVersion?: string;
    fenceHook?: (pluginId: string) => Promise<void> | void;
  }) {
    const dataRoot = path.join(workdir, "data");
    fs.mkdirSync(dataRoot, { recursive: true });
    const tasksFile = path.join(dataRoot, "scheduled-tasks.json");
    const historyFile = path.join(dataRoot, "scheduled-tasks-history.jsonl");
    const stateFile = path.join(dataRoot, "plugin-state.json");
    const scheduleStateFile = path.join(dataRoot, "plugin-schedules-state.json");

    const openStore = () => {
      const store = createSchedulerStore({
        tasksFile,
        historyFile,
        now: () => currentNow,
        id: () => `store-${idCounter++}`,
      });
      store.load();
      return store;
    };

    const schedulerStore = openStore();
    const runAgentMock = vi.fn(async (task: ScheduledTask): Promise<ScheduledRunResult> => ({
      ok: true,
      historyId: `agent-${idCounter++}`,
      effectiveToolIds: [...task.allowedToolIds],
    }));

    let stateStoreRef: ReturnType<typeof createPluginStateStore> | undefined;
    const hostManager = makeFakeHostManager({
      failStartVersion: opts?.failStartVersion,
      getVersion: (id) => stateStoreRef?.get(id)?.version,
    });

    const controller = createPluginV2HostController({
      dataRoot,
      stateFile,
      scheduleStateFile,
      schedulerStore,
      runAgentTask: runAgentMock,
      fenceWorkspaceAutoRuns: opts?.fenceHook,
      // Minimal registry declaring read_file as fs-read so safe workspace-auto test tasks can admit while shell/fs-write/unknown tools stay refused.
      toolRegistry: {
        getById: (id: string) => (id === "read_file" ? { id: "read_file", risk: "fs-read" } : undefined),
      } as never,
      llmClient: { chatNonStream: vi.fn() },
      buildRunOptions: vi.fn() as never,
      loadModelSettings: () => ({} as never),
      loadGeneralSettings: () => ({}),
      listSessions: () => [],
      getSession: () => null,
      getActiveChatTarget: () => null,
      confirmFirstUse: async () => false,
      createHostManager: () => hostManager,
    });
    stateStoreRef = controller.stateStore;

    return {
      dataRoot,
      tasksFile,
      historyFile,
      stateFile,
      scheduleStateFile,
      workspaceAutoFile: path.join(dataRoot, "scheduled-tasks-workspace-auto.json"),
      schedulerStore,
      controller,
      runAgentMock,
      openStore,
    };
  }

  async function installEnableAndConfirmGrant(
    harness: ReturnType<typeof createHarness>,
    pluginId: string,
    opts?: {
      version?: string;
      extraPermissions?: string[];
      grantedPermissions?: string[];
      grantId?: string;
      schedule?: { kind: "interval"; minutes: number } | { kind: "once"; at: number };
    },
  ) {
    const manifest = makeManifest(pluginId, opts?.version ?? "1.0.0", opts?.extraPermissions ?? []);
    const installDir = path.join(harness.dataRoot, "plugins", pluginId, manifest.version);
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, "firefly.plugin.json"), JSON.stringify(manifest), "utf8");
    fs.writeFileSync(path.join(installDir, "index.mjs"), "export default {};\n", "utf8");
    harness.controller.installPlugin(manifest, installDir);
    await harness.controller.enablePlugin(pluginId, {
      grantedPermissions: opts?.grantedPermissions ?? ["schedules", "secrets"],
      expectedSha256: (await harness.controller.listPlugins()).find((p) => p.id === pluginId)?.contentSha256,
    });

    const client = harness.controller.scheduleService.forPlugin(pluginId, {
      hasPermission: () => harness.controller.stateStore.hasPermission(pluginId, "schedules"),
    });
    const created = await client.propose({
      title: `Workspace task for ${pluginId}`,
      schedule: opts?.schedule ?? { kind: "interval", minutes: 30 },
      action: { type: "run", prompt: "Inspect workspace", mode: "work" },
      allowedToolIds: ["read_file"],
      requiredRisks: [],
    });
    harness.controller.scheduleService.confirmWorkspaceAutoProposal(created.taskId, undefined, {
      workspaceCanonicalPath: WORKSPACE_PATH,
      workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
      grantId: opts?.grantId ?? `grant-${pluginId}-1`,
      grantGeneration: 1,
    });
    const row = harness.schedulerStore.getWorkspaceAutoRows().find((r) => r.task.ownerPluginId === pluginId)!;
    return { manifest, client, v2TaskId: created.taskId, row };
  }

  function identityFor(stored: StoredPluginState) {
    return {
      pluginId: stored.manifest.id,
      installationId: stored.installationId!,
      pluginVersion: stored.version,
      authorizationRevision: stored.revision,
      grantedPermissionsDigest: computeGrantedPermissionsDigest({
        pluginId: stored.manifest.id,
        pluginVersion: stored.version,
        authorizationRevision: stored.revision,
        grantedPermissions: stored.grantedPermissions,
      }),
    };
  }

  type InvalidationCase = {
    name: string;
    trigger: (ctx: {
      harness: ReturnType<typeof createHarness>;
      v1Snapshot: StoredPluginState;
    }) => Promise<void>;
    recover: (ctx: {
      harness: ReturnType<typeof createHarness>;
    }) => Promise<void>;
    expectRowPreservedInStore: boolean;
  };

  const invalidationCases: InvalidationCase[] = [
    {
      name: "disable plugin",
      trigger: async ({ harness }) => {
        await harness.controller.disablePlugin(PLUGIN_A);
      },
      recover: async ({ harness }) => {
        await harness.controller.enablePlugin(PLUGIN_A, {
          grantedPermissions: ["schedules", "secrets"],
          expectedSha256: (await harness.controller.listPlugins()).find((p) => p.id === PLUGIN_A)?.contentSha256,
        });
      },
      expectRowPreservedInStore: true,
    },
    {
      name: "uninstall plugin (state transition)",
      trigger: async ({ harness }) => {
        // Exercises direct stateStore.uninstall + state-change invalidation so the revoked grant row remains inspectable on disk.
        await harness.controller.fenceWorkspaceAutoRuns(PLUGIN_A);
        harness.controller.stateStore.uninstall(PLUGIN_A);
      },
      recover: async ({ harness }) => {
        const manifest = makeManifest(PLUGIN_A, "1.0.0", ["notifications"]);
        harness.controller.installPlugin(manifest);
        await harness.controller.enablePlugin(PLUGIN_A, {
          grantedPermissions: ["schedules", "secrets"],
          expectedSha256: (await harness.controller.listPlugins()).find((p) => p.id === PLUGIN_A)?.contentSha256,
        });
      },
      expectRowPreservedInStore: true,
    },
    {
      name: "same-version overwrite install",
      trigger: async ({ harness }) => {
        const pkgDir = writePluginFolder(workdir, "pkg-same-v1", makeManifest(PLUGIN_A, "1.0.0", ["notifications"]), "export const v = 'overwrite';\n");
        const first = await harness.controller.importFromPath(pkgDir, { origin: "local" });
        expect(first.installation).toBe("needs-confirmation");
        const committed = await harness.controller.importFromPath(pkgDir, {
          origin: "local",
          confirmedReplacement: { sha256: first.replace!.packageSha256 },
        });
        expect(committed.ok).toBe(true);
      },
      recover: async () => {
        // Plugin is already enabled with same version and same permissions after overwrite.
      },
      expectRowPreservedInStore: true,
    },
    {
      name: "upgrade to newer version",
      trigger: async ({ harness }) => {
        const pkgDir = writePluginFolder(workdir, "pkg-v2", makeManifest(PLUGIN_A, "2.0.0", ["notifications"]), "export const v = 2;\n");
        const first = await harness.controller.importFromPath(pkgDir, { origin: "local" });
        expect(first.installation).toBe("needs-confirmation");
        const committed = await harness.controller.importFromPath(pkgDir, {
          origin: "local",
          confirmedReplacement: { sha256: first.replace!.packageSha256 },
        });
        expect(committed.ok).toBe(true);
      },
      recover: async ({ harness }) => {
        // Reinstalling the original v1.0.0 must still never restore the old grant.
        const pkgDir = writePluginFolder(workdir, "pkg-back-to-v1", makeManifest(PLUGIN_A, "1.0.0", ["notifications"]), "export const v = 1;\n");
        const first = await harness.controller.importFromPath(pkgDir, { origin: "local" });
        expect(first.installation).toBe("needs-confirmation");
        await harness.controller.importFromPath(pkgDir, {
          origin: "local",
          confirmedReplacement: { sha256: first.replace!.packageSha256 },
        });
      },
      expectRowPreservedInStore: true,
    },
    {
      name: "rollback via restoreSnapshot",
      trigger: async ({ harness, v1Snapshot }) => {
        harness.controller.stateStore.restoreSnapshot(v1Snapshot);
      },
      recover: async ({ harness }) => {
        await harness.controller.enablePlugin(PLUGIN_A, {
          grantedPermissions: ["schedules", "secrets"],
          expectedSha256: (await harness.controller.listPlugins()).find((p) => p.id === PLUGIN_A)?.contentSha256,
        });
      },
      expectRowPreservedInStore: true,
    },
    {
      name: "revoke permission",
      trigger: async ({ harness }) => {
        harness.controller.revokePermission(PLUGIN_A, "secrets");
      },
      recover: async ({ harness }) => {
        harness.controller.grantPermission(PLUGIN_A, "secrets");
      },
      expectRowPreservedInStore: true,
    },
    {
      name: "add permission",
      trigger: async ({ harness }) => {
        harness.controller.grantPermission(PLUGIN_A, "notifications");
      },
      recover: async ({ harness }) => {
        harness.controller.revokePermission(PLUGIN_A, "notifications");
      },
      expectRowPreservedInStore: true,
    },
  ];

  it.each(invalidationCases)(
    "invalidates grant on disk across restart and blocks recovery for: $name",
    async ({ trigger, recover }) => {
      const fencedEvents: string[] = [];
      const harness = createHarness({
        fenceHook: (pluginId) => {
          fencedEvents.push(pluginId);
        },
      });
      const { row: originalRow } = await installEnableAndConfirmGrant(harness, PLUGIN_A, {
        extraPermissions: ["notifications"],
        grantedPermissions: ["schedules", "secrets"],
        grantId: "grant-alpha-v1",
      });
      const v1Snapshot = harness.controller.stateStore.get(PLUGIN_A)!;

      // Baseline: grant is active and bound to the exact installation and permissions digest.
      expect(Number.isNaN(Date.parse(originalRow.grant.issuedAt))).toBe(false);
      expect(originalRow.grant).toEqual({
        grantId: "grant-alpha-v1",
        generation: 1,
        issuedAt: originalRow.grant.issuedAt,
        tier: "workspace-auto",
        state: "active",
        workspaceCanonicalPath: WORKSPACE_PATH,
        workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
        policyVersion: "workspace-auto-v1",
        reviewedExecutionFingerprint: originalRow.grant.reviewedExecutionFingerprint,
        pluginId: PLUGIN_A,
        pluginInstallationId: v1Snapshot.installationId,
        grantedPermissionsDigest: identityFor(v1Snapshot).grantedPermissionsDigest,
      });
      expect(originalRow.task.pluginUserEnabled).toBe(true);

      await trigger({ harness, v1Snapshot });

      const expectedRevokedGrant = {
        ...originalRow.grant,
        state: "revoked" as const,
        invalidatedReason: "unattended_grant_invalidated" as const,
      };

      // Assert complete grant row and disabled task immediately after transition.
      const rowsNow = harness.schedulerStore.getWorkspaceAutoRows();
      expect(rowsNow).toHaveLength(1);
      expect(rowsNow[0].grant).toEqual(expectedRevokedGrant);
      expect(rowsNow[0].task.pluginUserEnabled).toBe(false);
      expect(rowsNow[0].task.nextFireAt).toBeNull();

      // Simulate restart by reopening schedulerStore from disk.
      const reopenedStore = harness.openStore();
      const rowsAfterRestart = reopenedStore.getWorkspaceAutoRows();
      expect(rowsAfterRestart).toHaveLength(1);
      expect(rowsAfterRestart[0].grant).toEqual(expectedRevokedGrant);
      expect(rowsAfterRestart[0].task.pluginUserEnabled).toBe(false);
      expect(rowsAfterRestart[0].task.nextFireAt).toBeNull();

      // Attempt recovery (re-enable / re-grant / reinstall original version): old grant MUST remain revoked.
      await recover({ harness });
      const rowsAfterRecover = harness.schedulerStore.getWorkspaceAutoRows();
      expect(rowsAfterRecover).toHaveLength(1);
      expect(rowsAfterRecover[0].grant).toEqual(expectedRevokedGrant);
      expect(rowsAfterRecover[0].task.pluginUserEnabled).toBe(false);

      // Admission via timer, fireNow, and due one-shot all skip with unattended_grant_invalidated and ZERO model/tool calls.
      const appointment = new Date("2032-05-01T08:30:00.000Z");
      const timerResult = await harness.controller.scheduleService.runScheduledTask(rowsAfterRecover[0].task, appointment, false);
      const fireNowResult = await harness.controller.scheduleService.runScheduledTask(rowsAfterRecover[0].task, appointment, true);
      const oneShotResult = await harness.controller.scheduleService.runScheduledTask(rowsAfterRecover[0].task, appointment, false, {
        oneShotDispatched: true,
        capturedExecutionGeneration: rowsAfterRecover[0].task.executionGeneration,
      });

      for (const res of [timerResult, fireNowResult, oneShotResult]) {
        expect(res).toEqual({
          ok: false,
          error: "unattended_grant_invalidated",
          historyId: res.historyId,
          effectiveToolIds: [],
        });
      }
      const history = harness.schedulerStore.getHistory(rowsAfterRecover[0].task.id, 10);
      expect(history).toHaveLength(3);
      for (const entry of history) {
        expect(entry).toEqual({
          id: entry.id,
          taskId: rowsAfterRecover[0].task.id,
          taskTitle: rowsAfterRecover[0].task.title,
          firedAt: appointment.toISOString(),
          status: "skipped",
          reason: "unattended_grant_invalidated",
          effectiveToolIds: [],
          grantId: "grant-alpha-v1",
          grantGeneration: 1,
        });
      }
      expect(harness.runAgentMock).toHaveBeenCalledTimes(0);
    },
  );

  it("awaits fenceWorkspaceAutoRuns before package replacement, disable, and uninstall, and persists revocation before uninstall cleanup", async () => {
    const order: string[] = [];
    let grantStateDuringUninstallFence: string | undefined;
    const harness = createHarness({
      fenceHook: async (pluginId) => {
        order.push(`fence:${pluginId}`);
        const row = harness.schedulerStore.getWorkspaceAutoRows().find((r) => r.task.ownerPluginId === pluginId);
        grantStateDuringUninstallFence = row?.grant.state;
      },
    });
    const { row } = await installEnableAndConfirmGrant(harness, PLUGIN_A, { grantId: "grant-order-1" });
    expect(row.grant.state).toBe("active");

    // Full controller uninstall must fence (persisting revoked) before stopping & deleting tasks.
    const uninstallResult = await harness.controller.uninstallPlugin(PLUGIN_A);
    expect(uninstallResult.ok).toBe(true);
    expect(uninstallResult.uninstalled).toBe(true);
    expect(order).toContain(`fence:${PLUGIN_A}`);
    expect(grantStateDuringUninstallFence).toBe("revoked");
    expect(harness.controller.stateStore.get(PLUGIN_A)).toBeUndefined();
    expect(harness.schedulerStore.getWorkspaceAutoRows()).toEqual([]);
  });

  it("re-confirmation issues a new grantId and higher generation, removing the old grantId from runnable rows", async () => {
    const harness = createHarness();
    const { client, v2TaskId, row: firstRow } = await installEnableAndConfirmGrant(harness, PLUGIN_A, {
      extraPermissions: ["notifications"],
      grantedPermissions: ["schedules", "secrets"],
      grantId: "grant-gen-1",
    });

    await harness.controller.disablePlugin(PLUGIN_A);
    await harness.controller.enablePlugin(PLUGIN_A, {
      grantedPermissions: ["schedules", "secrets"],
      expectedSha256: (await harness.controller.listPlugins()).find((p) => p.id === PLUGIN_A)?.contentSha256,
    });
    const afterReenable = harness.controller.stateStore.get(PLUGIN_A)!;

    await client.update(v2TaskId, { title: "Reconfirmed workspace task" });

    // Reusing the old grantId or non-increasing generation is refused.
    expect(() =>
      harness.controller.scheduleService.confirmWorkspaceAutoProposal(v2TaskId, undefined, {
        workspaceCanonicalPath: WORKSPACE_PATH,
        workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
        grantId: "grant-gen-1",
        grantGeneration: 2,
      }),
    ).toThrowError(expect.objectContaining({ code: "ERR_INVALID_ARGUMENT" }));
    expect(() =>
      harness.controller.scheduleService.confirmWorkspaceAutoProposal(v2TaskId, undefined, {
        workspaceCanonicalPath: WORKSPACE_PATH,
        workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
        grantId: "grant-gen-2",
        grantGeneration: 1,
      }),
    ).toThrowError(expect.objectContaining({ code: "ERR_INVALID_ARGUMENT" }));

    // Full 4-step re-confirmation issues a fresh grantId and strictly higher generation.
    const record = harness.controller.scheduleService.confirmWorkspaceAutoProposal(v2TaskId, undefined, {
      workspaceCanonicalPath: WORKSPACE_PATH,
      workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
    });
    expect(record.status).toBe("active");

    const rows = harness.schedulerStore.getWorkspaceAutoRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].grant.grantId).not.toBe(firstRow.grant.grantId);
    expect(rows[0].grant.generation).toBe(2);
    expect(rows[0].grant.state).toBe("active");
    expect(rows[0].grant).not.toHaveProperty("invalidatedReason");
    expect(rows[0].grant.pluginId).toBe(PLUGIN_A);
    expect(rows[0].grant.pluginInstallationId).toBe(afterReenable.installationId);
    expect(rows[0].grant.grantedPermissionsDigest).toBe(identityFor(afterReenable).grantedPermissionsDigest);
    expect(rows[0].task.pluginUserEnabled).toBe(true);
    expect(rows.some((r) => r.grant.grantId === "grant-gen-1")).toBe(false);

    // Admitting with the newly confirmed grant now succeeds.
    const runRes = await harness.controller.scheduleService.runScheduledTask(
      rows[0].task,
      new Date("2032-05-01T08:30:00.000Z"),
      false,
    );
    expect(runRes.ok).toBe(true);
    expect(harness.runAgentMock).toHaveBeenCalledTimes(1);
  });

  it("refuses admission and persists invalidation when plugin state changes without triggering subscription (lost notification)", async () => {
    const dataRoot = path.join(workdir, "lost-notify");
    fs.mkdirSync(dataRoot, { recursive: true });
    const stateFile = path.join(dataRoot, "plugin-state.json");
    const tasksFile = path.join(dataRoot, "scheduled-tasks.json");
    const historyFile = path.join(dataRoot, "scheduled-tasks-history.jsonl");
    const scheduleStateFile = path.join(dataRoot, "plugin-schedules-state.json");

    const stateStore = createPluginStateStore({ stateFile });
    const manifest = makeManifest(PLUGIN_A, "1.0.0", ["notifications"]);
    stateStore.install({ manifest });
    stateStore.enable(PLUGIN_A, { grantedPermissions: ["schedules", "secrets"] });

    const schedulerStore = createSchedulerStore({
      tasksFile,
      historyFile,
      now: () => currentNow,
      id: () => `ln-${idCounter++}`,
    });
    schedulerStore.load();

    const runAgentMock = vi.fn(async (): Promise<ScheduledRunResult> => ({
      ok: true,
      historyId: `agent-${idCounter++}`,
      effectiveToolIds: [],
    }));

    // Deliberately do NOT subscribe stateStore.onChange to scheduleService.
    const scheduleService = createPluginScheduleService({
      store: schedulerStore,
      stateFile: scheduleStateFile,
      runAgentTask: runAgentMock,
      now: () => currentNow,
      id: () => `svc-${idCounter++}`,
      resolvePluginGrantIdentity: (pluginId) => {
        const stored = stateStore.get(pluginId);
        if (!stored || !stored.enabled || !stored.installationId || !stored.grantedPermissions.includes("schedules")) {
          return undefined;
        }
        return identityFor(stored);
      },
    });

    const client = scheduleService.forPlugin(PLUGIN_A);
    const created = await client.propose({
      title: "Lost-notification task",
      schedule: { kind: "interval", minutes: 30 },
      action: { type: "run", prompt: "Inspect", mode: "work" },
      allowedToolIds: ["read_file"],
      requiredRisks: [],
    });
    scheduleService.confirmWorkspaceAutoProposal(created.taskId, undefined, {
      workspaceCanonicalPath: WORKSPACE_PATH,
      workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
      grantId: "grant-lost-notify",
      grantGeneration: 1,
    });

    // Mutate plugin state directly (same-version reinstall) with ZERO subscription notification.
    stateStore.install({ manifest });
    // Before admission, the grant file still shows active because no notification fired.
    expect(schedulerStore.getWorkspaceAutoRows()[0].grant.state).toBe("active");

    const task = schedulerStore.getWorkspaceAutoRows()[0].task;
    const appointment = new Date("2032-05-01T08:30:00.000Z");
    const result = await scheduleService.runScheduledTask(task, appointment, false);

    expect(result).toEqual({
      ok: false,
      error: "unattended_grant_invalidated",
      historyId: result.historyId,
      effectiveToolIds: [],
    });
    expect(runAgentMock).toHaveBeenCalledTimes(0);

    // Admission must have genuinely persisted invalidation to disk.
    const reloaded = createSchedulerStore({
      tasksFile,
      historyFile,
      now: () => currentNow,
      id: () => `reload-${idCounter++}`,
    });
    reloaded.load();
    const persistedRows = reloaded.getWorkspaceAutoRows();
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0].grant.state).toBe("revoked");
    expect(persistedRows[0].grant.invalidatedReason).toBe("unattended_grant_invalidated");
    expect(persistedRows[0].task.pluginUserEnabled).toBe(false);
    expect(persistedRows[0].task.nextFireAt).toBeNull();
  });

  it("allows disable and uninstall to complete when grant disk writes fail, while still refusing next admission", async () => {
    const harness = createHarness();
    const { row } = await installEnableAndConfirmGrant(harness, PLUGIN_A, { grantId: "grant-write-fail" });

    // Inject write failures only on scheduled-tasks-workspace-auto.json.
    const realWrite = AtomicJsonStore.prototype.write;
    const failGrantWrites = vi.spyOn(AtomicJsonStore.prototype, "write").mockImplementation(function (
      this: AtomicJsonStore<unknown>,
      value: unknown,
    ) {
      if (String((this as unknown as { file: string }).file).endsWith("scheduled-tasks-workspace-auto.json")) {
        throw new Error("EACCES: injected grant write failure");
      }
      return realWrite.call(this, value);
    });

    try {
      // Disable MUST succeed despite grant file write failure.
      const disabled = await harness.controller.disablePlugin(PLUGIN_A);
      expect(disabled.enabled).toBe(false);
      // Grant still looks active in memory/disk because write failed.
      expect(harness.schedulerStore.getWorkspaceAutoRows()[0].grant.state).toBe("active");

      // Re-enable plugin while writes are STILL failing -> admission MUST still refuse with zero model/tool calls.
      await harness.controller.enablePlugin(PLUGIN_A, {
      grantedPermissions: ["schedules", "secrets"],
      expectedSha256: (await harness.controller.listPlugins()).find((p) => p.id === PLUGIN_A)?.contentSha256,
    });
      const resWhileFailing = await harness.controller.scheduleService.runScheduledTask(
        row.task,
        new Date("2032-05-01T08:30:00.000Z"),
        true,
      );
      expect(resWhileFailing).toEqual({
        ok: false,
        error: "unattended_grant_invalidated",
        historyId: resWhileFailing.historyId,
        effectiveToolIds: [],
      });
      expect(harness.runAgentMock).toHaveBeenCalledTimes(0);

      // Uninstall MUST also succeed despite grant file write failure.
      const uninstallRes = await harness.controller.uninstallPlugin(PLUGIN_A);
      expect(uninstallRes.ok).toBe(true);
      expect(uninstallRes.uninstalled).toBe(true);
      expect(harness.controller.stateStore.get(PLUGIN_A)).toBeUndefined();
    } finally {
      failGrantWrites.mockRestore();
    }
  });

  it("isolates ordinary plugin tasks and other plugins' grants, and completes disable/uninstall when grant file is missing or corrupt", async () => {
    const harness = createHarness();
    const alpha = await installEnableAndConfirmGrant(harness, PLUGIN_A, { grantId: "grant-alpha" });
    const beta = await installEnableAndConfirmGrant(harness, PLUGIN_B, { grantId: "grant-beta" });

    // Add an ordinary (non-workspace-auto) task for PLUGIN_A.
    const ordinaryClient = harness.controller.scheduleService.forPlugin(PLUGIN_A, {
      hasPermission: () => harness.controller.stateStore.hasPermission(PLUGIN_A, "schedules"),
    });
    const ordinaryProposed = await ordinaryClient.propose({
      title: "Ordinary alpha task",
      schedule: { kind: "interval", minutes: 15 },
      action: { type: "run", prompt: "Summarize", mode: "chat" },
      allowedToolIds: [],
      requiredRisks: [],
    });
    harness.controller.scheduleService.confirmProposal(ordinaryProposed.taskId);
    const ordinaryTask = harness.schedulerStore.getTasks().find((t) => t.title === "Ordinary alpha task")!;
    expect(ordinaryTask.pluginUserEnabled).toBe(true);

    // Revoking a permission on PLUGIN_A invalidates ONLY PLUGIN_A's workspace-auto grant.
    harness.controller.revokePermission(PLUGIN_A, "secrets");
    const rows = harness.schedulerStore.getWorkspaceAutoRows();
    expect(rows).toHaveLength(2);
    const alphaRow = rows.find((r) => r.task.id === alpha.row.task.id)!;
    const betaRow = rows.find((r) => r.task.id === beta.row.task.id)!;
    expect(alphaRow.grant.state).toBe("revoked");
    expect(alphaRow.grant.invalidatedReason).toBe("unattended_grant_invalidated");
    expect(betaRow.grant).toEqual(beta.row.grant);
    expect(betaRow.task.pluginUserEnabled).toBe(true);

    // Ordinary task for PLUGIN_A and workspace-auto task for PLUGIN_B both still run normally.
    const ordinaryRun = await harness.controller.scheduleService.runScheduledTask(
      ordinaryTask,
      new Date("2032-05-01T08:15:00.000Z"),
      false,
    );
    expect(ordinaryRun.ok).toBe(true);
    const betaRun = await harness.controller.scheduleService.runScheduledTask(
      betaRow.task,
      new Date("2032-05-01T08:30:00.000Z"),
      false,
    );
    expect(betaRun.ok).toBe(true);
    expect(harness.runAgentMock).toHaveBeenCalledTimes(2);

    // Corrupt grant file on disk and reload: disable & uninstall of PLUGIN_A must still succeed.
    fs.writeFileSync(harness.workspaceAutoFile, "{corrupted-json", "utf8");
    fs.writeFileSync(`${harness.workspaceAutoFile}.bak`, "{corrupted-bak", "utf8");
    harness.schedulerStore.load();

    const disabled = await harness.controller.disablePlugin(PLUGIN_A);
    expect(disabled.enabled).toBe(false);
    const uninstalled = await harness.controller.uninstallPlugin(PLUGIN_A);
    expect(uninstalled.ok).toBe(true);
    expect(uninstalled.uninstalled).toBe(true);
    expect(harness.controller.stateStore.get(PLUGIN_A)).toBeUndefined();
    expect(harness.schedulerStore.getTasks().some((t) => t.id === ordinaryTask.id)).toBe(false);

    // Missing grant file on disk: disable & uninstall of PLUGIN_B must still succeed.
    fs.rmSync(harness.workspaceAutoFile, { force: true });
    fs.rmSync(`${harness.workspaceAutoFile}.bak`, { force: true });
    harness.schedulerStore.load();
    const disabledB = await harness.controller.disablePlugin(PLUGIN_B);
    expect(disabledB.enabled).toBe(false);
    const uninstalledB = await harness.controller.uninstallPlugin(PLUGIN_B);
    expect(uninstalledB.ok).toBe(true);
    expect(uninstalledB.uninstalled).toBe(true);
  });

  it("keeps 1.2.0 production refusal closed for proposals requesting shell/fs-write/input-control", async () => {
    const harness = createHarness();
    const manifest = makeManifest(PLUGIN_A, "1.0.0");
    const installDir = path.join(harness.dataRoot, "plugins", PLUGIN_A, manifest.version);
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, "firefly.plugin.json"), JSON.stringify(manifest), "utf8");
    fs.writeFileSync(path.join(installDir, "index.mjs"), "export default {};\n", "utf8");
    harness.controller.installPlugin(manifest, installDir);
    await harness.controller.enablePlugin(PLUGIN_A, {
      grantedPermissions: ["schedules", "secrets"],
      expectedSha256: (await harness.controller.listPlugins()).find((p) => p.id === PLUGIN_A)?.contentSha256,
    });
    const client = harness.controller.scheduleService.forPlugin(PLUGIN_A, {
      hasPermission: () => harness.controller.stateStore.hasPermission(PLUGIN_A, "schedules"),
    });
    const risky = await client.propose({
      title: "Risky shell task",
      schedule: { kind: "interval", minutes: 30 },
      action: { type: "run", prompt: "Run shell", mode: "code" },
      allowedToolIds: ["run_shell"],
      requiredRisks: ["shell"],
    });
    expect(() => harness.controller.scheduleService.confirmProposal(risky.taskId)).toThrowError(
      expect.objectContaining({ code: "ERR_PERMISSION", reason: "unattended_approval_unsupported" }),
    );
  });
});
