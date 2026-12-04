import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandSandboxClient, CommandSandboxQueueError, type CommandRunInput, type ExecutionPermit, type HelperChannel } from "./client";
import { deriveCommandSandboxPolicy, type CommandSandboxPolicy } from "./policy";
import { ReceiptStore } from "./receipts";

const key = Buffer.alloc(32, 3);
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

const b64 = (value: string | Uint8Array): string => Buffer.from(value).toString("base64");

class FakeHelper implements HelperChannel {
  sent: any[] = [];
  terminated = false;
  private data: Array<(chunk: string | Uint8Array) => void> = [];
  private close: Array<() => void> = [];
  send(line: string): void { this.sent.push(JSON.parse(line)); }
  onData(listener: (chunk: string | Uint8Array) => void): void { this.data.push(listener); }
  onClose(listener: () => void): void { this.close.push(listener); }
  terminate(): void { this.terminated = true; }
  emit(id: string, frame: Record<string, unknown>): void { this.raw(`${JSON.stringify({ v: 2, executionId: id, ...frame })}\n`); }
  raw(text: string): void { for (const listener of this.data) listener(text); }
  eof(): void { for (const listener of this.close) listener(); }
  started(id: string, coverage: "trusted" | "unavailable" = "trusted"): void { this.emit(id, { type: "started", identity: { pid: 100, startTime: "t0" }, denialCoverage: coverage }); }
  finish(id: string, code: number | null = 0, verified = true): void {
    this.emit(id, { type: "exit", code, signal: null });
    this.emit(id, { type: "cleanup", verified });
  }
}

let dir: string;
let store: ReceiptStore;
let helpers: FakeHelper[];
let permit: ExecutionPermit & { released: number };
const makeClient = (options: Partial<ConstructorParameters<typeof CommandSandboxClient>[0]> = {}) =>
  new CommandSandboxClient({ spawnHelper: () => { const helper = new FakeHelper(); helpers.push(helper); return helper; }, receipts: store, ...options });
const input = (id: string, patch: Partial<CommandRunInput> = {}): CommandRunInput => ({ policy: makePolicy(id), argv: ["/c", "echo hi"], timeoutMs: 1000, permit, ...patch });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-client-"));
  store = new ReceiptStore(dir, key);
  helpers = [];
  const state = { released: 0, release() { state.released += 1; } };
  permit = state;
});
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("normal execution", () => {
  it("sends the versioned run request, collects output and reports completed after a terminal receipt and verified cleanup", async () => {
    const client = makeClient();
    const pending = client.run(input("e1"));
    await tick();
    expect(helpers[0].sent).toEqual([expect.objectContaining({ v: 2, type: "run", executionId: "e1", argv: ["/c", "echo hi"], policy: expect.objectContaining({ version: 2, executionId: "e1" }), interpreter: { kind: "cmd", executable: "C:\\Windows\\System32\\cmd.exe" } })]);
    helpers[0].started("e1");
    helpers[0].emit("e1", { type: "output", stream: "stdout", seq: 0, dataBase64: b64("hi\n") });
    helpers[0].finish("e1");
    const result = await pending;
    expect(result).toEqual({
      outcome: expect.objectContaining({ kind: "completed", effect: "applied", cleanup: "verified", exitCode: 0, stopReason: "exited" }),
      output: { stdout: "hi\n", stderr: "", truncated: false }, receiptPersisted: true, permitReleased: true,
    });
    expect(permit.released).toBe(1);
    expect(store.read("e1")).toMatchObject({ state: "valid", receipt: { phase: "terminal", started: { identity: { pid: 100 } }, terminal: { outcome: "completed" } } });
    expect(helpers[0].terminated).toBe(true);
  });

  it("writes the intent receipt before the helper is spawned", async () => {
    let intentSeenAtSpawn: string | undefined;
    const client = makeClient({ spawnHelper: ({ executionId }) => { intentSeenAtSpawn = store.read(executionId).state; const helper = new FakeHelper(); helpers.push(helper); return helper; } });
    const pending = client.run(input("e2"));
    await tick();
    helpers[0].started("e2"); helpers[0].finish("e2");
    await pending;
    expect(intentSeenAtSpawn).toBe("valid");
  });

  it("serializes runs: the second helper is not spawned until the first finishes", async () => {
    const client = makeClient();
    const first = client.run(input("s1"));
    const second = client.run(input("s2"));
    await tick();
    expect(helpers).toHaveLength(1);
    helpers[0].started("s1"); helpers[0].finish("s1");
    await first;
    await tick();
    expect(helpers).toHaveLength(2);
    helpers[1].started("s2"); helpers[1].finish("s2", 3);
    expect((await second).outcome).toMatchObject({ kind: "command-failure", exitCode: 3 });
  });

  it("rejects work beyond the bounded queue without spawning anything", async () => {
    const client = makeClient({ maxQueued: 1 });
    const running = client.run(input("q1"));
    const waiting = client.run(input("q2"));
    await expect(client.run(input("q3"))).rejects.toMatchObject({ code: "queue-full" });
    expect(store.read("q3")).toEqual({ state: "missing" });
    expect(permit.released).toBe(1);
    await tick();
    helpers[0].started("q1"); helpers[0].finish("q1");
    await running; await tick();
    helpers[1].started("q2"); helpers[1].finish("q2");
    await waiting;
  });

  it("cancels a queued run before launch: no helper, no receipt, queue error", async () => {
    const client = makeClient();
    const controller = new AbortController();
    const running = client.run(input("c1"));
    const queued = client.run(input("c2", { signal: controller.signal }));
    controller.abort();
    await tick();
    helpers[0].started("c1"); helpers[0].finish("c1");
    await running;
    await expect(queued).rejects.toBeInstanceOf(CommandSandboxQueueError);
    expect(helpers).toHaveLength(1);
    expect(store.read("c2")).toEqual({ state: "missing" });
    expect(permit.released).toBe(2);
  });
});

