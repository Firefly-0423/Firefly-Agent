import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { isPidExecuting } from "../../../../../scripts/testing/process-liveness.mjs";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("electron", () => ({ app: { on: vi.fn(), getPath: () => { throw new Error("test"); } } }));
vi.mock("../../../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() }, LogTag: { BuiltinTools: "test" } }));

import { disposeAllShellJobs, startShellJob, waitForShellJob, type ShellSpawnSpec } from "./shell-job-manager";
import { spawnWindowsShellJob } from "./windows-shell-job";
import { buildToolExecutionEnv } from "../../../base/security/child-process-env";

describe.runIf(process.platform === "win32")("Windows job supervisor compatibility and ownership", () => {
  let dir: string;
  const children: ChildProcess[] = [];
  const completions: Promise<unknown>[] = [];
  let descendantPid: number | undefined;

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly job 测试-")); });
  afterEach(async () => {
    disposeAllShellJobs();
    for (const child of children.splice(0)) child.stdin?.end();
    if (descendantPid && isPidExecuting(descendantPid)) {
      spawnSync(path.join(process.env.SystemRoot!, "System32", "taskkill.exe"),
        ["/PID", String(descendantPid), "/T", "/F"], { windowsHide: true });
    }
    await Promise.all(completions.splice(0));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    descendantPid = undefined;
  });

  function spec(args: string[]): ShellSpawnSpec {
    return { command: process.execPath, args, env: buildToolExecutionEnv(), cwd: dir, windowsVerbatimArguments: false, ranViaSandbox: false };
  }

  function run(spawnSpec: ShellSpawnSpec) {
    const child = spawnWindowsShellJob(spawnSpec, path.join(dir, "startup-error"));
    children.push(child);
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout!.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr!.on("data", (chunk: Buffer) => errors.push(chunk));
    const done = new Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout: Buffer.concat(output), stderr: Buffer.concat(errors) }));
    });
    completions.push(done);
    return { child, done };
  }

  it("preserves argv, cwd, allowed environment, EOF stdin, raw output and nonzero exit", async () => {
    const script = path.join(dir, "arguments.cjs");
    const args = ["", "a b", 'a"b', 'a\\"b', "a b\\", "流萤", "$();'&|<>`"];
    const rawStderr = Buffer.concat([Buffer.from([0, 255, 13, 10]), Buffer.from("\x1eFIREFLY_WINDOWS_JOB_READY_V1\n")]);
    fs.writeFileSync(script, `
      const fs = require('fs');
      console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), jdk: process.env.JAVA_HOME, fixtureExcluded: process.env.FIREFLY_TEST_CREDENTIAL === undefined, psModuleExcluded: process.env.PSModulePath === undefined, stdin: fs.readFileSync(0).length }));
      process.stderr.write(Buffer.from(${JSON.stringify([...rawStderr])}));
      process.exitCode = 23;
    `);
    const spawnSpec = spec([script, ...args]);
    spawnSpec.env.JAVA_HOME = "环境\n$()";
    spawnSpec.env.FIREFLY_TEST_CREDENTIAL = "public-fixture-only";
    // The payload gets its allowed environment, not PowerShell's rewritten module path.
    for (const key of Object.keys(spawnSpec.env)) {
      if (key.toUpperCase() === "PSMODULEPATH") delete spawnSpec.env[key];
    }
    spawnSpec.env.PSModulePath = "original-module-path";
    const result = await run(spawnSpec).done;
    expect(result.code).toBe(23);
    expect(JSON.parse(result.stdout.toString())).toEqual({ args, cwd: dir, jdk: "环境\n$()", fixtureExcluded: true, psModuleExcluded: true, stdin: 0 });
    expect(result.stderr).toEqual(rawStderr);
  }, 15_000);

  it("starts a Windows job even when PowerShell module autoloading is unavailable", async () => {
    const actual = await vi.importActual<typeof import("child_process")>("child_process");
    vi.mocked(spawn).mockImplementationOnce((file, args, options) => {
      const argv = [...(args as string[])];
      const script = Buffer.from(argv.at(-1)!, "base64").toString("utf16le");
      argv[argv.length - 1] = Buffer.from("$PSModuleAutoLoadingPreference = 'None'\n" + script, "utf16le").toString("base64");
      return actual.spawn(file, argv, options!);
    });
    const result = await run(spec(["-e", "process.stdout.write('synthetic job')"])).done;
    expect(result).toEqual({ code: 0, stdout: Buffer.from("synthetic job"), stderr: Buffer.alloc(0) });
  }, 15_000);

  it.each([
    ["malformed", "not-a-startup-frame\n"],
    ["oversized", "A".repeat(1024 * 1024 + 1) + "\n"],
  ])("rejects a %s startup frame before the launch commit", async (_label, frame) => {
    const actual = await vi.importActual<typeof import("child_process")>("child_process");
    const started = path.join(dir, "frame-target-started");
    vi.mocked(spawn).mockImplementationOnce((file, args, options) => {
      const child = actual.spawn(file, args as string[], options!);
      const write = child.stdin!.write.bind(child.stdin!);
      vi.spyOn(child.stdin!, "write").mockImplementationOnce(() => write(frame));
      return child;
    });
    const { child, done } = run(spec(["-e", `require('node:fs').writeFileSync(${JSON.stringify(started)}, 'synthetic')`]));
    const result = await done;
    expect(result.code).toBe(1);
    expect(result.stdout.length).toBe(0);
    expect(result.stderr.toString().trim()).toBe("Invalid Windows shell startup frame");
    expect(vi.mocked(child.stdin!.write)).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(started)).toBe(false);
  }, 15_000);

  it("does not spawn a supervisor for a frame above the transport bound", () => {
    const calledBefore = vi.mocked(spawn).mock.calls.length;
    expect(() => spawnWindowsShellJob(spec(["z".repeat(1024 * 1024)]), path.join(dir, "startup-error")))
      .toThrow("Windows shell startup frame is too large");
    expect(vi.mocked(spawn).mock.calls.length).toBe(calledBefore);
  });

  it("settles a job whose frame is rejected by Main without leaving a pending log", async () => {
    const job = startShellJob({ spec: spec(["z".repeat(1024 * 1024)]), command: "synthetic oversize",
      shell: "cmd", logDir: dir });
    completions.push(job.completion);
    await job.completion;
    expect(await waitForShellJob(job.jobId, 0)).toMatchObject({
      pid: null, status: "failed", exitCode: null, processSettled: true,
      reason: "spawn_error: Windows shell startup frame is too large",
    });
  });

  it("reports a supervisor exit before launch as a failed startup", async () => {
    const actual = await vi.importActual<typeof import("child_process")>("child_process");
    vi.mocked(spawn).mockImplementationOnce((file, args, options) => {
      const argv = [...(args as string[])];
      argv[argv.length - 1] = Buffer.from("exit 1", "utf16le").toString("base64");
      return actual.spawn(file, argv, options!);
    });
    const job = startShellJob({ spec: spec(["-e", "process.stdout.write('not reached')"]), command: "synthetic not ready",
      shell: "cmd", logDir: dir });
    completions.push(job.completion);
    await job.completion;
    expect(await waitForShellJob(job.jobId, 0)).toMatchObject({
      status: "failed", exitCode: null, processSettled: true,
      reason: "spawn_error: Windows shell supervisor exited before launch",
    });
  }, 15_000);

  it("does not start the target when EOF arrives before the private launch commit", async () => {
    const started = path.join(dir, "target-started");
    const script = path.join(dir, "startup-marker.cjs");
    fs.writeFileSync(script, 'require("node:fs").writeFileSync(' + JSON.stringify(started) + ', "synthetic");');
    const { child, done } = run(spec([script]));
    let ready!: () => void;
    const waiting = new Promise<"waiting">(resolve => { ready = () => resolve("waiting"); });
    // The initial request has already been queued. Hold the second write without
    // delivering it, proving the native target waits for the separate commitment.
    const holdCommit = vi.spyOn(child.stdin!, "write").mockImplementation(() => { ready(); return true; });
    try {
      expect(await Promise.race([waiting, done.then(() => "target-finished")])).toBe("waiting");
      expect(fs.existsSync(started)).toBe(false);
      child.stdin!.end();
      const result = await done;
      expect(result.code).toBe(1);
      expect(result.stdout.length + result.stderr.length).toBe(0);
      expect(fs.existsSync(started)).toBe(false);
    } finally {
      holdCommit.mockRestore();
      child.stdin!.end();
    }
  }, 15_000);

  it("does not queue the commit when Main stops before the supervisor is ready", async () => {
    const started = path.join(dir, "early-stop-target-started");
    const script = path.join(dir, "early-stop-marker.cjs");
    fs.writeFileSync(script, 'require("node:fs").writeFileSync(' + JSON.stringify(started) + ', "synthetic");');
    const { child, done } = run(spec([script]));
    const subsequentWrite = vi.spyOn(child.stdin!, "write");
    try {
      child.stdin!.end();
      const result = await done;
      expect(subsequentWrite).not.toHaveBeenCalled();
      expect(result.code).toBe(1);
      expect(result.stdout.length + result.stderr.length).toBe(0);
      expect(fs.existsSync(started)).toBe(false);
    } finally {
      subsequentWrite.mockRestore();
    }
  }, 15_000);

  it("preserves cmd's verbatim quotes and command operators", async () => {
    const spawnSpec = spec([]);
    spawnSpec.command = path.join(process.env.SystemRoot!, "System32", "cmd.exe");
    spawnSpec.windowsVerbatimArguments = true;
    spawnSpec.args = ["/d", "/s", "/c", '"echo first&&echo second&exit /b 7"'];
    const result = await run(spawnSpec).done;
    expect(result.code).toBe(7);
    expect(result.stdout.toString().trim().split(/\r?\n/)).toEqual(["first", "second"]);
    expect(result.stderr.toString()).toBe("");
  }, 15_000);

  it("uses the exact executable when its path contains spaces", async () => {
    const spawnSpec = spec([]);
    spawnSpec.command = path.join(dir, "command with spaces.exe");
    fs.copyFileSync(path.join(process.env.SystemRoot!, "System32", "cmd.exe"), spawnSpec.command);
    fs.copyFileSync(path.join(process.env.SystemRoot!, "System32", "where.exe"), path.join(dir, "command.exe"));
    spawnSpec.windowsVerbatimArguments = true;
    spawnSpec.args = ["/d", "/s", "/c", '"echo exact&exit /b 7"'];
    const result = await run(spawnSpec).done;
    expect(result.stdout.toString().trim()).toBe("exact");
    expect(result.stderr.length).toBe(0);
    expect(result.code).toBe(7);
  }, 15_000);

  it("reports a target spawn failure as failed rather than a command exit", async () => {
    const spawnSpec = spec([]);
    spawnSpec.command = path.join(dir, "missing.exe");
    const job = startShellJob({ spec: spawnSpec, command: "missing executable", shell: "cmd", logDir: dir });
    completions.push(job.completion);
    await job.completion;
    expect(await waitForShellJob(job.jobId, 0)).toMatchObject({ status: "failed", exitCode: null, processSettled: true, reason: expect.stringMatching(/^spawn_error:/) });
    expect(fs.readdirSync(dir).filter((name) => name.endsWith("startup-error"))).toEqual([]);
  }, 15_000);

  it.each(["command", "argument"])("rejects NUL in a %s before launching a supervisor", (where) => {
    const spawnSpec = spec([]);
    if (where === "command") spawnSpec.command += "\0ignored";
    else spawnSpec.args = ["-e", "console.log('truncated')\0ignored"];
    expect(() => spawnWindowsShellJob(spawnSpec, path.join(dir, "startup-error"))).toThrow(TypeError);
  });

  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 8000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("fixture did not converge");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it.each(["root-exit", "supervisor-death", "control-eof"] as const)("owns detached descendants through %s", async (action) => {
    const pidFile = path.join(dir, "pid");
    const release = path.join(dir, "release");
    const script = path.join(dir, "root.cjs");
    const rawStderr = Buffer.concat([Buffer.from([0, 255, 13, 10]), Buffer.from("\x1eFIREFLY_WINDOWS_JOB_READY_V1\n")]);
    fs.writeFileSync(script, `
      const fs = require('fs');
      const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); child.unref();
      const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer); }, 10);
    `);
    const { child, done } = run(spec([script]));
    await until(() => fs.existsSync(pidFile));
    descendantPid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(isPidExecuting(descendantPid)).toBe(true);
    if (action === "root-exit") fs.writeFileSync(release, "exit");
    if (action === "supervisor-death") child.kill("SIGKILL");
    if (action === "control-eof") child.stdin!.end();
    await done;
    // completion must not depend on descendant stdio holding a pipe open.
    if (action === "supervisor-death") await until(() => !isPidExecuting(descendantPid!));
    expect(isPidExecuting(descendantPid)).toBe(false);
  }, 15_000);

  it("reaps a detached descendant before output-limit completion", async () => {
    const pidFile = path.join(dir, "pid");
    const script = path.join(dir, "flood.cjs");
    fs.writeFileSync(script, `
      const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); child.unref();
      setInterval(() => process.stdout.write('x'.repeat(512)), 10);
    `);
    const job = startShellJob({ spec: spec([script]), command: "output limit fixture", shell: "cmd", logDir: dir, logMaxBytes: 4096 });
    completions.push(job.completion);
    await until(() => fs.existsSync(pidFile));
    descendantPid = Number(fs.readFileSync(pidFile, "utf8"));
    await job.completion;
    expect(await waitForShellJob(job.jobId, 0)).toMatchObject({ status: "failed", reason: "output_limit_exceeded", processSettled: true });
    expect(isPidExecuting(descendantPid)).toBe(false);
  }, 15_000);
});
