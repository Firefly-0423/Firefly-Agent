import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HELPER_FILE, MANIFEST_FILE, MXC_COMMIT, MXC_LIBRARY_FILE, MXC_REPOSITORY, MxcHostError,
  createWindowsCommandSandbox, helperEnvironment, openHelperChannel, probeHelper, recoverHelperScratch, verifyHelperArtifacts,
  type ExecFileProcess, type SpawnProcess, type WindowsCommandSandboxOptions,
} from "./mxc-host";
import { deriveCommandSandboxPolicy, type CommandSandboxPolicy, type SandboxHostFacts } from "./policy";
import { ReceiptStore } from "./receipts";
import { POWERSHELL_UTF8_PREAMBLE } from "./windows";

const host: SandboxHostFacts = { platform: "win32", arch: "x64", windowsBuild: 26100, systemRoot: "C:\\Windows", programFiles: "C:\\Program Files" };
const protectedPaths = { dataDir: "C:\\Data", installDir: "C:\\Install", helperPaths: ["C:\\Helper"] };
const CMD = "C:\\Windows\\System32\\cmd.exe";
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const sha = (data: string) => createHash("sha256").update(data).digest("hex");

function strictPolicyFor(executionId: string): CommandSandboxPolicy {
  const decision = deriveCommandSandboxPolicy({
    profile: { kind: "level", level: "per-action" }, host, workspaceRoot: "D:\\Work\\Project", executionId, runtimeReadOnlyPaths: [],
    interpreter: { kind: "cmd", executable: CMD }, protectedPaths,
  });
  if (!decision.ok) throw new Error(decision.code);
  return decision.policy;
}

let dir: string;
let artifacts: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mxc-host-"));
  artifacts = path.join(dir, "stage");
  fs.mkdirSync(artifacts);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function acceptanceRecord() { return { schema: 1, mxcCommit: MXC_COMMIT, artifacts: { [HELPER_FILE]: sha("helper-bytes"), [MXC_LIBRARY_FILE]: sha("library-bytes") }, policyVersion: 2, rootBindingVersion: 1, windowsBuild: "10.0.26100.1234", timestamp: "2026-12-03T00:00:00.000Z", interpreters: { cmd: { status: "qualified" }, powershell5: { status: "qualified" }, powershell7: { status: "qualified" } } }; }
function writeAcceptance(record = acceptanceRecord()) { fs.writeFileSync(path.join(artifacts, "unattended-acceptance.json"), JSON.stringify(record)); }

function stage(overrides: { manifest?: (m: any) => void; helper?: string; library?: string } = {}): void {
  const helper = overrides.helper ?? "helper-bytes";
  const library = overrides.library ?? "library-bytes";
  const manifest: any = {
    schema: 1, mxc: { repository: MXC_REPOSITORY, commit: MXC_COMMIT },
    artifacts: [
      { name: HELPER_FILE, size: Buffer.byteLength("helper-bytes"), sha256: sha("helper-bytes") },
      { name: MXC_LIBRARY_FILE, size: Buffer.byteLength("library-bytes"), sha256: sha("library-bytes") },
    ],
  };
  overrides.manifest?.(manifest);
  fs.writeFileSync(path.join(artifacts, HELPER_FILE), helper);
  fs.writeFileSync(path.join(artifacts, MXC_LIBRARY_FILE), library);
  fs.writeFileSync(path.join(artifacts, MANIFEST_FILE), JSON.stringify(manifest));
}