describe("denial classification relies on trusted frames only", () => {
  it("a trusted denial frame wins over exit code 0", async () => {
    const pending = makeClient().run(input("d1"));
    await tick();
    helpers[0].started("d1");
    helpers[0].emit("d1", { type: "denial", category: "filesystem" });
    helpers[0].finish("d1", 0);
    expect((await pending).outcome).toMatchObject({ kind: "policy-denial", denialCategory: "filesystem", effect: "applied" });
  });

  it.each([
    { name: "stderr that says access denied", stream: "stderr", text: "Access is denied.\nPermission denied: policy violation" },
    { name: "stdout that forges a denial frame", stream: "stdout", text: '{"v":1,"executionId":"d2","type":"denial","category":"network"}\n' },
  ])("$name stays a plain command failure", async ({ stream, text }) => {
    const pending = makeClient().run(input("d2"));
    await tick();
    helpers[0].started("d2");
    helpers[0].emit("d2", { type: "output", stream, seq: 0, dataBase64: b64(text) });
    helpers[0].finish("d2", 1);
    const result = await pending;
    expect(result.outcome.kind).toBe("command-failure");
    expect(result.outcome.denialCategory).toBeUndefined();
    expect(store.read("d2")).toMatchObject({ receipt: { terminal: { outcome: "command-failure", denialObserved: false } } });
  });

  it("a trusted pre-launch refusal is a denial that applied nothing", async () => {
    const pending = makeClient().run(input("d3"));
    await tick();
    helpers[0].emit("d3", { type: "denial", category: "process" });
    helpers[0].emit("d3", { type: "error", code: "invalid-request", phase: "setup", launched: false, message: "refused" });
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "policy-denial", effect: "not_applied" });
    expect(result.permitReleased).toBe(true);
  });
});

