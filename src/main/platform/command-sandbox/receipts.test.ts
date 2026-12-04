import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveCommandSandboxPolicy, type CommandSandboxPolicy } from "./policy";
import type { CommandOutcome } from "./protocol";
import { ReceiptStore, policyDigest } from "./receipts";

const key = Buffer.alloc(32, 7);
const makePolicy = (executionId: string): CommandSandboxPolicy => {
  const decision = deriveCommandSandboxPolicy({
    profile: { kind: "level", level: "per-action" },
    host: { platform: "win32", arch: "x64", windowsBuild: 26100, systemRoot: "C:\\Windows", programFiles: "C:\\Program Files" },
    workspaceRoot: "D:\\Work\\Project", executionId, runtimeReadOnlyPaths: [],
    interpreter: { kind: "cmd", executable: "C:\\Windows\\System32\\cmd.exe" },
    protectedPaths: { dataDir: "C:\\Data", installDir: "C:\\Install", helperPaths: ["C:\\Helper"] },
  });
  if (!decision.ok) throw new Error(decision.code);
  return decision.policy;
};
const completed: CommandOutcome = { kind: "completed", effect: "applied", stopReason: "exited", exitCode: 0, signal: null, cleanup: "verified", denialCoverage: "trusted" };
const identity = { pid: 42, startTime: "2026-11-28T00:00:00Z" };

let dir: string;
let store: ReceiptStore;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "receipts-")); store = new ReceiptStore(dir, key); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const file = (id: string) => path.join(dir, `${id}.json`);
const tamper = (id: string, edit: (value: Record<string, any>) => void) => {
  const value = JSON.parse(fs.readFileSync(file(id), "utf8"));
  edit(value);
  fs.writeFileSync(file(id), JSON.stringify(value));
};

describe("receipt lifecycle", () => {
  it("changing_the_canonical_root_or_either_native_id_changes_the_policy_digest", () => {
    const policy = makePolicy("bound");
    const bound: CommandSandboxPolicy = { ...policy, profile: "unattended-workspace", workspace: { ...policy.workspace, identity: { deviceId: "0".repeat(32), fileId: "1".repeat(32) } } };
    const digest = policyDigest(bound);
    for (const workspace of [
      { ...bound.workspace, root: "D:\\Other" },
      { ...bound.workspace, identity: { ...bound.workspace.identity!, deviceId: "2".repeat(32) } },
      { ...bound.workspace, identity: { ...bound.workspace.identity!, fileId: "3".repeat(32) } },
    ]) expect(policyDigest({ ...bound, workspace })).not.toBe(digest);
    expect(policyDigest(JSON.parse(JSON.stringify(bound)))).toBe(digest);
  });
  it("records intent, started identity and terminal outcome as three ordered phases", () => {
    const policy = makePolicy("e1");
    expect(store.read("e1")).toEqual({ state: "missing" });
    store.writeIntent(policy);
    expect(store.read("e1")).toMatchObject({ state: "valid", receipt: { phase: "intent", launchAttempted: true, executionId: "e1" } });
    store.writeStarted(policy, { identity, denialCoverage: "trusted" });
    expect(store.read("e1")).toMatchObject({ state: "valid", receipt: { phase: "started", started: { identity } } });
    store.writeTerminal(policy, completed);
    expect(store.read("e1")).toMatchObject({ state: "valid", receipt: { phase: "terminal", started: { identity }, terminal: { outcome: "completed", exitCode: 0, cleanup: "verified" } } });
  });

  it("allows a terminal receipt without a started record for launches that never began", () => {
    const policy = makePolicy("e2");
    store.writeIntent(policy);
    store.writeTerminal(policy, { ...completed, kind: "infrastructure-failure", effect: "not_applied", exitCode: null, code: "backend-unavailable" });
    expect(store.read("e2")).toMatchObject({ state: "valid", receipt: { phase: "terminal", terminal: { outcome: "infrastructure-failure", effect: "not_applied", code: "backend-unavailable" } } });
  });

  it("refuses a second intent for the same execution id and keeps the original receipt", () => {
    const policy = makePolicy("e3");
    store.writeIntent(policy);
    const before = fs.readFileSync(file("e3"), "utf8");
    expect(() => store.writeIntent(policy)).toThrow("RECEIPT_ALREADY_EXISTS");
    expect(fs.readFileSync(file("e3"), "utf8")).toBe(before);
  });

  it("refuses to move a receipt backwards or to write a phase without its predecessor", () => {
    const policy = makePolicy("e4");
    expect(() => store.writeStarted(policy, { identity, denialCoverage: "trusted" })).toThrow("RECEIPT_PREVIOUS_INVALID");
    store.writeIntent(policy);
    store.writeTerminal(policy, completed);
    expect(() => store.writeStarted(policy, { identity, denialCoverage: "trusted" })).toThrow("RECEIPT_PHASE_REGRESSION");
  });

  it("rejects an execution id that could escape the receipt directory", () => {
    expect(() => store.read("..\\evil")).toThrow("RECEIPT_EXECUTION_ID_INVALID");
    expect(() => store.read("a/b")).toThrow("RECEIPT_EXECUTION_ID_INVALID");
  });
});