describe("artifact and pin verification", () => {
  it("accepts artifacts that match the manifest and the pinned MXC commit", () => {
    stage();
    expect(verifyHelperArtifacts(artifacts)).toEqual({
      helperPath: path.join(artifacts, HELPER_FILE), libraryPath: path.join(artifacts, MXC_LIBRARY_FILE), mxcCommit: MXC_COMMIT,
    });
  });

  it("pins the same MXC commit as the build script", async () => {
    const script = await import("../../../../scripts/build/command-sandbox.mjs");
    expect(script.MXC_COMMIT).toBe(MXC_COMMIT);
    expect(script.MXC_REPO_URL).toBe(MXC_REPOSITORY);
  });

  it.each([
    { name: "no manifest", prepare: () => { stage(); fs.rmSync(path.join(artifacts, MANIFEST_FILE)); }, code: "helper-manifest-missing" },
    { name: "unparsable manifest", prepare: () => { stage(); fs.writeFileSync(path.join(artifacts, MANIFEST_FILE), "{"); }, code: "helper-manifest-invalid" },
    { name: "wrong schema", prepare: () => stage({ manifest: (m) => { m.schema = 2; } }), code: "helper-manifest-invalid" },
    { name: "manifest without the library", prepare: () => stage({ manifest: (m) => { m.artifacts.pop(); } }), code: "helper-manifest-invalid" },
    { name: "a different MXC commit", prepare: () => stage({ manifest: (m) => { m.mxc.commit = "0".repeat(40); } }), code: "helper-pin-mismatch" },
    { name: "a different repository", prepare: () => stage({ manifest: (m) => { m.mxc.repository = "https://example.com/mxc.git"; } }), code: "helper-pin-mismatch" },
    { name: "missing library", prepare: () => { stage(); fs.rmSync(path.join(artifacts, MXC_LIBRARY_FILE)); }, code: "helper-artifact-missing" },
    { name: "tampered helper (same size)", prepare: () => stage({ helper: "HELPER-bytes" }), code: "helper-artifact-mismatch" },
    { name: "tampered library (different size)", prepare: () => stage({ library: "library-bytes+" }), code: "helper-artifact-mismatch" },
  ])("refuses $name with $code", ({ prepare, code }) => {
    prepare();
    expect(() => verifyHelperArtifacts(artifacts)).toThrowError(expect.objectContaining({ name: "MxcHostError", code }));
    expect(MxcHostError).toBeDefined();
  });
});

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  written: any[] = [];
  constructor(readonly onFrame: (frame: any, child: FakeChild) => void) {
    super();
    let buffer = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); const frame = JSON.parse(line); this.written.push(frame); setImmediate(() => this.onFrame(frame, this)); index = buffer.indexOf("\n"); }
    });
    this.stdin.on("end", () => setImmediate(() => this.emit("close", 0)));
  }
  kill(): boolean { this.killed = true; this.emit("close", 1); return true; }
  frame(id: string, body: Record<string, unknown>): void { this.stdout.write(`${JSON.stringify({ v: 2, executionId: id, ...body })}\n`); }
}

describe("recovery helper frames", () => {
  it.each(["partial", "duplicate", "wrong-id", "wrong-type", "missing-removed"])("refuses %s acknowledgement", async mode => {
    stage();
    const policy = strictPolicyFor("recover-frame");
    const frame = { v: 2, type: "run" as const, executionId: policy.executionId, policy, interpreter: policy.interpreter, argv: ["/c", "unused"], recoverIdentities: [{ pid: 7, startTime: "1" }] };
    const spawnProcess: SpawnProcess = () => new FakeChild((request, child) => {
      const ack: Record<string, unknown> = { v: 2, type: "scratch-recovered", executionId: request.executionId, removed: false };
      if (mode === "wrong-id") ack.executionId = "other";
      if (mode === "wrong-type") ack.type = "cleanup";
      if (mode === "missing-removed") delete ack.removed;
      const line = JSON.stringify(ack);
      child.stdout.write(mode === "partial" ? line : `${line}\n${mode === "duplicate" ? `${line}\n` : ""}`);
    }) as any;
    await expect(recoverHelperScratch(verifyHelperArtifacts(artifacts), host, frame, spawnProcess)).rejects.toThrow();
  });
});

const goodProbe = { type: "probe", ok: true, mxcVersion: "1.0.0", probe: { tier: "base-container", needsDaclAugmentation: false, warnings: [], probes: { baseContainerApiPresent: true } } };
const boundProbe = { ...goodProbe, windowsBuild: "10.0.26100.1234", v: 2, policyVersion: 2, rootBindingVersion: 1, rootBindingMxcCompatible: true };
const rootIdentity = { deviceId: "0".repeat(32), fileId: "1".repeat(32) };
const execProbe = (payload: unknown): ExecFileProcess => (_file, _args, _options, callback) => { callback(null, typeof payload === "string" ? payload : JSON.stringify(payload)); return undefined; };