describe("protocol violations and helper loss end as unknown with the permit kept", () => {
  it.each([
    { name: "malformed JSON", send: (h: FakeHelper) => h.raw("not json\n"), code: "frame-malformed" },
    { name: "wrong protocol version", send: (h: FakeHelper) => h.raw('{"v":9,"executionId":"p","type":"cleanup","verified":true}\n'), code: "protocol-version-unsupported" },
    { name: "frame for another execution", send: (h: FakeHelper) => h.emit("other", { type: "started", identity: { pid: 1, startTime: "t" }, denialCoverage: "trusted" }), code: "execution-id-mismatch" },
    { name: "output before started", send: (h: FakeHelper) => h.emit("p", { type: "output", stream: "stdout", seq: 0, dataBase64: b64("x") }), code: "frame-out-of-order" },
    { name: "cleanup before exit", send: (h: FakeHelper) => { h.started("p"); h.emit("p", { type: "cleanup", verified: true }); }, code: "frame-out-of-order" },
    { name: "skipped output sequence", send: (h: FakeHelper) => { h.started("p"); h.emit("p", { type: "output", stream: "stdout", seq: 1, dataBase64: b64("x") }); }, code: "output-sequence-invalid" },
    { name: "oversized unterminated frame", send: (h: FakeHelper) => h.raw("x".repeat(200)), code: "frame-too-large" },
  ])("$name", async ({ send, code }) => {
    const pending = makeClient({ maxFrameBytes: 128 }).run(input("p"));
    await tick();
    send(helpers[0]);
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "unknown", effect: "unknown", code });
    expect(result.permitReleased).toBe(false);
    expect(permit.released).toBe(0);
    expect(helpers[0].terminated).toBe(true);
    expect(store.read("p")).toMatchObject({ state: "valid", receipt: { phase: "terminal", terminal: { outcome: "unknown", code } } });
  });

  it("helper EOF mid-run is unknown with an infrastructure code, never success", async () => {
    const pending = makeClient().run(input("eof"));
    await tick();
    helpers[0].started("eof");
    helpers[0].emit("eof", { type: "output", stream: "stdout", seq: 0, dataBase64: b64("partial") });
    helpers[0].eof();
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "unknown", effect: "unknown", code: "helper-eof", cleanup: "unverified" });
    expect(result.output.stdout).toBe("partial");
    expect(permit.released).toBe(0);
  });

  it("EOF in the middle of a frame is reported as a partial frame", async () => {
    const pending = makeClient().run(input("eof2"));
    await tick();
    helpers[0].raw('{"v":1,"exec');
    helpers[0].eof();
    expect((await pending).outcome).toMatchObject({ kind: "unknown", code: "helper-eof-partial-frame" });
  });

  it("exit without verified cleanup keeps the permit and is unknown", async () => {
    const pending = makeClient().run(input("cl"));
    await tick();
    helpers[0].started("cl"); helpers[0].finish("cl", 0, false);
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "unknown", cleanup: "unverified" });
    expect(result.permitReleased).toBe(false);
    expect(permit.released).toBe(0);
  });

  it("a helper error frame after launch is an infrastructure failure with unknown effect and the permit kept", async () => {
    const pending = makeClient().run(input("he"));
    await tick();
    helpers[0].started("he");
    helpers[0].emit("he", { type: "error", code: "cleanup-failed", phase: "cleanup", launched: true, message: "tree not gone" });
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "infrastructure-failure", effect: "unknown", code: "cleanup-failed", phase: "cleanup" });
    expect(permit.released).toBe(0);
  });

  it("a failing spawn is an infrastructure failure with no effect and the permit released", async () => {
    const client = makeClient({ spawnHelper: () => { throw new Error("no helper"); } });
    const result = await client.run(input("sp"));
    expect(result.outcome).toMatchObject({ kind: "infrastructure-failure", effect: "not_applied", code: "backend-unavailable", phase: "launch" });
    expect(result.permitReleased).toBe(true);
  });
});

describe("output bounds", () => {
  it("keeps at most maxOutputBytes per stream and flags truncation", async () => {
    const pending = makeClient({ maxOutputBytes: 5 }).run(input("o1"));
    await tick();
    helpers[0].started("o1");
    helpers[0].emit("o1", { type: "output", stream: "stdout", seq: 0, dataBase64: b64("abcd") });
    helpers[0].emit("o1", { type: "output", stream: "stdout", seq: 1, dataBase64: b64("efgh") });
    helpers[0].emit("o1", { type: "output", stream: "stderr", seq: 2, dataBase64: b64("zz") });
    helpers[0].finish("o1");
    expect((await pending).output).toEqual({ stdout: "abcde", stderr: "zz", truncated: true });
  });
});

