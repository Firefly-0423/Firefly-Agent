import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExecutionScope } from "../../../tooling/execution/execution-coordinator";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), getPath: vi.fn(), on: vi.fn(), statSync: vi.fn(), readSync: vi.fn(), openRead: vi.fn() }));
vi.mock("child_process", () => ({ spawn: mocks.spawn }));
vi.mock("electron", () => ({ app: { getPath: mocks.getPath, on: mocks.on } }));
vi.mock("../../../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() }, LogTag: { BuiltinTools: "tools" } }));
vi.mock("fs", async importOriginal => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    statSync: (...args: Parameters<typeof actual.statSync>) => { mocks.statSync(...args); return actual.statSync(...args); },
    readSync: (...args: Parameters<typeof actual.readSync>) => { mocks.readSync(...args); return actual.readSync(...args); },
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (args[1] === "r") mocks.openRead(...args);
      return actual.openSync(...args);
    },
  };
});

type Manager = typeof import("./shell-job-manager");
class Child extends EventEmitter {
  pid = 56789;
  stdin = new PassThrough();
  stdout = new EventEmitter();
  stderr = new PassThrough();
  kill = vi.fn();
}
const scope: ExecutionScope = { workspaceId: "trusted-workspace", parentRunId: "run", childRunId: "run", groupId: "run", agentId: "main", toolCallId: "call" };
let manager: Manager;
let dir: string;
let child: Child;
let completions: Promise<void>[];
function create(executionScope?: ExecutionScope) {
  // Every process operation in this suite is mocked, including old stop's
  // taskkill call. The only actual fixture side effect is a private temp log.
  const started = manager.startShellJob({
    command: "synthetic-secret-command", shell: "cmd",
    spec: { command: "fixture.exe", args: ["secret"], cwd: dir, env: {}, ranViaSandbox: true, windowsVerbatimArguments: false },
    executionScope, logDir: dir,
  });
  completions.push(started.completion);
  return started;
}
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-terminal-job-metadata-"));
  child = new Child(); completions = [];
  mocks.getPath.mockReturnValue(dir);
  mocks.spawn.mockImplementation((command: string) => command === "taskkill" ? new Child() : child);
  manager = await import("./shell-job-manager");
});
afterEach(async () => {
  manager?.disposeAllShellJobs();
  child.emit("close", 0);
  await Promise.all(completions);
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true }); // only the unique mkdtemp-created fixture
});

describe("host-only background job metadata capability", () => {
  it("cannot attach a new metadata capability to a legacy unowned job", async () => {
    const started = create(undefined);
    expect(manager.captureHostBackgroundJob(started, scope)).toBeNull();
    child.emit("close", 0); await started.completion;
  });

  it("requires the exact newly created completion handle and full original execution scope, not raw job ID or parent run alone", async () => {
    const started = create(scope);
    expect(manager.captureHostBackgroundJob({ jobId: started.jobId, completion: Promise.resolve() }, scope)).toBeNull();
    for (const key of ["workspaceId", "parentRunId", "childRunId", "groupId", "agentId", "toolCallId"] as const) {
      expect(manager.captureHostBackgroundJob(started, { ...scope, [key]: "other" })).toBeNull();
    }
    const control = manager.captureHostBackgroundJob(started, { ...scope });
    expect(control).not.toBeNull();
    expect(Object.keys(control!).sort()).toEqual(["snapshot", "stop"]);
    child.emit("close", 0); await started.completion;
  });

  it("returns only real metadata, never reads a log tail, and uses the original idempotent stop and actual reap state", async () => {
    const started = create(scope);
    const control = manager.captureHostBackgroundJob(started, scope)!;
    child.stdout.emit("data", Buffer.from("SYNTHETIC-SENSITIVE-OUTPUT"));
    const snapshot = control.snapshot()!;
    expect(snapshot).toMatchObject({ status: "running", phase: "running", processSettled: false, totalBytes: 26, shell: "cmd" });
    const text = JSON.stringify(snapshot);
    for (const secret of ["SYNTHETIC-SENSITIVE-OUTPUT", "synthetic-secret-command", started.jobId, started.logFile, "56789"]) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys(snapshot).sort()).toEqual(["durationMs", "exitCode", "phase", "processSettled", "shell", "startedAt", "status", "totalBytes"]);
    let actualClose = false;
    void started.completion.then(() => { actualClose = true; });
    expect(control.stop()).toMatchObject({ status: "stopped", phase: "stopping", processSettled: false });
    expect(control.stop()).toMatchObject({ status: "stopped", processSettled: false });
    expect(mocks.spawn.mock.calls.filter(([name]) => name === "taskkill")).toHaveLength(1);
    expect(actualClose).toBe(false);
    child.emit("close", 9);
    await started.completion;
    expect(control.snapshot()).toMatchObject({ status: "stopped", phase: "settled", processSettled: true, exitCode: null });
    expect(mocks.statSync).not.toHaveBeenCalled();
    expect(mocks.openRead).not.toHaveBeenCalled();
    expect(mocks.readSync).not.toHaveBeenCalled();
    expect(actualClose).toBe(true);
  });
});
