import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { instrumentWindowsJobSupervisor, shouldTraceWindowsJob } from "./trace-windows-job-supervisor.cjs";

// A synthetic transformation fixture, not a second copy of the production supervisor.
const script = [
  "$ProgressPreference = 'SilentlyContinue'",
  "  $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json",
  "  Add-Type -TypeDefinition",
  "  public static int Run(string executable, string command, string cwd, string env) {",
  "        Check(CreateProcess(",
  "      if (WaitForSingleObject(process.Process",
  "      uint exitCode;",
  "      return unchecked((int)exitCode);",
  "  exit [FireflyShellJob]::Run($payload.executable, $payload.command, $payload.cwd, $payload.env)",
  "",
].join("\n");
const bytes = Buffer.from(script, "utf16le");
const fixtureSha = createHash("sha256").update(bytes).digest("hex");
const exe = "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const options = { file: exe, args: [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", bytes.toString("base64")],
  envPairs: ["SYNTHETIC_TEST_INPUT=not-a-trace-record"], stdio: ["pipe", "pipe", "pipe"] };

test("limits opt-in Windows supervisor diagnosis to the named lifecycle fixtures", () => {
  assert.equal(shouldTraceWindowsJob("win32", "1", ["D:/a/shell-job.test.ts"]), true);
  assert.equal(shouldTraceWindowsJob("win32", "1", ["D:/a/windows-shell-job.test.ts"]), true);
  assert.equal(shouldTraceWindowsJob("win32", "1", ["D:/a/parallel-roles-integration.test.ts"]), true);
  assert.equal(shouldTraceWindowsJob("win32", "1", ["D:/a/tool-dispatcher.test.ts"]), true);
  assert.equal(shouldTraceWindowsJob("win32", undefined, ["D:/a/shell-job.test.ts"]), false);
  assert.equal(shouldTraceWindowsJob("linux", "1", ["D:/a/shell-job.test.ts"]), false);
  assert.equal(shouldTraceWindowsJob("win32", "1", ["D:/a/other.test.ts"]), false);
});

test("exactly recognized supervisor bytes receive fixed phases without changes to launch settings", () => {
  const result = instrumentWindowsJobSupervisor(options, path.resolve("fixture-sink"), fixtureSha);
  const instrumented = Buffer.from(result.args.at(-1), "base64").toString("utf16le");
  assert.deepEqual(result.args.slice(0, -1), options.args.slice(0, -1));
  assert.equal(result.envPairs, options.envPairs);
  assert.equal(result.stdio, options.stdio);
  assert.equal(Buffer.from(options.args.at(-1), "base64").toString("utf16le"), script);
  for (const phase of ["powershell-enter", "read-enter", "read-return", "decode-return", "payload-ready", "compiler-ready", "target-create-start", "target-created", "target-exited", "job-drained"]) {
    assert.ok(instrumented.includes(phase), phase);
  }
  assert.doesNotMatch(instrumented, /SYNTHETIC_TEST_INPUT/);
});

test("unknown supervisor bytes or flags are passed through untouched", () => {
  const differentCode = { ...options, args: [...options.args.slice(0, -1), Buffer.from(script + " ", "utf16le").toString("base64")] };
  const differentExe = { ...options, file: "pwsh.exe" };
  const differentFlags = { ...options, args: options.args.filter(arg => arg !== "-NoProfile") };
  for (const launch of [differentCode, differentExe, differentFlags, {}, null]) {
    assert.equal(instrumentWindowsJobSupervisor(launch, path.resolve("fixture-sink"), fixtureSha), launch);
  }
  assert.equal(instrumentWindowsJobSupervisor(options, "relative-sink", fixtureSha), options);
  assert.equal(instrumentWindowsJobSupervisor(options, path.resolve("fixture-sink")), options);
});