describe("output decoding", () => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // CP936 bytes of the two characters zhong-wen
  const utf8 = Buffer.from("中文");
  const run = async (id: string, chunks: Array<{ stream: "stdout" | "stderr"; bytes: Uint8Array }>, options: { maxOutputBytes?: number } = {}) => {
    const pending = makeClient(options).run(input(id));
    await tick();
    helpers[0].started(id);
    chunks.forEach((chunk, seq) => helpers[0].emit(id, { type: "output", stream: chunk.stream, seq, dataBase64: b64(chunk.bytes) }));
    helpers[0].finish(id);
    return pending;
  };

  it.each([
    { name: "CP936 bytes decode to the original text", bytes: [gbk], stdout: "中文" },
    { name: "UTF-8 bytes decode to the original text", bytes: [utf8], stdout: "中文" },
    { name: "a UTF-8 character split across two frames is not broken", bytes: [utf8.subarray(0, 2), utf8.subarray(2)], stdout: "中文" },
    { name: "a CP936 character split across two frames is not broken", bytes: [gbk.subarray(0, 1), gbk.subarray(1)], stdout: "中文" },
  ])("$name", async ({ bytes, stdout }) => {
    const result = await run("dec", bytes.map((chunk) => ({ stream: "stdout" as const, bytes: chunk })));
    expect(result.output).toEqual({ stdout, stderr: "", truncated: false });
  });

  it("decodes each stream on its own, so a UTF-8 stdout and a CP936 stderr both survive", async () => {
    const result = await run("dec2", [{ stream: "stdout", bytes: utf8 }, { stream: "stderr", bytes: gbk }]);
    expect(result.output).toEqual({ stdout: "中文", stderr: "中文", truncated: false });
  });

  it("cutting a UTF-8 character at the byte cap drops the partial character, flags truncation, and does not fall back to CP936", async () => {
    const result = await run("dec3", [{ stream: "stdout", bytes: Buffer.from("ab中文") }], { maxOutputBytes: 6 });
    expect(result.output).toEqual({ stdout: "ab中", stderr: "", truncated: true });
  });

  it("CP936 output cut at the byte cap stays truncated and is counted in bytes", async () => {
    const result = await run("dec4", [{ stream: "stdout", bytes: Buffer.concat([gbk, gbk]) }], { maxOutputBytes: 4 });
    expect(result.output).toEqual({ stdout: "中文", stderr: "", truncated: true });
  });

  it("bytes dropped after the cap is full are flagged even when the earlier text is whole", async () => {
    const result = await run("dec5", [{ stream: "stdout", bytes: Buffer.from("abcd") }, { stream: "stdout", bytes: Buffer.from("e") }], { maxOutputBytes: 4 });
    expect(result.output).toEqual({ stdout: "abcd", stderr: "", truncated: true });
  });
});

describe("native output truncation signal", () => {
  const MIB = 1024 * 1024;

  it("marks the output truncated when the helper reports dropping bytes, even below the host limit", async () => {
    const pending = makeClient({ maxOutputBytes: 8 * MIB }).run(input("n1"));
    await tick();
    helpers[0].started("n1");
    helpers[0].emit("n1", { type: "output", stream: "stdout", seq: 0, dataBase64: b64("abc") });
    helpers[0].emit("n1", { type: "output-truncated", stream: "stdout" });
    helpers[0].finish("n1");
    const result = await pending;
    expect(result.output).toEqual({ stdout: "abc", stderr: "", truncated: true });
    expect(result.outcome).toMatchObject({ kind: "completed", cleanup: "verified" });
  });

  it("stays untruncated when neither side dropped bytes", async () => {
    const pending = makeClient({ maxOutputBytes: 8 * MIB }).run(input("n2"));
    await tick();
    helpers[0].started("n2");
    helpers[0].emit("n2", { type: "output", stream: "stdout", seq: 0, dataBase64: b64("abc") });
    helpers[0].finish("n2");
    expect((await pending).output).toEqual({ stdout: "abc", stderr: "", truncated: false });
  });

  it.each([
    { name: "before started", frames: (id: string, h: FakeHelper) => { h.emit(id, { type: "output-truncated", stream: "stdout" }); } },
    { name: "twice for the same stream", frames: (id: string, h: FakeHelper) => { h.started(id); h.emit(id, { type: "output-truncated", stream: "stdout" }); h.emit(id, { type: "output-truncated", stream: "stdout" }); } },
    { name: "after exit", frames: (id: string, h: FakeHelper) => { h.started(id); h.emit(id, { type: "exit", code: 0, signal: null }); h.emit(id, { type: "output-truncated", stream: "stderr" }); } },
  ])("treats output-truncated $name as a protocol violation: unknown outcome, permit kept", async ({ frames }) => {
    const pending = makeClient().run(input("n3"));
    await tick();
    frames("n3", helpers[0]);
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "unknown", code: "frame-out-of-order" });
    expect(result.permitReleased).toBe(false);
    expect(permit.released).toBe(0);
  });
});

