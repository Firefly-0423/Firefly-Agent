import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), getPath: vi.fn(), on: vi.fn() }));
vi.mock("child_process", () => ({ spawn: mocks.spawn }));
vi.mock("electron", () => ({ app: { getPath: mocks.getPath, on: mocks.on } }));
vi.mock("../../../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() }, LogTag: { BuiltinTools: "tools" } }));

type Manager = typeof import("./shell-job-manager");
class Child extends EventEmitter {
  pid = 12345;
  stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  stdout = new EventEmitter();
  readonly rawStderr = new PassThrough();
  stderr = this.rawStderr;
  kill = vi.fn();
}
let manager: Manager;
let dir: string;
let children: Child[];
let completions: Promise<void>[];
const scope = { workspaceId: "workspace", parentRunId: "parent", groupId: "group", agentId: "agent", childRunId: "child", toolCallId: "tool" };
function start(extra: Partial<Parameters<Manager["startShellJob"]>[0]> = {}) {
  const job = manager.startShellJob({ command: "echo fixture", shell: "cmd",
    spec: { command: "fixture.exe", args: ["arg"], env: { FIXTURE: "yes" }, cwd: dir, windowsVerbatimArguments: false, ranViaSandbox: false },
    logDir: dir, ...extra });
  completions.push(job.completion);
  const child = children.at(-1)!;
  if (mocks.spawn.mock.lastCall?.[1]?.includes("-EncodedCommand")) {
    // Ordinary lifecycle tests model the started native target.
    child.rawStderr.write(Buffer.from("\x1eFIREFLY_WINDOWS_JOB_READY_V1\n"));
  }
  return { ...job, child };
}
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-01-02T03:04:05Z"));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-manager-unit-"));
  children = []; completions = [];
  mocks.getPath.mockReturnValue(dir);
  mocks.spawn.mockImplementation((command: string) => {
    const child = new Child();
    if (command !== "taskkill") children.push(child);
    return child;
  });
  manager = await import("./shell-job-manager");
});
afterEach(async () => {
  manager?.disposeAllShellJobs();
  for (const child of children) child.emit("close", 0);
  await Promise.all(completions);
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  // Only the unique directory created by this test is removed.
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("clampWaitMs", () => {
  it.each([[undefined, 0], [null, 0], ["", 0], ["bad", 0], [NaN, 0], [Infinity, 0], [-1, 0], [0, 0],
    [0.49, 0], [0.5, 1], ["1.5", 2], [60_000, 60_000], [60_001, 60_000]])("clamps %s to %s", (raw, expected) => {
    expect(manager.clampWaitMs(raw)).toBe(expected);
  });
});

describe("shell job lifecycle", () => {
  it("returns a running snapshot immediately and flushes ordered stdout/stderr on exit", async () => {
    const job = start();
    expect(fs.existsSync(job.logFile)).toBe(true);
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({
      jobId: job.jobId, pid: 12345, status: "running", processSettled: false, exitCode: null, reason: null,
      totalBytes: 0, command: "echo fixture", shell: "cmd", startedAt: "2026-01-02T03:04:05.000Z", durationMs: 0, tail: "",
    });
    job.child.stdout.emit("data", Buffer.from("first中"));
    job.child.stderr.emit("data", Buffer.from("last"));
    await vi.advanceTimersByTimeAsync(25);
    job.child.emit("close", 7); await job.completion;
    const snapshot = await manager.waitForShellJob(job.jobId, 0);
    expect(snapshot).toMatchObject({ status: "exited", exitCode: 7, totalBytes: Buffer.byteLength("first中last"), tail: "first中last", processSettled: true, durationMs: 25 });
    expect(Object.keys(snapshot!).at(-1)).toBe("tail");
    expect(fs.readFileSync(job.logFile, "utf8")).toBe("first中last");
  });
  it("returns null for unknown jobs and denies unknown control", async () => {
    expect(await manager.waitForShellJob("missing", 60_000)).toBeNull();
    expect(manager.stopShellJob("missing")).toBeNull();
    expect(manager.isShellJobControlAuthorized("missing", scope)).toBe(false);
  });
  it("keeps only the last 8192 bytes in snapshots", async () => {
    const job = start();
    job.child.stdout.emit("data", Buffer.from("prefix" + "z".repeat(manager.SHELL_JOB_TAIL_BYTES)));
    job.child.emit("close", 0); await job.completion;
    expect((await manager.waitForShellJob(job.jobId, 0))?.tail).toBe("z".repeat(8192));
  });
  it("returns an empty tail if the log disappears", async () => {
    const job = start(); job.child.emit("close", 0); await job.completion;
    fs.unlinkSync(job.logFile);
    expect((await manager.waitForShellJob(job.jobId, 0))?.tail).toBe("");
  });
  it("uses a unique ID for jobs created at the same instant", () => {
    const a = start(); const b = start();
    expect(a.jobId).not.toBe(b.jobId);
    expect(a.logFile).not.toBe(b.logFile);
  });
  it("uses the Electron user-data directory by default and installs one quit hook", async () => {
    const a = start({ logDir: undefined }); const b = start({ logDir: undefined });
    expect(a.logFile).toBe(path.join(dir, "shell-jobs", `${a.jobId}.log`));
    expect(mocks.getPath).toHaveBeenCalledWith("userData");
    expect(mocks.on.mock.calls.filter(([event]) => event === "before-quit")).toHaveLength(1);
    mocks.on.mock.calls[0][1]();
    for (const job of [a, b]) expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "stopped", reason: "app_exiting" });
  });
  it("stops idempotently, ignores late output/exit and waits for actual close", async () => {
    const job = start(); let completed = false;
    void job.completion.then(() => { completed = true; });
    expect(manager.stopShellJob(job.jobId)).toMatchObject({ status: "stopped", exitCode: null, processSettled: false });
    expect(manager.stopShellJob(job.jobId)?.status).toBe("stopped");
    job.child.stdout.emit("data", Buffer.from("late"));
    await Promise.resolve(); expect(completed).toBe(false);
    job.child.emit("close", 9); await job.completion;
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "stopped", totalBytes: 0, exitCode: null, processSettled: true });
  });
  it.each([0, 999, 1000])("clamps short total timeout %s to one second", async totalMs => {
    const job = start({ totalMs });
    await vi.advanceTimersByTimeAsync(999);
    expect((await manager.waitForShellJob(job.jobId, 0))?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(1);
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "timed_out", reason: "total_timeout_exceeded", exitCode: null });
    job.child.emit("close", 0); await job.completion;
    expect(manager.stopShellJob(job.jobId)?.status).toBe("timed_out");
  });
  it.each([undefined, 9_999_999])("defaults/caps total timeout at 30 minutes: %s", async totalMs => {
    const job = start({ totalMs });
    await vi.advanceTimersByTimeAsync(manager.SHELL_JOB_TOTAL_TIMEOUT_MS - 1);
    expect((await manager.waitForShellJob(job.jobId, 0))?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(1);
    expect((await manager.waitForShellJob(job.jobId, 0))?.status).toBe("timed_out");
  });
  it("fails at the combined output limit and discards later chunks", async () => {
    const job = start({ logMaxBytes: 6 });
    job.child.stdout.emit("data", Buffer.from("abc"));
    expect((await manager.waitForShellJob(job.jobId, 0))?.status).toBe("running");
    job.child.stderr.emit("data", Buffer.from("def"));
    job.child.stdout.emit("data", Buffer.from("ignored"));
    job.child.emit("close", 0); await job.completion;
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "failed", reason: "output_limit_exceeded", totalBytes: 6, tail: "abcdef", exitCode: null });
  });
  it("reports asynchronous spawn errors and preserves the first terminal cause", async () => {
    const job = start();
    job.child.emit("error", new Error("ENOENT fixture"));
    job.child.emit("close", -1); await job.completion;
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "failed", reason: "spawn_error: ENOENT fixture", exitCode: null, processSettled: true });
  });
  it("waits until the requested deadline while the job keeps running", async () => {
    const job = start(); const waiting = manager.waitForShellJob(job.jobId, 50);
    await vi.advanceTimersByTimeAsync(50);
    expect(await waiting).toMatchObject({ status: "running", durationMs: 50 });
  });
  it("wakes all waiters on terminal state", async () => {
    const job = start();
    const waits = [manager.waitForShellJob(job.jobId, 500), manager.waitForShellJob(job.jobId, 600)];
    job.child.emit("close", 0);
    expect((await Promise.all(waits)).map(s => s?.status)).toEqual(["exited", "exited"]);
  });
  it.each([true, false])("cancels only the wait, including pre-abort=%s", async preAbort => {
    const job = start(); const ctrl = new AbortController();
    if (preAbort) ctrl.abort();
    const waiting = manager.waitForShellJob(job.jobId, 500, ctrl.signal);
    if (!preAbort) ctrl.abort();
    expect((await waiting)?.status).toBe("running");
  });
  it.each([true, false])("stops scope-owned jobs on abort, including pre-abort=%s", async preAbort => {
    const ctrl = new AbortController(); if (preAbort) ctrl.abort();
    const job = start({ executionScope: scope, signal: ctrl.signal });
    if (!preAbort) ctrl.abort();
    expect((await manager.waitForShellJob(job.jobId, 0))?.status).toBe("stopped");
    expect(manager.isShellJobControlAuthorized(job.jobId, { ...scope, childRunId: "other" })).toBe(true);
    expect(manager.isShellJobControlAuthorized(job.jobId, { ...scope, parentRunId: "other" })).toBe(false);
    expect(manager.isShellJobControlAuthorized(job.jobId, { ...scope, workspaceId: "other" })).toBe(false);
  });
  it("keeps standalone jobs independent of cancellation", async () => {
    const ctrl = new AbortController(); const job = start({ signal: ctrl.signal }); ctrl.abort();
    expect((await manager.waitForShellJob(job.jobId, 0))?.status).toBe("running");
    expect(manager.isShellJobControlAuthorized(job.jobId, scope)).toBe(false);
  });
  it("copies the trusted owner scope so later caller mutations cannot transfer ownership", () => {
    const owner = { ...scope }; const job = start({ executionScope: owner });
    owner.workspaceId = "foreign"; owner.parentRunId = "foreign";
    expect(manager.isShellJobControlAuthorized(job.jobId, scope)).toBe(true);
    expect(manager.isShellJobControlAuthorized(job.jobId, owner)).toBe(false);
  });
  it("returns terminal snapshots without waiting, even with a positive wait", async () => {
    const job = start(); job.child.emit("close", null); await job.completion;
    expect(await manager.waitForShellJob(job.jobId, 60_000)).toMatchObject({ status: "exited", exitCode: null, processSettled: true });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cleans only expired log files during initial lifecycle setup", async () => {
    const old = path.join(dir, "old.log"), fresh = path.join(dir, "fresh.log"), unrelated = path.join(dir, "keep.txt");
    for (const file of [old, fresh, unrelated]) fs.writeFileSync(file, "fixture");
    const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(old, oldTime, oldTime); fs.utimesSync(unrelated, oldTime, oldTime);
    start();
    // Filesystem cleanup uses real promises, independent of the fake job timers.
    await vi.waitFor(() => expect(fs.existsSync(old)).toBe(false));
    expect(fs.existsSync(fresh)).toBe(true); expect(fs.existsSync(unrelated)).toBe(true);
  });
  it("can run with an unavailable Electron quit hook", async () => {
    mocks.on.mockImplementationOnce(() => { throw new Error("not Electron"); });
    const job = start(); job.child.emit("close", 0); await job.completion;
    expect((await manager.waitForShellJob(job.jobId, 0))?.status).toBe("exited");
  });
});

