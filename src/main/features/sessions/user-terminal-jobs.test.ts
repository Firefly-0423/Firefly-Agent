import { describe, expect, it, vi } from "vitest";
import type { DirectBackgroundJobCreation } from "../../agent/tools/builtin-tools/shell-job-origin";
import type { HostBackgroundJobControl, HostBackgroundJobMetadata } from "../../agent/tools/builtin-tools/shell-job-manager";
import type { TerminalRequester } from "../../platform/user-terminal/terminal-owner";
import type { TerminalReply } from "../../../shared/user-terminal-types";
import { createTerminalJobsOwner, type TerminalJobScope, type TerminalJobCreationScope } from "./user-terminal-jobs";

const sessionId = "2d16a822-cd1a-446c-9f21-9cde355a214d";
const id2 = "37553a9f-f89b-4116-b6ce-083b29307adc";
const root = "D:\\authorized";
const bindingId = "original-binding";
function value<T>(reply: TerminalReply<T>): T {
  if (!reply.ok) throw new Error(reply.code);
  return reply.value;
}
function control() {
  let metadata: HostBackgroundJobMetadata = {
    phase: "running", status: "running", processSettled: false, startedAt: "2026-12-26T00:00:00Z",
    durationMs: 30, totalBytes: 200, exitCode: null, shell: "cmd",
  };
  return {
    snapshot: vi.fn(() => ({ ...metadata })),
    stop: vi.fn(() => { metadata = { ...metadata, status: "stopped", phase: "stopping" }; return { ...metadata }; }),
  } satisfies HostBackgroundJobControl;
}
function fixture() {
  const document = {};
  const requester: TerminalRequester = { document };
  const wrong: TerminalRequester = { document: {} };
  const storageIdentity = {};
  const createdScope: TerminalJobCreationScope = { sessionId, mode: "work", root, bindingId, storageIdentity };
  let capturedStop = new AbortController();
  let current = true;
  let scope: TerminalJobScope = {
    ...createdScope, signal: capturedStop.signal, current: () => current && !capturedStop.signal.aborted,
  };
  let listener: ((origin: DirectBackgroundJobCreation) => void) | undefined;
  const unsubscribe = vi.fn(() => { listener = undefined; });
  const creationScope = vi.fn((_origin: DirectBackgroundJobCreation): TerminalJobCreationScope | null => createdScope);
  const captureJobScope = vi.fn((who: TerminalRequester, id: string) =>
    who.document === document && id === scope.sessionId ? scope : null);
  const owner = createTerminalJobsOwner({
    captureCreationScope: creationScope,
    captureJobScope,
    subscribeCreated(fn) { listener = fn; return unsubscribe; },
  });
  const originalDirectory = vi.fn(() => true);
  function origin(c: HostBackgroundJobControl): DirectBackgroundJobCreation {
    return { sessionId, runId: "original-run", mode: "work",
      workspaceAuthority: { binding: { workspaceRoot: root, bindingId, boundAt: 1, displayName: "root" },
        directoryCurrent: originalDirectory, observedDirectoryKey: () => true },
      scope: { workspaceId: "workspace", parentRunId: "original-run", groupId: "original-run", agentId: "main", childRunId: "original-run", toolCallId: "call" },
      control: c,
    };
  }
  return {
    owner, requester, wrong, storageIdentity, creationScope, captureJobScope, originalDirectory, origin, unsubscribe,
    emit(c: HostBackgroundJobControl) { listener?.(origin(c)); },
    emitOrigin(value: DirectBackgroundJobCreation) { listener?.(value); },
    changeScope(values: Partial<TerminalJobCreationScope> = {}) {
      capturedStop.abort(); capturedStop = new AbortController();
      scope = { ...createdScope, ...values, signal: capturedStop.signal, current: () => current && !capturedStop.signal.aborted };
    },
    setCurrent(v: boolean) { current = v; },
    list() { return owner.list(requester, { sessionId }); },
    token() { return value(owner.list(requester, { sessionId })).jobs[0].jobToken; },
  };
}