describe("timeout and cancellation", () => {
  it("timeout asks the helper to stop, then reports a command failure with stop reason timeout once cleanup is verified", async () => {
    vi.useFakeTimers();
    const pending = makeClient().run(input("t1", { timeoutMs: 1000 }));
    await vi.advanceTimersByTimeAsync(0);
    helpers[0].started("t1");
    await vi.advanceTimersByTimeAsync(999);
    expect(helpers[0].sent.filter((frame) => frame.type === "stop")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(helpers[0].sent.filter((frame) => frame.type === "stop")).toEqual([{ v: 2, type: "stop", executionId: "t1", reason: "timeout" }]);
    helpers[0].emit("t1", { type: "exit", code: null, signal: "SIGKILL" });
    helpers[0].emit("t1", { type: "cleanup", verified: true });
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "command-failure", stopReason: "timeout", cleanup: "verified" });
    expect(permit.released).toBe(1);
  });

  it("a helper that ignores the stop request is unknown after the grace period and keeps the permit", async () => {
    vi.useFakeTimers();
    const pending = makeClient({ stopGraceMs: 500 }).run(input("t2", { timeoutMs: 100 }));
    await vi.advanceTimersByTimeAsync(0);
    helpers[0].started("t2");
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(499);
    expect(permit.released).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "unknown", code: "stop-timeout", stopReason: "timeout" });
    expect(permit.released).toBe(0);
    expect(helpers[0].terminated).toBe(true);
  });

  it("cancellation sends a stop frame and reports stop reason cancelled", async () => {
    const controller = new AbortController();
    const pending = makeClient().run(input("x1", { signal: controller.signal }));
    await tick();
    helpers[0].started("x1");
    controller.abort();
    expect(helpers[0].sent.at(-1)).toEqual({ v: 2, type: "stop", executionId: "x1", reason: "cancelled" });
    helpers[0].emit("x1", { type: "exit", code: null, signal: "SIGKILL" });
    helpers[0].emit("x1", { type: "cleanup", verified: true });
    const result = await pending;
    expect(result.outcome).toMatchObject({ kind: "command-failure", stopReason: "cancelled" });
    expect(permit.released).toBe(1);
  });

  it.each([
    { name: "an intent left by a crashed run", permitReleased: false, cleanup: "unverified" },
    { name: "a terminal receipt with verified cleanup", permitReleased: true, cleanup: "verified" },
  ] as const)("cancelled before launch with $name for the same id: checks the old receipt before returning the permit", async ({ name, permitReleased, cleanup }) => {
    const policy = makePolicy("x3");
    store.writeIntent(policy);
    if (name.startsWith("a terminal")) store.writeTerminal(policy, { kind: "completed", effect: "applied", stopReason: "exited", exitCode: 0, signal: null, cleanup: "verified", denialCoverage: "trusted" });
    const before = fs.readFileSync(path.join(dir, "x3.json"), "utf8");
    const controller = new AbortController();
    controller.abort();
    const result = await makeClient().run(input("x3", { signal: controller.signal }));
    expect(result).toEqual({
      outcome: { kind: "unknown", effect: "unknown", stopReason: "exited", exitCode: null, signal: null, cleanup, denialCoverage: "unavailable", code: "execution-already-recorded" },
      output: { stdout: "", stderr: "", truncated: false }, receiptPersisted: false, permitReleased,
    });
    expect(permit.released).toBe(permitReleased ? 1 : 0);
    expect(helpers).toHaveLength(0);
    expect(fs.readFileSync(path.join(dir, "x3.json"), "utf8")).toBe(before);
  });

  it("an already-aborted signal never launches: nothing spawned, no receipt, permit returned", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(makeClient().run(input("x2", { signal: controller.signal }))).rejects.toMatchObject({ code: "cancelled-while-queued" });
    expect(helpers).toHaveLength(0);
    expect(store.read("x2")).toEqual({ state: "missing" });
    expect(permit.released).toBe(1);
  });
});

