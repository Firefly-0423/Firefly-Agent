import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSchedulerRunner } from "./scheduler-runner";
import { createSchedulerStore } from "./scheduler-store";
import { computeExecutionSpecFingerprint } from "./execution-spec";
import type { ScheduledTask, WorkspaceAutoTaskRow } from "../../platform/schedule/schedule-types";

const agentCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../agent/runtime/firefly-agent", () => ({
  FireflyAgent: class {
    get lastResult() { return { reply: "Done", terminal: undefined }; }
    runWithEvents() {
      agentCalls.count += 1;
      return { subscribe: (o: { complete(): void }) => { void Promise.resolve().then(() => o.complete()); return { unsubscribe() {} }; } };
    }
  },
}));
vi.mock("../../tooling/registry/tool-registry", () => ({ toolRegistry: { getAllTools: () => [], getEnabledTools: () => [] } }));

describe("terminal history rows keep the run reservation identity", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ff-res-hist-")); agentCalls.count = 0; });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const waFile = () => join(dir, "scheduled-tasks-workspace-auto.json");
  function open() {
    let n = 0;
    const store = createSchedulerStore({ tasksFile: join(dir, "tasks.json"), historyFile: join(dir, "history.jsonl"),
      workspaceAutoFile: waFile(), now: () => new Date("2032-03-10T10:00:00.000Z"), id: () => `id-${++n}` });
    store.load();
    return store;
  }
  function runnerFor(store: ReturnType<typeof open>) {
    let tick = 0;
    return createSchedulerRunner({
      buildOptions: async () => ({ messages: [{ role: "user", content: "go" }],
        settings: { provider: "p", baseUrl: "", model: "m", apiKey: "", contextWindowTokens: 1000 }, timeoutMs: 1000 }),
      getChatWebContents: () => null, recordHistory: (row: never) => store.recordHistory(row),
      id: () => "unused", now: () => new Date(Date.UTC(2032, 2, 10, 11) + ++tick * 1000),
    } as never);
  }
  function pluginTask(): ScheduledTask {
    return { id: "plugin-run", title: "Plugin run", prompt: "Go", enabled: true, schedule: { kind: "daily", timeOfDay: "15:30" },
      nextFireAt: null, toolMode: "allow-list", allowedToolIds: [], createdAt: "2032-03-10T10:00:00.000Z",
      updatedAt: "2032-03-10T10:00:00.000Z", ownerPluginId: "dev.firefly.alpha", executionGeneration: "gen-1" } as ScheduledTask;
  }
  const appointment = new Date("2032-03-10T09:00:00.000Z");
  const request = (task: ScheduledTask, runId: string) => ({ taskId: task.id, taskTitle: task.title, executionGeneration: "gen-1",
    appointmentAt: appointment.toISOString(), kind: "scheduled" as const, runId, effectiveToolIds: [] });

  it("rejects the same appointment after the run finished while the workspace-auto file is unreadable, and calls the agent once", async () => {
    writeFileSync(waFile(), "{ not json");
    const store = open();
    const runner = runnerFor(store);
    const task = pluginTask();
    const first = store.reserveRun(request(task, "run-1"));
    expect(first).toMatchObject({ reserved: true, runId: "run-1" });
    expect((await runner.runScheduledTask(task, appointment, false, { reservedRunId: "run-1" })).ok).toBe(true);

    const second = store.reserveRun(request(task, "run-2"));
    expect(second).toMatchObject({ reserved: false, existingRunId: "run-1" });
    expect(agentCalls.count).toBe(1);
    const history = store.getHistory(task.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toEqual({
      id: "run-1", taskId: task.id, taskTitle: "Plugin run", firedAt: appointment.toISOString(),
      appointmentAt: appointment.toISOString(), executionGeneration: "gen-1",
      finishedAt: history[0].finishedAt, durationMs: history[0].durationMs, status: "success",
      outputPreview: "Done", effectiveToolIds: [],
    });
  });

  it("keeps grant identity and appointment on the final row of a workspace-auto run", async () => {
    const store = open();
    const schedule = { kind: "interval" as const, every: 30, unit: "minutes" as const };
    const row: WorkspaceAutoTaskRow = {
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
    store.stageWorkspaceAutoTask(row);
    store.activateWorkspaceAutoTask("wa-1", "tx-1", "2032-03-10T10:30:00.000Z");
    const task = store.getTasks().find(t => t.id === "wa-1")!;
    const at = new Date("2032-03-10T10:30:00.000Z");
    const reserved = store.reserveRun({ taskId: "wa-1", taskTitle: "WA", executionGeneration: "gen-1", appointmentAt: at.toISOString(),
      kind: "scheduled", runId: "run-wa", effectiveToolIds: [], grantId: "g1", grantGeneration: 1 });
    expect(reserved).toMatchObject({ reserved: true, runId: "run-wa" });
    expect((await runnerFor(store).runScheduledTask(task, at, false, { reservedRunId: "run-wa" })).ok).toBe(true);
    const history = store.getHistory("wa-1");
    expect(history).toHaveLength(1);
    expect(history[0]).toEqual({
      id: "run-wa", taskId: "wa-1", taskTitle: "WA", firedAt: at.toISOString(), appointmentAt: at.toISOString(),
      executionGeneration: "gen-1", grantId: "g1", grantGeneration: 1,
      finishedAt: history[0].finishedAt, durationMs: history[0].durationMs, status: "success",
      outputPreview: "Done", effectiveToolIds: [],
    });
  });
});