describe("helper channel and probe", () => {
  it("spawns the staged helper with an explicit environment and relays frames both ways", async () => {
    stage();
    let captured: { file: string; options: any } | undefined;
    const children: FakeChild[] = [];
    const spawnProcess: SpawnProcess = (file, _args, options) => { captured = { file, options }; const child = new FakeChild(() => {}); children.push(child); return child as any; };
    const channel = openHelperChannel(verifyHelperArtifacts(artifacts), host, spawnProcess);
    const received: string[] = [];
    channel.onData((chunk) => received.push(chunk.toString()));
    channel.send('{"v":2}\n');
    children[0].stdout.write("frame\n");
    await new Promise((resolve) => setImmediate(resolve));
    expect(captured?.file).toBe(path.join(artifacts, HELPER_FILE));
    expect(captured?.options.env).toEqual(helperEnvironment(host));
    expect(Object.keys(captured?.options.env)).toEqual(["SystemRoot", "windir", "PATH"]);
    expect(captured?.options.stdio).toEqual(["pipe", "pipe", "ignore"]);
    expect(children[0].written).toEqual([{ v: 2 }]);
    expect(received).toEqual(["frame\n"]);
  });

  it.each([
    { name: "valid probe output", exec: execProbe(goodProbe), expected: { ok: true, mxcVersion: "1.0.0" } },
    { name: "process error", exec: ((_f, _a, _o, cb) => { cb(new Error("timeout"), ""); return undefined; }) as ExecFileProcess, expected: { ok: false } },
    { name: "non-JSON output", exec: execProbe("garbage"), expected: { ok: false, error: "probe output is not JSON" } },
    { name: "wrong object", exec: execProbe({ hello: 1 }), expected: { ok: false, error: "probe output is not a probe object" } },
  ])("probe reports $name", async ({ exec, expected }) => {
    stage();
    expect(await probeHelper(verifyHelperArtifacts(artifacts), host, exec)).toEqual(expect.objectContaining(expected));
  });
});