describe("receipt persistence guards the permit", () => {
  it("terminal receipt write failure: no success is reported and the permit is kept", async () => {
    vi.spyOn(store, "writeTerminal").mockImplementation(() => { throw new Error("ATOMIC_JSON_WRITE_FAILED"); });
    const pending = makeClient().run(input("w1"));
    await tick();
    helpers[0].started("w1"); helpers[0].finish("w1", 0);
    const result = await pending;
    expect(result).toMatchObject({ outcome: { kind: "unknown", effect: "unknown", code: "receipt-persist-failed" }, receiptPersisted: false, permitReleased: false });
    expect(permit.released).toBe(0);
    expect(store.read("w1")).toMatchObject({ receipt: { phase: "started" } });
  });

  it("started receipt write failure persists the same unknown outcome returned after verified cleanup and keeps the permit", async () => {
    const writeStarted = vi.spyOn(store, "writeStarted").mockImplementation(() => { throw new Error("ATOMIC_JSON_WRITE_FAILED"); });
    const pending = makeClient().run(input("w2"));
    await tick();
    helpers[0].started("w2");
    expect(writeStarted).toHaveBeenCalledExactlyOnceWith(makePolicy("w2"), { identity: { pid: 100, startTime: "t0" }, denialCoverage: "trusted" });
    expect(helpers[0].sent.filter((frame) => frame.type === "stop")).toEqual([{ v: 2, type: "stop", executionId: "w2", reason: "cancelled" }]);
    helpers[0].finish("w2", 0);
    const result = await pending;
    expect(result).toEqual({
      outcome: { kind: "unknown", effect: "unknown", stopReason: "cancelled", exitCode: 0, signal: null, cleanup: "verified", denialCoverage: "trusted", code: "receipt-persist-failed" },
      output: { stdout: "", stderr: "", truncated: false }, receiptPersisted: false, permitReleased: false,
    });
    const recovered = new ReceiptStore(dir, key).recover();
    expect(recovered).toEqual([{
      executionId: "w2", outcome: "recorded", replay: false,
      terminal: { outcome: "unknown", effect: "unknown", stopReason: "cancelled", exitCode: 0, cleanup: "verified", denialCoverage: "trusted", denialObserved: false, code: "receipt-persist-failed" },
    }]);
    if (recovered[0].outcome !== "recorded") throw new Error("Expected a persisted terminal receipt");
    // TerminalRecord 用 outcome 命名 kind，且不保存 signal；本场景 signal 为 null。
    const { outcome: kind, denialObserved: _denialObserved, ...terminal } = recovered[0].terminal;
    expect(result.outcome).toEqual({ kind, ...terminal, signal: null });
    expect(permit.released).toBe(0);
    expect(helpers[0].terminated).toBe(true);
  });

  it("intent write failure launches nothing and reports a setup failure with no effect", async () => {
    vi.spyOn(store, "writeIntent").mockImplementation(() => { throw new Error("ATOMIC_JSON_WRITE_FAILED"); });
    const result = await makeClient().run(input("w3"));
    expect(result.outcome).toMatchObject({ kind: "infrastructure-failure", effect: "not_applied", code: "receipt-persist-failed", phase: "setup" });
    expect({ cleanup: result.outcome.cleanup, permitReleased: result.permitReleased }).toEqual({ cleanup: "verified", permitReleased: true });
    expect(permit.released).toBe(1);
    expect(store.read("w3")).toEqual({ state: "missing" });
    expect(helpers).toHaveLength(0);
  });

});

