import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import path from "node:path";
import type { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StrictWorkspacePolicy, ToolContext } from "../../tooling/registry/tool-context";
const { live, guard } = vi.hoisted(() => ({ live: { level: "full" }, guard: vi.fn() }));
vi.mock("../../platform/permission/permission", () => ({ getCurrentLevel: () => live.level }));
vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => "C:\\app" } }));
vi.mock("./workspace-boundary", async original => ({ ...await original<typeof import("./workspace-boundary")>(), assertWorkspaceBoundary: guard }));
import { createWorkspaceHandleBridge, workspaceHelperPath, WorkspaceError } from "./workspace-handle";

const root = "C:\\workspace", file = root + "\\file.txt";
const ctx = (level: ToolContext["fileAccessLevel"]): ToolContext => ({ userQuery: "test", resolvedWorkspaceRoot: root, fileAccessLevel: level });
function processMock() {
  const output = new PassThrough(), errors = new PassThrough();
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const input = new Writable({ write(_bytes, _encoding, done) { done(); } });
  Object.assign(child, { stdin: input, stdout: output, stderr: errors, kill: vi.fn() });
  const start = vi.fn(() => child);
  const bridge = createWorkspaceHandleBridge({ platform: "win32", spawn: start as unknown as typeof spawn, resolveBinary: () => "C:\\app\\bin\\firefly-workspace.exe", timeoutMs: 50 });
  return { bridge, child, start };
}
afterEach(() => { live.level = "full"; guard.mockReset(); vi.restoreAllMocks(); });

describe("workspace helper transport and three-level policy", () => {
  it.each(["linux", "darwin"] as const)("exposes unsupported %s and uses the existing guard", async platform => {
    const start = vi.fn();
    const b = createWorkspaceHandleBridge({ platform, spawn: start as unknown as typeof spawn });
    const target = "/workspace/file.txt";
    expect(b.support).toEqual({ supported: false, code: "workspace-unsupported-platform" });
    expect(await b.readFile(target, { ...ctx("read-only"), resolvedWorkspaceRoot: "/workspace" })).toBeUndefined();
    expect(await b.withWrite(target, { ...ctx("per-action"), resolvedWorkspaceRoot: "/workspace" }, false, async lease => lease)).toBeUndefined();
    expect(guard).toHaveBeenCalledWith(target, "read", expect.anything());
    expect(guard).toHaveBeenCalledWith(target, "write", expect.anything());
    expect(start).not.toHaveBeenCalled();
  });

  it.each([undefined, "full", "per-action", "read-only"] as const)("does not spawn for unrestricted read level %s", async level => {
    const p = processMock();
    expect(await p.bridge.readFile(file, ctx(level))).toBeUndefined();
    expect(p.start).not.toHaveBeenCalled();
  });

  it.each([undefined, "full", "per-action"] as const)("does not spawn for unrestricted write level %s", async level => {
    const p = processMock();
    const ran = await p.bridge.withWrite(file, ctx(level), false, async lease => lease ?? "direct");
    expect(ran).toBe("direct");
    expect(p.start).not.toHaveBeenCalled();
  });

  it("denies writes under read-only without spawning helper", async () => {
    const p = processMock();
    await expect(p.bridge.withWrite(file, ctx("read-only"), false, async () => { throw Error("must not run"); }))
      .rejects.toMatchObject({ code: "E_FILESYSTEM_READ_ONLY", category: "permission_denied" });
    expect(p.start).not.toHaveBeenCalled();
  });

  it("resolves packaged resources without using an asar path", () => {
    const resources = path.resolve("fixture", "resources"), repository = path.resolve("fixture", "repo");
    expect(workspaceHelperPath({ isPackaged: true, getAppPath: () => { throw Error("asar"); } }, resources)).toBe(path.join(resources, "bin", "firefly-workspace.exe"));
    expect(workspaceHelperPath({ isPackaged: false, getAppPath: () => repository }, resources)).toBe(path.join(repository, "native", "target", "release", "firefly-workspace.exe"));
  });
});

