import { expect, it } from "vitest";
import { createBatchConsentGate } from "./memory-batch-consent-gate";
import type { BatchConsentOwner, BatchQueue } from "./memory-batch-repository";

const queue: BatchQueue = { scopeKey: "scope-a", actorKey: "actor-a", projectKey: null, sessionId: "chat-a" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("finishes a claimed launch before another handle closes the same owner; close never waits for the response", async () => {
  const touch = deferred<void>(), release = deferred<void>(), reply = deferred<string>();
  const events: string[] = [];
  const writer = {
    async claimSend() { events.push("claim"); touch.resolve(); await release.promise; return true; },
    setConsent(_owner: BatchConsentOwner, _expected: number, enabled: boolean) {
      events.push("close"); return { enabled, epoch: 2 };
    },
  };
  const send = createBatchConsentGate(writer), settings = createBatchConsentGate(writer);
  const started = send.dispatch(queue, "batch-a", 1, "attempt-a", signal => {
    events.push("start"); signal.addEventListener("abort", () => events.push("abort")); return reply.promise;
  });
  await touch.promise;
  const close = settings.setConsent(queue, 1, false);
  release.resolve();
  const admitted = await started;
  await close;
  expect(events).toEqual(["claim", "start", "close", "abort"]);
  reply.resolve("late");
  expect(await admitted!.response).toBe("late"); // Writer, not a cooperative transport, guards the eventual save.
});

it("failed settings CAS does not cancel a request, break later ordering, or affect another owner", async () => {
  const writer = {
    claimSend: () => true,
    setConsent(_who: BatchConsentOwner, expected: number, enabled: boolean) {
      if (expected !== 1) throw Error("consent conflict");
      return { enabled, epoch: 2 };
    },
  };
  const gate = createBatchConsentGate(writer), other = { ...queue, actorKey: "actor-b" };
  const pending = deferred<void>(), aborted: string[] = [];
  const start = (q: BatchQueue) => gate.dispatch(q, "batch", 1, "attempt", signal => {
    signal.addEventListener("abort", () => aborted.push(q.actorKey)); return pending.promise;
  });
  const a = await start(queue), b = await start(other);
  await expect(gate.setConsent(queue, 0, false)).rejects.toThrow("consent conflict");
  expect(aborted).toEqual([]);
  await gate.setConsent(queue, 1, false);
  expect(aborted).toEqual(["actor-a"]);
  pending.resolve(); await Promise.all([a!.response, b!.response]);
});

it("a synchronous launch failure consumes the only claim and never revives it", async () => {
  let unclaimed = true, launches = 0;
  const gate = createBatchConsentGate({
    claimSend: () => { if (!unclaimed) return false; unclaimed = false; return true; },
    setConsent: (_who, _expected, enabled) => ({ enabled, epoch: 2 }),
  });
  const start = () => { launches++; throw Error("launch uncertain"); };
  await expect(gate.dispatch(queue, "batch", 1, "attempt", start)).rejects.toThrow("launch uncertain");
  expect(await gate.dispatch(queue, "batch", 1, "attempt", start)).toBeNull();
  expect(launches).toBe(1);
});