describe("user inspector scoped Agent-background metadata", () => {
  it("has no legacy enumeration and exposes no unproved origin", () => {
    const f = fixture();
    expect(value(f.list())).toEqual({ available: true, jobs: [] });
    const c = control();
    f.creationScope.mockReturnValueOnce(null);
    f.emit(c);
    expect(value(f.list()).jobs).toEqual([]);
    f.creationScope.mockReturnValueOnce({ sessionId, mode: "work", bindingId: "new-binding", root, storageIdentity: f.storageIdentity });
    f.emit(c);
    expect(value(f.list()).jobs).toEqual([]);
    expect(c.snapshot).not.toHaveBeenCalled();
    expect(c.stop).not.toHaveBeenCalled();
  });

  it("lists only the trusted live scope, projects minimal fields and returns actual cancellation/settled state", () => {
    const f = fixture(); const c = control(); f.emit(c); f.emit(c);
    const list = value(f.list());
    expect(list.jobs).toHaveLength(1); // same real capability may not be re-registered
    const [job] = list.jobs;
    expect(job).toMatchObject({ phase: "running", status: "running", totalBytes: 200, jobToken: expect.any(String) });
    expect(Object.keys(job).sort()).toEqual(["durationMs", "exitCode", "jobToken", "phase", "processSettled", "shell", "startedAt", "status", "totalBytes"]);
    expect(JSON.stringify(job)).not.toContain(root);
    expect(JSON.stringify(job)).not.toContain(bindingId);
    expect(f.owner.list(f.wrong, { sessionId })).toMatchObject({ ok: false });
    expect(f.owner.stop(f.wrong, { sessionId, jobToken: job.jobToken })).toMatchObject({ ok: false });
    expect(f.owner.stop(f.requester, { sessionId, jobToken: "bead6380-e437-4f3a-94d9-231c5d78bb10" })).toMatchObject({ ok: false });
    expect(c.stop).not.toHaveBeenCalled();
    expect(value(f.owner.stop(f.requester, { sessionId, jobToken: job.jobToken }))).toMatchObject({ phase: "stopping", processSettled: false });
    expect(c.stop).toHaveBeenCalledTimes(1);
    expect(value(f.list()).jobs[0]).toMatchObject({ status: "stopped", phase: "stopping", processSettled: false });
  });

  it("allows the same legitimate owner to cancel after a new permission-generation capture, without widening binding", () => {
    const f = fixture(); const c = control(); f.emit(c);
    const token = f.token();
    f.changeScope(); // C provides fresh scope after a real permission downgrade
    expect(value(f.owner.stop(f.requester, { sessionId, jobToken: token })).processSettled).toBe(false);
    expect(c.stop).toHaveBeenCalledTimes(1);
  });

  it("refuses same-root new binding, another account, another mode and another session", () => {
    const f = fixture(); const c = control(); f.emit(c);
    const token = f.token();
    for (const changed of [{ bindingId: "replacement" }, { storageIdentity: {} }, { mode: "code" as const }]) {
      f.changeScope(changed);
      expect(value(f.list()).jobs).toHaveLength(0);
      expect(f.owner.stop(f.requester, { sessionId, jobToken: token })).toMatchObject({ ok: false });
    }
    f.changeScope({ sessionId: id2 });
    expect(f.owner.stop(f.requester, { sessionId: id2, jobToken: token })).toMatchObject({ ok: false });
    expect(c.stop).not.toHaveBeenCalled();
  });

  it("silently retires on observed original binding invalidation and cannot be revived by restoring the verifier", () => {
    const f = fixture(); const c = control(); f.emit(c);
    const token = f.token();
    f.originalDirectory.mockReturnValue(false);
    expect(value(f.list()).jobs).toEqual([]);
    expect(f.owner.stop(f.requester, { sessionId, jobToken: token })).toMatchObject({ ok: false });
    f.originalDirectory.mockReturnValue(true);
    f.emit(c); // not a new creation, cannot relabel retired receipt
    expect(value(f.list()).jobs).toEqual([]);
    expect(c.stop).not.toHaveBeenCalled();
  });

  it("revalidates scope at list disclosure and again before cancellation", () => {
    const f = fixture(); const c = control(); f.emit(c);
    const token = f.token();
    c.snapshot.mockImplementationOnce(() => {
      f.setCurrent(false);
      return { phase: "running", status: "running", processSettled: false, startedAt: "2026-12-26T00:00:00Z",
        durationMs: 0, totalBytes: 0, exitCode: null, shell: "cmd" };
    });
    expect(f.list()).toMatchObject({ ok: false });
    expect(f.owner.stop(f.requester, { sessionId, jobToken: token })).toMatchObject({ ok: false });
    expect(c.stop).not.toHaveBeenCalled();
  });

  it("caps metadata without stopping any real job and tells the owner when the list is incomplete", () => {
    const f = fixture();
    const controls = Array.from({ length: 130 }, () => control());
    for (const c of controls) f.emit(c);
    const list = value(f.list());
    expect(list.jobs).toHaveLength(128);
    expect(list.truncated).toBe(true);
    expect(new Set(list.jobs.map(j => j.jobToken)).size).toBe(128);
    expect(controls.every(c => c.stop.mock.calls.length === 0)).toBe(true);
    f.changeScope({ storageIdentity: {} });
    expect(value(f.list())).toEqual({ available: true, jobs: [] });
  });

  it("disposes subscriptions and does not implicitly cancel any existing Agent job", () => {
    const f = fixture(); const c = control(); f.emit(c);
    f.owner.dispose();
    expect(f.unsubscribe).toHaveBeenCalledTimes(1);
    expect(f.list()).toMatchObject({ ok: false });
    expect(c.stop).not.toHaveBeenCalled();
  });
});
