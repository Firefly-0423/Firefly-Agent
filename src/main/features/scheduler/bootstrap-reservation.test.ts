import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSchedulerSubsystem, type SchedulerSubsystemDeps } from "./bootstrap";
import { createSchedulerStore } from "./scheduler-store";
import { computeExecutionSpecFingerprint } from "./execution-spec";
import type { ScheduledTask, WorkspaceAutoTaskRow } from "../../platform/schedule/schedule-types";

vi.mock("electron", () => ({ app: { getPath: () => "E:/scheduler-fixture" }, BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock("../../tooling/registry/tool-registry", () => ({ toolRegistry: { getAllTools: () => [], getEnabledTools: () => [] } }));
vi.mock("../../agent/runtime/firefly-agent", () => ({
  FireflyAgent: class {
    get lastResult() { return { reply: "Done", terminal: undefined }; }
    runWithEvents() { return { subscribe: (o: { complete(): void }) => { void Promise.resolve().then(() => o.complete()); return { unsubscribe() {} }; } }; }
  },
}));

describe("scheduler bootstrap run reservation wiring", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ff-boot-res-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const waFile = () => join(dir, "scheduled-tasks-workspace-auto.json");
  function open() {
    let n = 0;
    const store = createSchedulerStore({ tasksFile: join(dir, "tasks.json"), historyFile: join(dir, "history.jsonl"),
      workspaceAutoFile: waFile(), now: () => new Date("2032-03-10T10:00:00.000Z"), id: () => `id-${++n}` });
    store.load();
    return store;
  }
  function subsystem(store: ReturnType<typeof open>) {
    type Run = (t: ScheduledTask, d: Date, m: boolean) => Promise<{ ok: boolean; historyId: string }>;
    const created = createSchedulerSubsystem({
      store, getReactChatWindow: () => null, createEngine: () => ({ start: vi.fn(), stop: vi.fn() }),
      agentRuntime: { buildSchedulerOptions: async () => ({ messages: [{ role: "user", content: "go" }],
        settings: { provider: "p", baseUrl: "", model: "m", apiKey: "", contextWindowTokens: 1000 }, timeoutMs: 1000 }) },
    } as unknown as SchedulerSubsystemDeps);
    return { runTask: created.runAgentTask as Run };
  }
  function waRow(): WorkspaceAutoTaskRow {
    const schedule = { kind: "interval" as const, every: 30, unit: "minutes" as const };
    return {
      task: { id: "wa-1", title: "WA", prompt: "Inspect", enabled: false, schedule, nextFireAt: null, toolMode: "allow-list",
        allowedToolIds: ["read_file"], createdAt: "2032-03-10T10:00:00.000Z", updatedAt: "2032-03-10T10:00:00.000Z",
        ownerPluginId: "dev.firefly.alpha", pluginUserEnabled: false, mode: "work",
        approvalFingerprint: computeExecutionSpecFingerprint({ schedule, prompt: "Inspect", mode: "work", allowedToolIds: ["read_file"] }),
        executionGeneration: "gen-1" },
      grant: { grantId: "g1", generation: 1, issuedAt: "2032-03-10T10:00:00.000Z", tier: "workspace-auto", state: "paused_for_review",
        workspaceCanonicalPath: "E:/Workspaces/Project", workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
        policyVersion: "workspace-auto-v1", reviewedExecutionFingerprint: "a".repeat(64),
        pluginId: "dev.firefly.alpha", pluginInstallationId: "install-1", grantedPermissionsDigest: "b".repeat(64) },
      staged: true, transactionId: "tx-1",
    };
  }

  it("runs an ordinary task and records the pre-reservation history row when the workspace-auto file is corrupt", async () => {
    writeFileSync(waFile(), "{ not json");
    const store = open();
    const task = store.addTask({ title: "Garden", prompt: "Water", schedule: { kind: "daily", timeOfDay: "15:30" }, toolMode: "allow-list", allowedToolIds: [] } as never);
    const wiring = subsystem(store);
    const appointment = new Date("2032-03-10T09:00:00.000Z");
    const result = await wiring.runTask(task, appointment, false);
    expect(result.ok).toBe(true);
    const history = store.getHistory(task.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toEqual({
      id: result.historyId, taskId: task.id, taskTitle: "Garden", firedAt: history[0].firedAt,
      finishedAt: history[0].finishedAt, durationMs: history[0].durationMs, status: "success",
      outputPreview: "Done", effectiveToolIds: [],
    });
    expect(history[0].firedAt).not.toBe(appointment.toISOString());
  });

  it("reserves once per appointment for a workspace-auto task and does not rerun the duplicate", async () => {
    const store = open();
    store.stageWorkspaceAutoTask(waRow());
    store.activateWorkspaceAutoTask("wa-1", "tx-1", "2032-03-10T10:30:00.000Z");
    const task = store.getTasks().find(t => t.id === "wa-1")!;
    const wiring = subsystem(store);
    const appointment = new Date("2032-03-10T10:30:00.000Z");
    const first = await wiring.runTask(task, appointment, false);
    expect(first.ok).toBe(true);
    const second = await wiring.runTask(task, appointment, false);
    expect(second).toMatchObject({ ok: false, historyId: first.historyId });
    const history = store.getHistory("wa-1");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: first.historyId, status: "success" });
  });
});