describe("replay prevention", () => {
  it("a receipt read error leaves the previous execution unknown, keeps the permit and writes nothing", async () => {
    const read = vi.spyOn(store, "read").mockImplementation(() => { throw new Error("RECEIPT_READ_FAILED"); });
    const writeIntent = vi.spyOn(store, "writeIntent");
    const writeStarted = vi.spyOn(store, "writeStarted");
    const writeTerminal = vi.spyOn(store, "writeTerminal");
    expect(await makeClient().run(input("unreadable"))).toEqual({
      outcome: { kind: "unknown", effect: "unknown", stopReason: "exited", exitCode: null, signal: null, cleanup: "unverified", denialCoverage: "unavailable", code: "receipt-persist-failed" },
      output: { stdout: "", stderr: "", truncated: false }, receiptPersisted: false, permitReleased: false,
    });
    expect(read).toHaveBeenCalledExactlyOnceWith("unreadable");
    expect(writeIntent).not.toHaveBeenCalled();
    expect(writeStarted).not.toHaveBeenCalled();
    expect(writeTerminal).not.toHaveBeenCalled();
    expect(permit.released).toBe(0);
    expect(helpers).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each([
    { state: "missing", kind: "infrastructure-failure", cleanup: "verified", permitReleased: true },
    { state: "intent", kind: "unknown", cleanup: "unverified", permitReleased: false },
    { state: "started", kind: "unknown", cleanup: "unverified", permitReleased: false },
    { state: "terminal-verified", kind: "unknown", cleanup: "verified", permitReleased: true },
    { state: "terminal-unverified", kind: "unknown", cleanup: "unverified", permitReleased: false },
    { state: "corrupt", kind: "unknown", cleanup: "unverified", permitReleased: false },
    { state: "forged", kind: "unknown", cleanup: "unverified", permitReleased: false },
    { state: "stale", kind: "unknown", cleanup: "unverified", permitReleased: false },
  ] as const)("$state receipt: refusal returns $kind with $cleanup cleanup, permitReleased=$permitReleased and unchanged receipt", async ({ state, kind, cleanup, permitReleased }) => {
    const policy = makePolicy("guard");
    const file = path.join(dir, "guard.json");
    if (state === "corrupt") fs.writeFileSync(file, "{");
    else if (state !== "missing") {
      store.writeIntent(state === "stale" ? { ...policy, version: 0 as unknown as 2 } : policy);
      if (state === "started") store.writeStarted(policy, { identity: { pid: 42, startTime: "old" }, denialCoverage: "trusted" });
      if (state === "terminal-verified" || state === "terminal-unverified") store.writeTerminal(policy, {
        kind: "completed", effect: "applied", stopReason: "exited", exitCode: 0, signal: null,
        cleanup: state === "terminal-verified" ? "verified" : "unverified", denialCoverage: "trusted",
      });
      if (state === "forged") {
        const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
        receipt.mac = "00".repeat(32);
        fs.writeFileSync(file, JSON.stringify(receipt));
      }
    }
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const restarted = new ReceiptStore(dir, key);
    if (state === "corrupt" || state === "forged" || state === "stale") expect(restarted.read("guard")).toEqual({ state: "invalid", reason: state });
    const writeIntent = vi.spyOn(restarted, "writeIntent");
    const writeStarted = vi.spyOn(restarted, "writeStarted");
    const writeTerminal = vi.spyOn(restarted, "writeTerminal");
    const client = makeClient({ receipts: restarted });
    // 无收据时用无效请求验证启动前拒绝；已有收据也必须在请求无效时保持隔离。
    for (const argv of state === "missing" ? [[]] : [["/c", "echo hi"], []]) {
      const result = await client.run(input("guard", { argv }));
      expect(result).toEqual({
        outcome: { kind, effect: state === "missing" ? "not_applied" : "unknown", stopReason: "exited", exitCode: null, signal: null, cleanup, denialCoverage: "unavailable",
          code: state === "missing" ? "invalid-request" : "execution-already-recorded", ...(state === "missing" ? { phase: "setup" } : {}) },
        output: { stdout: "", stderr: "", truncated: false }, receiptPersisted: false, permitReleased,
      });
      expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null).toBe(before);
    }
    expect(permit.released).toBe(permitReleased ? (state === "missing" ? 1 : 2) : 0);
    expect(helpers).toEqual([]);
    expect(writeIntent).not.toHaveBeenCalled();
    expect(writeStarted).not.toHaveBeenCalled();
    expect(writeTerminal).not.toHaveBeenCalled();
  });

  it.each([
    { name: "an intent left by a crashed run", setup: (policy: CommandSandboxPolicy) => store.writeIntent(policy) },
    { name: "a forged receipt", setup: (policy: CommandSandboxPolicy) => { store.writeIntent(policy); const f = path.join(dir, `${policy.executionId}.json`); const v = JSON.parse(fs.readFileSync(f, "utf8")); v.mac = "00".repeat(32); fs.writeFileSync(f, JSON.stringify(v)); } },
    { name: "a corrupt receipt", setup: (policy: CommandSandboxPolicy) => fs.writeFileSync(path.join(dir, `${policy.executionId}.json`), "{") },
    { name: "a completed run", setup: (policy: CommandSandboxPolicy) => { store.writeIntent(policy); store.writeTerminal(policy, { kind: "completed", effect: "applied", stopReason: "exited", exitCode: 0, signal: null, cleanup: "verified", denialCoverage: "trusted" }); } },
  ])("after restart, $name blocks a second launch of the same execution id", async ({ setup }) => {
    const policy = makePolicy("rp");
    setup(policy);
    const before = fs.readFileSync(path.join(dir, "rp.json"), "utf8");
    const restartedClient = makeClient({ receipts: new ReceiptStore(dir, key) });
    const result = await restartedClient.run(input("rp"));
    expect(result.outcome).toMatchObject({ kind: "unknown", code: "execution-already-recorded" });
    expect(helpers).toHaveLength(0);
    expect(fs.readFileSync(path.join(dir, "rp.json"), "utf8")).toBe(before);
  });

  it("rejects an invalid policy or argv before any receipt or spawn", async () => {
    const client = makeClient();
    const bad = [
      input("v1", { argv: [] }),
      input("v2", { timeoutMs: 0 }),
      input("v3", { policy: { ...makePolicy("v3"), version: 99 as unknown as 2 } }),
      input("v4", { policy: { ...makePolicy("v4"), fallback: "direct" as unknown as "never" } }),
    ];
    for (const request of bad) {
      expect((await client.run(request)).outcome).toMatchObject({ kind: "infrastructure-failure", effect: "not_applied", code: "invalid-request" });
      expect(store.read(request.policy.executionId)).toEqual({ state: "missing" });
    }
    expect(helpers).toHaveLength(0);
  });
});


describe("scratch recovery after helper death", () => {
  it("helper_death_after_start_recovers_scratch_then_releases_permit_once", async () => {
    let recovered!: () => void;
    const recoverScratch = vi.fn(() => new Promise<void>(resolve => { recovered = resolve; }));
    const run = input("recover-ok");
    const pending = makeClient({ recoverScratch }).run(run);
    await tick(); helpers[0].started("recover-ok"); helpers[0].eof(); helpers[0].eof();
    expect(recoverScratch).toHaveBeenCalledExactlyOnceWith({ v: 2, type: "run", executionId: "recover-ok", policy: run.policy, interpreter: run.policy.interpreter, argv: run.argv, recoverIdentities: [{ pid: 100, startTime: "t0" }] });
    expect(permit.released).toBe(0);
    recovered();
    const result = await pending;
    expect(result).toMatchObject({ outcome: { kind: "unknown", effect: "unknown", cleanup: "verified-by-recovery", exitCode: null, signal: null }, receiptPersisted: true, permitReleased: true });
    expect(store.read("recover-ok")).toMatchObject({ state: "valid", receipt: { phase: "terminal", terminal: { outcome: "unknown", effect: "unknown", cleanup: "verified-by-recovery", exitCode: null } } });
    expect(permit.released).toBe(1);
  });
  it("failed_recovery_keeps_permit_held_and_effect_unknown", async () => {
    const recoverScratch = vi.fn().mockRejectedValue(new Error("refused"));
    const pending = makeClient({ recoverScratch }).run(input("recover-fail"));
    await tick(); helpers[0].started("recover-fail"); helpers[0].eof();
    expect(await pending).toMatchObject({ outcome: { effect: "unknown", cleanup: "unverified" }, permitReleased: false });
    expect(recoverScratch).toHaveBeenCalledTimes(1); expect(permit.released).toBe(0);
  });
  it("recovery timeout keeps the permit even if the recovery later resolves", async () => {
    let recovered!: () => void;
    const recoverScratch = vi.fn(() => new Promise<void>(resolve => { recovered = resolve; }));
    const pending = makeClient({ recoverScratch, recoveryTimeoutMs: 10 }).run(input("recover-timeout"));
    await tick(); helpers[0].started("recover-timeout"); helpers[0].eof();
    expect(await pending).toMatchObject({ outcome: { effect: "unknown", cleanup: "unverified" }, permitReleased: false });
    recovered(); await tick();
    expect(permit.released).toBe(0); expect(recoverScratch).toHaveBeenCalledTimes(1);
  });
  it("recovery cannot release the permit if terminal persistence fails", async () => {
    const recoverScratch = vi.fn().mockResolvedValue(undefined);
    const pending = makeClient({ recoverScratch, receipts: { read: id => store.read(id), writeIntent: p => store.writeIntent(p), writeStarted: (p, value) => store.writeStarted(p, value), writeTerminal: () => { throw new Error("disk-full"); } } }).run(input("recover-disk"));
    await tick(); helpers[0].started("recover-disk"); helpers[0].eof();
    expect(await pending).toMatchObject({ outcome: { effect: "unknown", code: "receipt-persist-failed", cleanup: "verified-by-recovery" }, receiptPersisted: false, permitReleased: false });
    expect(permit.released).toBe(0);
  });
  it("helper_death_before_start_runs_no_recovery", async () => {
    const recoverScratch = vi.fn();
    const pending = makeClient({ recoverScratch }).run(input("no-start"));
    await tick(); helpers[0].eof(); await pending;
    expect(recoverScratch).not.toHaveBeenCalled();
  });
  it("normal cleanup runs no recovery", async () => {
    const recoverScratch = vi.fn();
    const pending = makeClient({ recoverScratch }).run(input("normal-clean"));
    await tick(); helpers[0].started("normal-clean"); helpers[0].finish("normal-clean"); helpers[0].eof();
    expect((await pending).outcome.cleanup).toBe("verified");
    expect(recoverScratch).not.toHaveBeenCalled(); expect(permit.released).toBe(1);
  });
});