describe("Windows shell-job handoff", () => {
  it.runIf(process.platform === "win32")("a delayed READY must pass the final SRT authorization before START", async () => {
    const recheck = vi.fn(() => { throw Error("revoked"); });
    const job = manager.startShellJob({ command: "echo protected", shell: "cmd", logDir: dir,
      spec: { command: "srt-win.exe", args: ["exec"], env: {}, cwd: dir, windowsVerbatimArguments: false,
        ranViaSandbox: true, beforeSandboxStart: recheck } });
    completions.push(job.completion);
    const child = children.at(-1)!;
    expect(recheck).not.toHaveBeenCalled();
    child.rawStderr.write(Buffer.from("\x1eFIREFLY_WINDOWS_JOB_READY_V1\n"));
    expect(recheck).toHaveBeenCalledOnce();
    expect(child.stdin.write).toHaveBeenCalledTimes(1);
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ processSettled: false });
    child.emit("close", 1); await job.completion;
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "failed", processSettled: true });
  });
  it.runIf(process.platform === "win32")("post-START supervisor errors never report a clean or unapplied job", async () => {
    const quarantine = vi.fn();
    const job = start({ spec: { command: "srt-win.exe", args: ["exec"], env: {}, cwd: dir, windowsVerbatimArguments: false,
      ranViaSandbox: true, onSandboxUnverified: quarantine } });
    fs.writeFileSync(job.logFile + ".startup-error", "synthetic");
    job.child.emit("close", 1); await job.completion;
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "failed", reason: "E_SHELL_CLEANUP_UNVERIFIED", processSettled: true });
    expect(quarantine).toHaveBeenCalledOnce();
  });

  it.runIf(process.platform === "win32")("SRT uses the owned Job and abort waits for close and log flush", async () => {
    const controller = new AbortController();
    const job = start({ signal: controller.signal, spec: { command: "srt-win.exe", args: ["exec"], env: {}, cwd: dir, windowsVerbatimArguments: false, ranViaSandbox: true } });
    expect(mocks.spawn.mock.calls[0][1]).toContain("-EncodedCommand");
    controller.abort();
    expect(job.child.stdin.end).toHaveBeenCalledTimes(1);
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "stopped", processSettled: false });
    job.child.emit("close", 1); await job.completion;
    expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ status: "stopped", processSettled: true });
  });
  it("recognizes a split initial READY, but forwards identical target bytes after commitment", async () => {
    const { spawnWindowsShellJob } = await import("./windows-shell-job");
    const child = spawnWindowsShellJob({ command: "fixture.exe", args: [], cwd: dir, env: {},
      windowsVerbatimArguments: false, ranViaSandbox: false }, path.join(dir, "unused-error.txt"));
    const raw = children.at(-1)!.rawStderr;
    const output: Buffer[] = [];
    child.stderr!.on("data", (chunk: Buffer) => output.push(chunk));
    const marker = Buffer.from("\x1eFIREFLY_WINDOWS_JOB_READY_V1\n");
    raw.write(marker.subarray(0, 4));
    expect(child.stdin!.write).toHaveBeenCalledTimes(1);
    raw.write(Buffer.concat([marker.subarray(4), marker, Buffer.from([0, 255])]));
    expect(child.stdin!.write).toHaveBeenCalledTimes(2);
    expect(child.stdin!.write).toHaveBeenLastCalledWith("FIREFLY_WINDOWS_JOB_START_V1\n");
    expect(Buffer.concat(output)).toEqual(Buffer.concat([marker, Buffer.from([0, 255])]));
    raw.end();
  });

  it("keeps the supervisor environment minimal and forwards only approved build discovery variables to its target", async () => {
    const { spawnWindowsShellJob } = await import("./windows-shell-job");
    const child = spawnWindowsShellJob({ command: "fixture.exe", args: [], cwd: dir,
      env: { SystemRoot: "C:\\Windows", PATH: "C:\\fixture\\bin", Path: "unused-duplicate", JAVA_HOME: "C:\\fixture\\jdk", FIREFLY_TEST_CREDENTIAL: "public-fixture-only" },
      windowsVerbatimArguments: false, ranViaSandbox: false }, path.join(dir, "unused-error.txt"));
    expect(mocks.spawn.mock.lastCall?.[2].env).toEqual({ SystemRoot: "C:\\Windows", PATH: "C:\\fixture\\bin" });
    const [wire] = vi.mocked(child.stdin!.write).mock.calls[0];
    const [version, ...fields] = String(wire).trim().split(".");
    expect(version).toBe("FFJ1");
    const env = Buffer.from(fields[4], "base64").toString("utf16le");
    expect(env.split("\0").filter(Boolean).sort()).toEqual(["JAVA_HOME=C:\\fixture\\jdk", "PATH=C:\\fixture\\bin", "SystemRoot=C:\\Windows"].sort());
  });
  it("waits for asynchronous onBeforeSettle before marking processSettled and resolving completion", async () => {
    let settledHook = false;
    const gate = Promise.withResolvers<void>();
    try {
      const job = start({
        onBeforeSettle: async () => {
          await gate.promise;
          settledHook = true;
        },
      });
      job.child.emit("close", 0);
      await vi.waitFor(async () => {
        expect((await manager.waitForShellJob(job.jobId, 0)).status).toBe("exited");
      });
      expect(settledHook).toBe(false);
      expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ processSettled: false });

      gate.resolve();
      await job.completion;
      expect(settledHook).toBe(true);
      expect(await manager.waitForShellJob(job.jobId, 0)).toMatchObject({ processSettled: true });
    } finally {
      gate.resolve();
    }
  });
});

describe("killTree", () => {
  it("ignores missing children and missing PIDs", () => {
    manager.killTree(undefined); manager.killTree(null); manager.killTree({} as ChildProcess);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it("kills a Windows process tree without invoking a shell", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.stubEnv("FIREFLY_TEST_CREDENTIAL", "public-fixture-only");
    manager.killTree(new Child() as unknown as ChildProcess);
    expect(mocks.spawn).toHaveBeenCalledWith("taskkill", ["/pid", "12345", "/T", "/F"], { windowsHide: true, shell: false, stdio: "ignore", env: expect.any(Object) });
    expect(mocks.spawn.mock.lastCall?.[2].env).not.toHaveProperty("FIREFLY_TEST_CREDENTIAL");
  });
  it("uses the Unix process group and falls back to direct kill when it is absent", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const child = new Child(); manager.killTree(child as unknown as ChildProcess);
    expect(kill).toHaveBeenCalledWith(-12345, "SIGKILL"); expect(child.kill).not.toHaveBeenCalled();
    kill.mockImplementation(() => { throw new Error("ESRCH"); });
    child.kill.mockImplementation(() => { throw new Error("already gone"); });
    expect(() => manager.killTree(child as unknown as ChildProcess)).not.toThrow();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });
});