describe("strict workspace-auto v2 protocol bridge (G61)", () => {
  const ROOT_ID = { deviceId: "a".repeat(32), fileId: "b".repeat(32) };
  const FILE_ID = { deviceId: "a".repeat(32), fileId: "c".repeat(32) };

  function strictCtx(overrides: Partial<StrictWorkspacePolicy> = {}): ToolContext {
    return {
      userQuery: "strict",
      resolvedWorkspaceRoot: root,
      fileAccessLevel: "per-action",
      permissionMode: "normal",
      strictWorkspacePolicy: {
        taskId: "wa-1",
        runId: "run-1",
        grantId: "grant-1",
        grantGeneration: 1,
        rootPath: root,
        rootIdentity: ROOT_ID,
        policyVersion: "workspace-auto-v1",
        allowedToolIds: new Set(["read_file", "write_file", "apply_patch"]),
        allowReplay: false,
        isGrantActive: () => true,
        ...overrides,
      },
    };
  }

  function scriptedHelper(
    onRequest: (cmd: Record<string, unknown>, emit: (frame: object | string) => void, close: (code: number) => void) => void,
    options: { readyFrame?: object | string | null; timeoutMs?: number; crashOnRelease?: boolean } = {},
  ) {
    const sent: Record<string, unknown>[] = [];
    const spawnArgs: string[][] = [];
    const start = vi.fn((_bin: string, args: string[]) => {
      spawnArgs.push(args);
      const output = new PassThrough();
      const errors = new PassThrough();
      const child = new EventEmitter() as ChildProcessWithoutNullStreams;
      let closed = false;
      const close = (code: number) => {
        if (closed) return;
        closed = true;
        output.end();
        queueMicrotask(() => child.emit("close", code));
      };
      const emit = (frame: object | string) => {
        if (closed) return;
        const text = typeof frame === "string" ? frame : JSON.stringify(frame);
        output.write(text + "\n");
      };
      let buf = "";
      const input = new Writable({
        write(chunk, _enc, done) {
          buf += chunk.toString("utf8");
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            const parsed = JSON.parse(line) as Record<string, unknown>;
            sent.push(parsed);
            if (parsed.type === "release") {
              if (options.crashOnRelease) { close(1); continue; }
              emit({ type: "released", version: parsed.version });
              close(0);
            } else {
              onRequest(parsed, emit, close);
            }
          }
          done();
        },
      });
      Object.assign(child, { stdin: input, stdout: output, stderr: errors, kill: vi.fn(() => close(1)) });
      queueMicrotask(() => {
        if (options.readyFrame === null) return;
        emit(options.readyFrame ?? {
          type: "ready",
          version: 2,
          mode: "strict",
          rootIdentity: ROOT_ID,
          canonicalRoot: root,
        });
      });
      return child;
    });
    const bridge = createWorkspaceHandleBridge({
      platform: "win32",
      spawn: start as unknown as typeof spawn,
      resolveBinary: () => "C:\\app\\bin\\firefly-workspace.exe",
      timeoutMs: options.timeoutMs ?? 200,
    });
    return { bridge, sent, spawnArgs, start };
  }

  it.each(["linux", "darwin"] as const)("refuses unsupported %s in strict mode with zero path fallback", async (platform) => {
    const start = vi.fn();
    const b = createWorkspaceHandleBridge({ platform, spawn: start as unknown as typeof spawn });
    await expect(b.readFile(file, strictCtx())).rejects.toMatchObject({
      code: "E_WORKSPACE_BOUNDARY",
      reason: "unsupported-platform",
      effectState: "not_applied",
    });
    await expect(b.withPatchBatch([{ op: "add", path: file, createParents: true }], strictCtx(), async () => "unreachable"))
      .rejects.toMatchObject({ code: "E_WORKSPACE_BOUNDARY", reason: "unsupported-platform" });
    expect(guard).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  const protocolFailureCases = [
    {
      name: "old v1 helper replies with v1 ready frame",
      readyFrame: { type: "ready", version: 1 },
      expectedCode: "E_WORKSPACE_BOUNDARY",
      expectedReason: "protocol",
    },
    {
      name: "old v1 helper rejects strict CLI args with workspace-cli",
      readyFrame: { type: "error", version: 2, code: "workspace-cli", reason: "protocol" },
      expectedCode: "E_WORKSPACE_BOUNDARY",
      expectedReason: "protocol",
    },
    {
      name: "root missing returns E_WORKSPACE_ROOT_MISSING",
      readyFrame: { type: "error", version: 2, code: "workspace-root-missing", reason: "root-missing" },
      expectedCode: "E_WORKSPACE_ROOT_MISSING",
      expectedReason: "root-missing",
    },
    {
      name: "root replaced returns E_WORKSPACE_ROOT_MISMATCH",
      readyFrame: { type: "error", version: 2, code: "workspace-root-mismatch", reason: "root-identity-mismatch" },
      expectedCode: "E_WORKSPACE_ROOT_MISMATCH",
      expectedReason: "root-identity-mismatch",
    },
    {
      name: "ready frame with wrong rootIdentity is rejected client-side",
      readyFrame: { type: "ready", version: 2, mode: "strict", rootIdentity: { deviceId: "f".repeat(32), fileId: "f".repeat(32) }, canonicalRoot: root },
      expectedCode: "E_WORKSPACE_ROOT_MISMATCH",
      expectedReason: "root-identity-mismatch",
    },
    {
      name: "malformed JSON frame is rejected",
      readyFrame: "{not-json",
      expectedCode: "E_WORKSPACE_BOUNDARY",
      expectedReason: "protocol",
    },
    {
      name: "handshake timeout is rejected with timeout reason",
      readyFrame: null,
      expectedCode: "E_WORKSPACE_BOUNDARY",
      expectedReason: "timeout",
    },
  ];

  it.each(protocolFailureCases)("rejects strict handshake failure ($name) with zero target requests or fallback", async ({ readyFrame, expectedCode, expectedReason }) => {
    const helper = scriptedHelper(() => undefined, { readyFrame, timeoutMs: 30 });
    await expect(helper.bridge.readFile(file, strictCtx())).rejects.toMatchObject({
      code: expectedCode,
      reason: expectedReason,
      effectState: "not_applied",
    });
    expect(helper.sent.filter(cmd => cmd.type !== "release")).toEqual([]);
    expect(guard).not.toHaveBeenCalled();
  });

  it("re-checks grant before commit and stops without sending commit when revoked", async () => {
    let active = true;
    const helper = scriptedHelper((cmd, emit) => {
      if (cmd.type === "prepare-write") {
        emit({
          type: "snapshot",
          version: 2,
          snapshot: { exists: true, kind: "file", size: 3, identity: FILE_ID, canonicalPath: file, bytesHex: Buffer.from("old").toString("hex") },
        });
      }
    });
    await expect(helper.bridge.withWrite(file, strictCtx({ isGrantActive: () => active }), false, async (lease) => {
      expect(lease).toBeDefined();
      active = false;
      return lease!.commit(Buffer.from("new"), "replace");
    })).rejects.toMatchObject({ code: "E_WORKSPACE_GRANT_REVOKED", effectState: "not_applied" });
    expect(helper.sent.map(c => c.type)).toEqual(["prepare-write", "release"]);
    expect(guard).not.toHaveBeenCalled();
  });

  it.each([
    { name: "missing snapshot field", reply: { type: "snapshot", version: 2 } },
    { name: "extra field", reply: { type: "snapshot", version: 2, snapshot: { exists: true, kind: "file", size: 3, identity: FILE_ID, canonicalPath: file, bytesHex: null }, extra: true } },
  ])("reports a sent write commit as unknown effects when the reply has a $name", async ({ reply }) => {
    const helper = scriptedHelper((cmd, emit) => {
      if (cmd.type === "prepare-write") {
        emit({ type: "snapshot", version: 2, snapshot: { exists: true, kind: "file", size: 3, identity: FILE_ID, canonicalPath: file, bytesHex: Buffer.from("old").toString("hex") } });
      } else if (cmd.type === "commit") {
        emit(reply);
      }
    });
    await expect(helper.bridge.withWrite(file, strictCtx(), false, async lease => lease!.commit(Buffer.from("new"), "replace")))
      .rejects.toMatchObject({ code: "E_WORKSPACE_UNKNOWN_EFFECTS", reason: "protocol", effectState: "unknown" });
    expect(helper.sent.map(c => c.type)).toEqual(["prepare-write", "commit"]);
  });

  it("keeps a batch item unknown when its commit receipt has a missing field", async () => {
    const helper = scriptedHelper((cmd, emit) => {
      if (cmd.type === "prepare-batch") {
        emit({ type: "batch-prepared", version: 2, items: [{ index: 0, op: "add", before: { exists: false, kind: "missing", size: 0, identity: null, canonicalPath: file, bytesHex: null }, destinationCanonicalPath: null }] });
      } else if (cmd.type === "read-batch-before") {
        emit({ type: "batch-item-before", version: 2, index: cmd.index, bytesHex: null });
      } else if (cmd.type === "commit-batch-item") {
        emit({ type: "batch-item-receipt", version: 2, index: 0, op: "add", status: "committed", before: null, after: null });
      }
    });
    await expect(helper.bridge.withPatchBatch([{ op: "add", path: file, createParents: true }], strictCtx(), async lease => lease!.commitItem(0, Buffer.from("ok"))))
      .rejects.toMatchObject({ code: "E_WORKSPACE_UNKNOWN_EFFECTS", reason: "protocol", effectState: "unknown" });
    expect(helper.sent.map(c => c.type)).toEqual(["prepare-batch", "read-batch-before", "commit-batch-item"]);
  });

  it("supports strict v2 batch prepare and sequential commit receipts, stopping on failure or revocation", async () => {
    const fileA = root + "\\a.txt";
    const fileB = root + "\\b.txt";
    let active = true;
    const helper = scriptedHelper((cmd, emit) => {
      if (cmd.type === "prepare-batch") {
        emit({
          type: "batch-prepared",
          version: 2,
          items: [
            { index: 0, op: "add", before: { exists: false, kind: "missing", size: 0, identity: null, canonicalPath: fileA, bytesHex: null }, destinationCanonicalPath: null },
            { index: 1, op: "add", before: { exists: false, kind: "missing", size: 0, identity: null, canonicalPath: fileB, bytesHex: null }, destinationCanonicalPath: null },
          ],
        });
      } else if (cmd.type === "read-batch-before") {
        emit({ type: "batch-item-before", version: 2, index: cmd.index, bytesHex: null });
      } else if (cmd.type === "commit-batch-item" && cmd.index === 0) {
        emit({
          type: "batch-item-receipt",
          version: 2,
          index: 0,
          op: "add",
          status: "committed",
          before: { exists: false, kind: "missing", size: 0, identity: null, canonicalPath: fileA, bytesHex: null },
          after: { exists: true, kind: "file", size: 2, identity: FILE_ID, canonicalPath: fileA, bytesHex: null },
          error: null,
        });
      }
    });
    const receipts: unknown[] = [];
    await expect(helper.bridge.withPatchBatch([
      { op: "add", path: fileA, createParents: true },
      { op: "add", path: fileB, createParents: true },
    ], strictCtx({ isGrantActive: () => active }), async (lease) => {
      expect(lease).toBeDefined();
      receipts.push(await lease!.commitItem(0, Buffer.from("ok")));
      active = false;
      await lease!.commitItem(1, Buffer.from("no"));
    })).rejects.toMatchObject({ code: "E_WORKSPACE_GRANT_REVOKED", effectState: "not_applied" });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ index: 0, op: "add", status: "committed", after: { bytes: Buffer.from("ok") } });
    expect(helper.sent.map(c => c.type)).toEqual(["prepare-batch", "read-batch-before", "read-batch-before", "commit-batch-item", "release"]);
    expect(helper.sent.filter(c => c.type === "read-batch-before").map(c => c.index)).toEqual([0, 1]);
    expect(helper.spawnArgs[0]).toContain("--strict");
    expect(helper.spawnArgs[0]).toContain(ROOT_ID.deviceId);
    expect(helper.spawnArgs[0]).toContain(ROOT_ID.fileId);
    expect(WorkspaceError).toBeDefined();
  });

  it("keeps a committed batch uncertain when the helper exits before confirming release", async () => {
    const helper = scriptedHelper((cmd, emit) => {
      if (cmd.type === "prepare-batch") {
        emit({ type: "batch-prepared", version: 2, items: [{ index: 0, op: "add", before: { exists: false, kind: "missing", size: 0, identity: null, canonicalPath: file, bytesHex: null }, destinationCanonicalPath: null }] });
      } else if (cmd.type === "read-batch-before") {
        emit({ type: "batch-item-before", version: 2, index: cmd.index, bytesHex: null });
      } else if (cmd.type === "commit-batch-item") {
        emit({ type: "batch-item-receipt", version: 2, index: 0, op: "add", status: "committed",
          before: { exists: false, kind: "missing", size: 0, identity: null, canonicalPath: file, bytesHex: null },
          after: { exists: true, kind: "file", size: 2, identity: FILE_ID, canonicalPath: file, bytesHex: null }, error: null });
      }
    }, { crashOnRelease: true });
    let receipt: unknown;
    await expect(helper.bridge.withPatchBatch([{ op: "add", path: file, createParents: true }], strictCtx(), async lease => {
      receipt = await lease!.commitItem(0, Buffer.from("ok"));
      return "settled";
    })).rejects.toMatchObject({ code: "E_WORKSPACE_UNKNOWN_EFFECTS", effectState: "unknown" });
    expect(receipt).toMatchObject({ status: "committed" });
    expect(helper.sent.map(c => c.type)).toEqual(["prepare-batch", "read-batch-before", "commit-batch-item", "release"]);
  });

  it.each([
    { name: "metadata only", beforeHex: null, afterHex: null, size: 2, rejected: false },
    { name: "before body", beforeHex: "6f6c64", afterHex: null, size: 2, rejected: true },
    { name: "after body", beforeHex: null, afterHex: "6f6b", size: 2, rejected: true },
    { name: "wrong after size", beforeHex: null, afterHex: null, size: 3, rejected: true },
  ])("validates update receipt $name and reconstructs bytes from the sent buffer", async ({ beforeHex, afterHex, size, rejected }) => {
    const before = { exists: true, kind: "file", size: 3, identity: FILE_ID, canonicalPath: file, bytesHex: null };
    const helper = scriptedHelper((cmd, emit) => {
      if (cmd.type === "prepare-batch") {
        emit({ type: "batch-prepared", version: 2, items: [{ index: 0, op: "update", before, destinationCanonicalPath: null }] });
      } else if (cmd.type === "read-batch-before") {
        emit({ type: "batch-item-before", version: 2, index: cmd.index, bytesHex: "6f6c64" });
      } else if (cmd.type === "commit-batch-item") {
        emit({ type: "batch-item-receipt", version: 2, index: 0, op: "update", status: "committed",
          before: { ...before, bytesHex: beforeHex }, after: { ...before, size, bytesHex: afterHex }, error: null });
      }
    });
    await helper.bridge.withPatchBatch([{ op: "update", path: file }], strictCtx(), async lease => {
      expect(lease!.items[0].before.bytes).toEqual(Buffer.from("old"));
      const sent = Buffer.from("ok");
      const pending = lease!.commitItem(0, sent);
      sent.fill(0); // Mutating the caller's buffer cannot change the sent after-image.
      if (rejected) {
        await expect(pending).rejects.toMatchObject({ code: "E_WORKSPACE_UNKNOWN_EFFECTS", reason: "protocol", effectState: "unknown" });
        await expect(lease!.commitItem(0, Buffer.from("no"))).rejects.toMatchObject({ code: "E_WORKSPACE_BOUNDARY" });
      } else {
        const receipt = await pending;
        expect(receipt.before.bytes).toBeNull();
        expect(receipt.after!.bytes).toEqual(Buffer.from("ok"));
      }
    });
    expect(helper.sent.map(c => c.type)).toEqual(["prepare-batch", "read-batch-before", "commit-batch-item", "release"]);
    expect(helper.sent[2].bytesHex).toBe("6f6b");
  });

  it.each([
    { name: "mismatch length", exists: true, size: 3, index: 0, bytesHex: "61" },
    { name: "missing body", exists: true, size: 3, index: 0, bytesHex: null },
    { name: "unexpected body", exists: false, size: 0, index: 0, bytesHex: "" },
    { name: "wrong index", exists: true, size: 3, index: 1, bytesHex: "6f6c64" },
    { name: "invalid hex", exists: true, size: 3, index: 0, bytesHex: "zzzzzz" },
    { name: "oversize", exists: true, size: 32 * 1024 * 1024 + 1, index: 0, bytesHex: null },
  ])("rejects batch preimage $name before exposing the lease or committing", async ({ exists, size, index, bytesHex }) => {
    const helper = scriptedHelper((cmd, emit) => {
      if (cmd.type === "prepare-batch") {
        emit({ type: "batch-prepared", version: 2, items: [{ index: 0, op: "update",
          before: { exists, kind: exists ? "file" : "missing", size, identity: exists ? FILE_ID : null, canonicalPath: file, bytesHex: null },
          destinationCanonicalPath: null }] });
      } else if (cmd.type === "read-batch-before") {
        emit({ type: "batch-item-before", version: 2, index, bytesHex });
      }
    });
    const run = vi.fn(async (lease) => lease.commitItem(0, Buffer.from("new")));
    await expect(helper.bridge.withPatchBatch([{ op: "update", path: file }], strictCtx(), run))
      .rejects.toMatchObject({ code: "E_WORKSPACE_BOUNDARY", reason: "protocol", effectState: "not_applied" });
    expect(run).not.toHaveBeenCalled();
    expect(helper.sent.map(c => c.type)).toEqual(["prepare-batch", "read-batch-before", "release"]);
  });
});