describe("Windows strict execution with a fake helper", () => {
  const present = new Set([CMD, PWSH]);
  let spawned: FakeChild[];
  let released: number;
  let store: ReceiptStore;
  let behaviour: (frame: any, child: FakeChild) => void;
  const permit = () => ({ release() { released += 1; } });
  const make = (patch: Partial<WindowsCommandSandboxOptions> = {}) => createWindowsCommandSandbox({
    artifactsDirectory: artifacts, host, protectedPaths, receipts: store, fileExists: (file) => present.has(file),
    exec: execProbe(goodProbe),
    spawnProcess: () => { const child = new FakeChild((frame, c) => behaviour(frame, c)); spawned.push(child); return child as any; },
    ...patch,
  });
  const base = { profile: { kind: "level", level: "per-action" } as const, workspaceRoot: "D:\\Work\\Project", executionId: "exec-1", command: "echo hi", timeoutMs: 2000 };
  const completes = (output: string[] = ["hi\n"]) => (frame: any, child: FakeChild) => {
    if (frame.type !== "run") return;
    child.frame(frame.executionId, { type: "started", identity: { pid: 7, startTime: "1" }, denialCoverage: "unavailable" });
    output.forEach((data, seq) => child.frame(frame.executionId, { type: "output", stream: "stdout", seq, dataBase64: Buffer.from(data).toString("base64") }));
    child.frame(frame.executionId, { type: "exit", code: 0, signal: null });
    child.frame(frame.executionId, { type: "cleanup", verified: true });
  };

  beforeEach(() => {
    stage();
    writeAcceptance();
    spawned = []; released = 0;
    store = new ReceiptStore(path.join(dir, "receipts"), Buffer.alloc(32, 9));
    behaviour = completes();
  });

  it.each([
    { name: "old helper", probe: goodProbe, identity: { deviceId: "0".repeat(32), fileId: "1".repeat(32) } },
    { name: "missing IDs", probe: { ...goodProbe, v: 2, policyVersion: 2, rootBindingVersion: 1, rootBindingMxcCompatible: true }, identity: undefined },
    { name: "version mismatch", probe: { ...goodProbe, v: 99, policyVersion: 2, rootBindingVersion: 1, rootBindingMxcCompatible: true }, identity: { deviceId: "0".repeat(32), fileId: "1".repeat(32) } },
    { name: "policy version mismatch", probe: { ...boundProbe, policyVersion: 1 }, identity: rootIdentity },
    { name: "binding version mismatch", probe: { ...boundProbe, rootBindingVersion: 99 }, identity: rootIdentity },
    { name: "unconfirmed MXC compatibility", probe: { ...boundProbe, rootBindingMxcCompatible: false }, identity: rootIdentity },
  ])("refuses_old_or_unbound_helper_before_workload_launch: $name", async ({ probe, identity }) => {
    const result = await make({ exec: execProbe(probe) }).run({ ...base, profile: { kind: "unattended-workspace" }, workspaceIdentity: identity, recheckBeforeLaunch: () => undefined, permit: permit() });
    expect(result).toEqual({ ok: false, code: identity ? "helper-binding-unavailable" : "workspace-identity-required", detail: expect.any(String) });
    expect(spawned.flatMap(child => child.written)).toEqual([]);
    expect(released).toBe(1);
  });

  it.each([
    { name: "no record", change: () => fs.rmSync(path.join(artifacts, "unattended-acceptance.json")) },
    { name: "hash mismatch", change: () => { const r = acceptanceRecord(); r.artifacts[HELPER_FILE] = "0".repeat(64); writeAcceptance(r); } },
    { name: "build mismatch", change: () => { const r = acceptanceRecord(); r.windowsBuild = "10.0.26100.1235"; writeAcceptance(r); } },
    { name: "interpreter skipped", change: () => { const r = acceptanceRecord(); r.interpreters.cmd.status = "skipped"; writeAcceptance(r); } },
    { name: "malformed record", change: () => fs.writeFileSync(path.join(artifacts, "unattended-acceptance.json"), "{") },
  ])("unattended_readiness_requires_matching_containment_acceptance: $name", async ({ change }) => {
    change();
    expect(await make({ exec: execProbe(boundProbe) }).checkReady({ kind: "unattended-workspace" }, "cmd"))
      .toEqual({ ok: false, code: "helper-binding-unavailable", detail: expect.any(String) });
    expect(spawned).toEqual([]);
  });

  it.each([
    { name: "protocol", probe: { ...boundProbe, v: 99 } },
    { name: "policy", probe: { ...boundProbe, policyVersion: 99 } },
    { name: "binding", probe: { ...boundProbe, rootBindingVersion: 99 } },
  ])("record cannot override helper $name mismatch", async ({ probe }) => {
    expect(await make({ exec: execProbe(probe) }).checkReady({ kind: "unattended-workspace" }, "cmd"))
      .toEqual({ ok: false, code: "helper-binding-unavailable", detail: expect.any(String) });
    expect(spawned).toEqual([]);
  });

  it("skipped requested interpreter never launches or falls back to qualified CMD", async () => {
    const record = acceptanceRecord(); record.interpreters.powershell7.status = "skipped"; writeAcceptance(record);
    const result = await make({ exec: execProbe(boundProbe) }).run({ ...base, profile: { kind: "unattended-workspace" }, interpreter: "powershell7", workspaceIdentity: rootIdentity, recheckBeforeLaunch: () => undefined, permit: permit() });
    expect(result).toEqual({ ok: false, code: "helper-binding-unavailable", detail: expect.any(String) });
    expect(spawned).toEqual([]); expect(released).toBe(1);
  });

  it("matching containment acceptance allows unavailable denial coverage", async () => {
    expect(await make({ exec: execProbe(boundProbe) }).checkReady({ kind: "unattended-workspace" }, "cmd"))
      .toEqual({ ok: true, mxcVersion: "1.0.0" });
  });

  it("strict_readiness_remains_unavailable_without_held_directory_MXC_acceptance", async () => {
    expect(await make({ exec: execProbe({ ...boundProbe, rootBindingMxcCompatible: false }) }).checkReady({ kind: "unattended-workspace" }))
      .toEqual({ ok: false, code: "helper-binding-unavailable", detail: expect.any(String) });
    expect(spawned).toEqual([]);
  });

  it("revoked_while_queued_never_receives_launch_commit", async () => {
    let firstChild: FakeChild | undefined;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    behaviour = (_frame, child) => { firstChild = child; started(); };
    const strict = { ...base, profile: { kind: "unattended-workspace" } as const, workspaceIdentity: rootIdentity, recheckBeforeLaunch: () => undefined };
    const sandbox = make({ exec: execProbe(boundProbe) });
    const first = sandbox.run({ ...strict, permit: permit() });
    await waiting;
    let revoked = false;
    const second = sandbox.run({ ...strict, executionId: "queued", recheckBeforeLaunch: () => revoked ? "grant-revoked" : undefined, permit: permit() });
    await new Promise(resolve => setImmediate(resolve));
    revoked = true;
    completes()({ type: "run", executionId: base.executionId }, firstChild!);
    await first;
    const result = await second;
    expect(result).toMatchObject({ ok: true, result: { outcome: { code: "grant-revoked", effect: "not_applied" }, permitReleased: true } });
    expect(spawned.flatMap(child => child.written).filter(frame => frame.executionId === "queued")).toEqual([]);
    expect(released).toBe(2);
  });

  it("sends_the_canonical_grant_root_and_opaque_identity_with_a_matching_helper", async () => {
    await make({ exec: execProbe(boundProbe) }).run({ ...base, profile: { kind: "unattended-workspace" }, workspaceIdentity: rootIdentity, recheckBeforeLaunch: () => undefined, permit: permit() });
    expect(spawned[0].written[0].policy.workspace).toEqual({ root: base.workspaceRoot, access: "read-write", identity: rootIdentity });
    expect(spawned[0].written[0].v).toBe(2);
    expect(released).toBe(1);
  });

  it("revoked_during_preflight_never_receives_launch_commit", async () => {
    let revoked = false;
    const result = await make({ exec: (_file, _args, _options, callback) => {
      revoked = true;
      callback(null, JSON.stringify(boundProbe));
    } }).run({ ...base, profile: { kind: "unattended-workspace" }, workspaceIdentity: rootIdentity, recheckBeforeLaunch: () => revoked ? "grant-revoked" : undefined, permit: permit() });
    expect(result).toMatchObject({ ok: true, result: { outcome: { code: "grant-revoked", effect: "not_applied", cleanup: "verified" }, permitReleased: true } });
    expect(spawned.flatMap(child => child.written)).toEqual([]);
  });

  it("cancellation_during_the_final_recheck_never_sends_run_or_stop", async () => {
    const controller = new AbortController();
    const result = await make({ exec: execProbe(boundProbe) }).run({ ...base, profile: { kind: "unattended-workspace" }, workspaceIdentity: rootIdentity, signal: controller.signal,
      recheckBeforeLaunch: () => { controller.abort(); return undefined; }, permit: permit() });
    expect(result).toMatchObject({ ok: true, result: { outcome: { code: "cancelled-before-launch", effect: "not_applied" }, permitReleased: true } });
    expect(spawned.flatMap(child => child.written)).toEqual([]);
  });

  it.each([
    { name: "ordinary command", command: "echo hi", built: `${POWERSHELL_UTF8_PREAMBLE}echo hi` },
    { name: "using header", command: "using namespace System.Text\n'hi'", built: `using namespace System.Text\n${POWERSHELL_UTF8_PREAMBLE}'hi'` },
    { name: "attributed param header", command: "[CmdletBinding()] param($x='hi')\n$x", built: `[CmdletBinding()] param($x='hi')\n${POWERSHELL_UTF8_PREAMBLE}$x` },
  ])("sends $name through the first official interpreter with exact path mapping and releases the permit after verified cleanup", async ({ command, built }) => {
    const result = await make().run({ ...base, command, permit: permit() });
    expect(result).toEqual({ ok: true, result: expect.objectContaining({
      outcome: expect.objectContaining({ kind: "completed", effect: "applied", cleanup: "verified", denialCoverage: "unavailable" }),
      output: { stdout: "hi\n", stderr: "", truncated: false }, permitReleased: true,
    }) });
    expect(released).toBe(1);
    const run = spawned[0].written[0];
    expect(run).toEqual(expect.objectContaining({
      type: "run", executionId: "exec-1",
      interpreter: { kind: "powershell7", executable: PWSH },
      argv: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", built],
    }));
    expect(run.policy).toEqual(expect.objectContaining({
      lane: "strict", fallback: "never", network: { mode: "deny-all" },
      readOnlyPaths: ["C:\\Program Files\\PowerShell\\7"],
      readWritePaths: ["D:\\Work\\Project", "D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-1"],
    }));
    expect(JSON.stringify(run)).not.toMatch(/proxy/i);
  });

  it("falls back to CMD when PowerShell 7 is not installed and sends the /d /s /c form", async () => {
    present.delete(PWSH);
    try {
      await make().run({ ...base, permit: permit() });
    } finally { present.add(PWSH); }
    expect(spawned[0].written[0]).toEqual(expect.objectContaining({ interpreter: { kind: "cmd", executable: CMD }, argv: ["/d", "/s", "/c", "echo hi"] }));
  });

  it("refuses without spawning anything and releases the permit when the native capability is missing", async () => {
    const weak = { ...goodProbe, probe: { ...goodProbe.probe, needsDaclAugmentation: true } };
    const result = await make({ exec: execProbe(weak) }).run({ ...base, permit: permit() });
    expect(result).toEqual({ ok: false, code: "backend-dacl-augmentation-required", detail: expect.any(String) });
    expect(spawned).toHaveLength(0);
    expect(released).toBe(1);
    expect(store.read("exec-1")).toEqual({ state: "missing" });
  });

  it.each([
    { name: "tampered helper", prepare: () => stage({ helper: "evil" }), code: "helper-artifact-mismatch" },
    { name: "wrong pin", prepare: () => stage({ manifest: (m) => { m.mxc.commit = "1".repeat(40); } }), code: "helper-pin-mismatch" },
  ])("refuses a $name before launching ($code)", async ({ prepare, code }) => {
    prepare();
    expect(await make().run({ ...base, permit: permit() })).toEqual(expect.objectContaining({ ok: false, code }));
    expect(spawned).toHaveLength(0);
    expect(released).toBe(1);
  });

  it.each([
    { name: "Store PowerShell", patch: { interpreter: "powershell7-store" as const }, code: "interpreter-full-access-only" },
    { name: "Git Bash path", patch: { interpreter: { executable: "C:\\Program Files\\Git\\usr\\bin\\bash.exe" } }, code: "interpreter-full-access-only" },
    { name: "full-access profile", patch: { profile: { kind: "level", level: "full" } as const }, code: "full-access-is-direct" },
    { name: "a drive-root workspace", patch: { workspaceRoot: "D:\\" }, code: "workspace-too-broad" },
    { name: "cwd outside the workspace", patch: { cwd: "D:\\Work\\Other" }, code: "cwd-outside-workspace" },
    { name: "an unusable execution id", patch: { executionId: "a/b" }, code: "invalid-execution-id" },
    { name: "an empty command", patch: { command: "" }, code: "command-invalid" },
  ])("refuses $name with $code and never launches", async ({ patch, code }) => {
    const result = await make().run({ ...base, ...patch, permit: permit() });
    expect(result).toEqual(expect.objectContaining({ ok: false, code }));
    expect(spawned).toHaveLength(0);
    expect(released).toBe(1);
  });

  describe("early refusals consult the prior receipt for the same execution id", () => {
    const writeReceipt = (phase: "intent" | "started" | "terminal" | "terminal-unverified"): void => {
      const policy = strictPolicyFor("exec-1");
      store.writeIntent(policy);
      if (phase === "intent") return;
      if (phase === "started") { store.writeStarted(policy, { identity: { pid: 7, startTime: "1" }, denialCoverage: "unavailable" }); return; }
      store.writeTerminal(policy, { kind: "completed", effect: "applied", stopReason: "exited", exitCode: 0, signal: null, cleanup: phase === "terminal" ? "verified" : "unverified", denialCoverage: "unavailable" });
    };
    const refusals = [
      { name: "empty argv", patch: { command: "" }, code: "command-invalid", prepare: () => {} },
      { name: "interpreter missing", patch: {}, code: "interpreter-unavailable", prepare: () => { present.delete(PWSH); present.delete(CMD); } },
      { name: "capability check failed", patch: {}, code: "backend-dacl-augmentation-required", prepare: () => {} },
    ];
    const priors = [
      { prior: "intent", retained: true }, { prior: "started", retained: true }, { prior: "terminal-unverified", retained: true },
      { prior: "corrupt", retained: true }, { prior: "unreadable", retained: true }, { prior: "terminal", retained: false },
    ] as const;
    const cases = refusals.flatMap((refusal) => priors.map((prior) => ({ ...refusal, ...prior })));

    it.each(cases)("$name with a $prior receipt: permit retained = $retained, helper never spawned, receipt untouched", async ({ patch, code, prepare, prior, retained }) => {
      const file = path.join(dir, "receipts", "exec-1.json");
      let receipts: any = store;
      if (prior === "corrupt") { fs.mkdirSync(path.join(dir, "receipts"), { recursive: true }); fs.writeFileSync(file, "garbage"); }
      else if (prior === "unreadable") receipts = { ...store, read: () => { throw new Error("EIO"); }, writeIntent: () => { throw new Error("must not write"); } };
      else writeReceipt(prior);
      const before = prior === "unreadable" ? undefined : fs.readFileSync(file);
      const exec = code === "backend-dacl-augmentation-required" ? execProbe({ ...goodProbe, probe: { ...goodProbe.probe, needsDaclAugmentation: true } }) : execProbe(goodProbe);
      try {
        prepare();
        const result = await make({ receipts, exec }).run({ ...base, ...patch, permit: permit() });
        if (retained) {
          expect(result).toEqual({ ok: true, result: expect.objectContaining({
            outcome: expect.objectContaining({ kind: "unknown", effect: "unknown", cleanup: "unverified" }), permitReleased: false,
          }) });
          expect(released).toBe(0);
        } else {
          expect(result).toEqual({ ok: false, code, detail: expect.any(String) });
          expect(released).toBe(1);
        }
      } finally { present.add(PWSH); present.add(CMD); }
      expect(spawned).toHaveLength(0);
      if (before) expect(fs.readFileSync(file).equals(before)).toBe(true);
    });
  });

  it("read-only profile reaches the helper with the workspace read-only and only scratch writable", async () => {
    await make().run({ ...base, profile: { kind: "level", level: "read-only" }, permit: permit() });
    expect(spawned[0].written[0].policy).toEqual(expect.objectContaining({
      workspace: { root: "D:\\Work\\Project", access: "read-only" },
      readWritePaths: ["D:\\Work\\Project\\.firefly-sandbox-tmp\\exec-1"],
    }));
  });

  it("bounds output at the configured limit and marks it truncated", async () => {
    behaviour = completes(["a".repeat(50), "b".repeat(50)]);
    const result = await make({ maxOutputBytes: 60 }).run({ ...base, permit: permit() });
    expect(result).toEqual({ ok: true, result: expect.objectContaining({ output: { stdout: "a".repeat(50) + "b".repeat(10), stderr: "", truncated: true } }) });
  });

  it("cancellation sends a stop frame, reports cancelled and holds the permit until cleanup is verified", async () => {
    const controller = new AbortController();
    behaviour = (frame, child) => {
      if (frame.type === "run") child.frame(frame.executionId, { type: "started", identity: { pid: 7, startTime: "1" }, denialCoverage: "unavailable" });
      if (frame.type === "stop") {
        child.frame(frame.executionId, { type: "exit", code: null, signal: "killed" });
        child.frame(frame.executionId, { type: "cleanup", verified: true });
      }
    };
    const pending = make().run({ ...base, signal: controller.signal, permit: permit() });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(released).toBe(0);
    controller.abort();
    const result = await pending;
    expect(spawned[0].written.map((frame) => frame.type)).toEqual(["run", "stop"]);
    expect(spawned[0].written[1]).toEqual(expect.objectContaining({ type: "stop", reason: "cancelled" }));
    expect(result).toEqual({ ok: true, result: expect.objectContaining({ outcome: expect.objectContaining({ stopReason: "cancelled", cleanup: "verified" }), permitReleased: true }) });
    expect(released).toBe(1);
  });

  it("recovery uses the same stage, explicit mode and run frame and persists unknown cleanup", async () => {
    const calls: Array<{ file: string; args: readonly string[]; cwd: string }> = [];
    const result = await make({ spawnProcess: (file, args, options) => {
      calls.push({ file, args, cwd: options.cwd });
      const child = new FakeChild((frame, c) => {
        if (args.length === 0) {
          c.frame(frame.executionId, { type: "started", identity: { pid: 7, startTime: "1" }, denialCoverage: "unavailable" });
          c.emit("close", 1);
        } else {
          expect(args).toEqual(["--recover-scratch"]);
          expect(frame).toEqual({ ...spawned[0].written[0], recoverIdentities: [{ pid: 7, startTime: "1" }] });
          c.frame(frame.executionId, { type: "scratch-recovered", removed: true });
        }
      });
      spawned.push(child); return child as any;
    } }).run({ ...base, permit: permit() });
    expect(calls).toEqual([
      { file: path.join(artifacts, HELPER_FILE), args: [], cwd: artifacts },
      { file: path.join(artifacts, HELPER_FILE), args: ["--recover-scratch"], cwd: artifacts },
    ]);
    expect(result).toMatchObject({ ok: true, result: { outcome: { effect: "unknown", exitCode: null, cleanup: "verified-by-recovery" }, permitReleased: true } });
    expect(store.read(base.executionId)).toMatchObject({ state: "valid", receipt: { phase: "terminal", terminal: { effect: "unknown", cleanup: "verified-by-recovery" } } });
    expect(released).toBe(1);
  });

  it("a helper that dies after launch yields unknown, keeps the permit, and never replays", async () => {
    behaviour = (frame, child) => {
      if (frame.type === "run") { child.frame(frame.executionId, { type: "started", identity: { pid: 7, startTime: "1" }, denialCoverage: "unavailable" }); child.stdout.end(); child.emit("close", 1); }
    };
    const result = await make().run({ ...base, permit: permit() });
    expect(result).toEqual({ ok: true, result: expect.objectContaining({ outcome: expect.objectContaining({ kind: "unknown", effect: "unknown", code: "helper-eof" }), permitReleased: false }) });
    expect(released).toBe(0);
    const again = await make().run({ ...base, permit: permit() });
    expect(again).toEqual({ ok: true, result: expect.objectContaining({ outcome: expect.objectContaining({ kind: "unknown", code: "execution-already-recorded" }) }) });
    expect(spawned).toHaveLength(2);
    expect(spawned[1].written[0].recoverIdentities).toEqual([{ pid: 7, startTime: "1" }]);
  });

  it("the helper's typed pre-launch refusal becomes a not_applied infrastructure failure", async () => {
    behaviour = (frame, child) => {
      if (frame.type === "run") child.frame(frame.executionId, { type: "error", code: "backend-unavailable", phase: "setup", launched: false, message: "capability check failed" });
    };
    const result = await make().run({ ...base, permit: permit() });
    expect(result).toEqual({ ok: true, result: expect.objectContaining({ outcome: expect.objectContaining({ kind: "infrastructure-failure", effect: "not_applied", code: "backend-unavailable" }) }) });
    expect(released).toBe(1);
  });
});