describe("untrusted receipts are never treated as results", () => {
  const tamperCases: Array<{ name: string; edit: (value: Record<string, any>) => void; reason: string }> = [
    { name: "edited exit code (forged)", edit: (v) => { v.terminal.exitCode = 5; v.terminal.outcome = "command-failure"; }, reason: "forged" },
    { name: "swapped process identity (forged)", edit: (v) => { v.started.identity.pid = 9999; }, reason: "forged" },
    { name: "wrong mac (forged)", edit: (v) => { v.mac = "00".repeat(32); }, reason: "forged" },
    { name: "non-hex mac (forged)", edit: (v) => { v.mac = "zz"; }, reason: "forged" },
    { name: "missing required field (corrupt)", edit: (v) => { delete v.policyDigest; }, reason: "corrupt" },
    { name: "phase terminal without terminal record (corrupt)", edit: (v) => { delete v.terminal; }, reason: "corrupt" },
  ];
  it.each(tamperCases)("$name is rejected as $reason", ({ edit, reason }) => {
    const policy = makePolicy("t1");
    store.writeIntent(policy);
    store.writeStarted(policy, { identity, denialCoverage: "trusted" });
    store.writeTerminal(policy, completed);
    tamper("t1", edit);
    expect(store.read("t1")).toEqual({ state: "invalid", reason });
  });

  it("rejects truncated JSON as corrupt", () => {
    fs.writeFileSync(file("t2"), '{"receiptVersion":1,');
    expect(store.read("t2")).toEqual({ state: "invalid", reason: "corrupt" });
  });

  it("rejects a receipt copied under another execution id as a mismatch", () => {
    const policy = makePolicy("orig");
    store.writeIntent(policy);
    fs.copyFileSync(file("orig"), file("copy"));
    expect(store.read("copy")).toEqual({ state: "invalid", reason: "mismatch" });
  });

  it("rejects a correctly signed receipt from an older receipt version as stale", () => {
    const policy = makePolicy("old");
    store.writeIntent(policy);
    const mutated = JSON.parse(fs.readFileSync(file("old"), "utf8"));
    mutated.receiptVersion = 0;
    const { mac: _mac, ...body } = mutated;
    // 用同一个密钥重新签名，模拟真实的旧版本收据。
    const signer = store as unknown as { mac(body: unknown): string };
    mutated.mac = signer.mac(body);
    fs.writeFileSync(file("old"), JSON.stringify(mutated));
    expect(store.read("old")).toEqual({ state: "invalid", reason: "stale" });
  });

  it("does not accept a receipt signed with a different key", () => {
    const policy = makePolicy("k1");
    new ReceiptStore(dir, Buffer.alloc(32, 9)).writeIntent(policy);
    expect(store.read("k1")).toEqual({ state: "invalid", reason: "forged" });
  });

  it("does not overwrite an invalid existing receipt when advancing", () => {
    const policy = makePolicy("t3");
    store.writeIntent(policy);
    tamper("t3", (v) => { v.mac = "00".repeat(32); });
    const before = fs.readFileSync(file("t3"), "utf8");
    expect(() => store.writeTerminal(policy, completed)).toThrow("RECEIPT_PREVIOUS_INVALID");
    expect(fs.readFileSync(file("t3"), "utf8")).toBe(before);
  });

  it("refuses a terminal write whose policy digest differs from the intent", () => {
    store.writeIntent(makePolicy("t4"));
    const other = { ...makePolicy("t4"), cwd: "D:\\Work\\Project\\sub" };
    expect(() => store.writeTerminal(other, completed)).toThrow("RECEIPT_POLICY_MISMATCH");
  });
});

describe("restart recovery", () => {
  it("reports recorded terminal outcomes and unknown for everything else, never asking to replay", () => {
    const done = makePolicy("a-done");
    store.writeIntent(done); store.writeStarted(done, { identity, denialCoverage: "trusted" }); store.writeTerminal(done, completed);
    const started = makePolicy("b-started");
    store.writeIntent(started); store.writeStarted(started, { identity, denialCoverage: "trusted" });
    store.writeIntent(makePolicy("c-intent"));
    store.writeIntent(makePolicy("d-forged"));
    tamper("d-forged", (v) => { v.mac = "00".repeat(32); });
    fs.writeFileSync(file("e-corrupt"), "garbage");
    fs.writeFileSync(path.join(dir, "notes.txt"), "ignored");

    expect(store.recover()).toEqual([
      { executionId: "a-done", outcome: "recorded", terminal: expect.objectContaining({ outcome: "completed" }), replay: false },
      { executionId: "b-started", outcome: "unknown", reason: "no-terminal-record", replay: false },
      { executionId: "c-intent", outcome: "unknown", reason: "no-terminal-record", replay: false },
      { executionId: "d-forged", outcome: "unknown", reason: "forged", replay: false },
      { executionId: "e-corrupt", outcome: "unknown", reason: "corrupt", replay: false },
    ]);
  });

  it("returns an empty list when the receipt directory does not exist yet", () => {
    expect(new ReceiptStore(path.join(dir, "missing"), key).recover()).toEqual([]);
  });

  it("blocks re-running an execution id after restart: a fresh store sees the old receipt and refuses a new intent", () => {
    store.writeIntent(makePolicy("r1"));
    const restarted = new ReceiptStore(dir, key);
    expect(restarted.read("r1")).toMatchObject({ state: "valid" });
    expect(() => restarted.writeIntent(makePolicy("r1"))).toThrow("RECEIPT_ALREADY_EXISTS");
  });
});
