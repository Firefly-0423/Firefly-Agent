import { expect, it, vi } from "vitest";
import { createMemoryBatchRunner, type BatchPhase, type MemoryBatchRunnerOps } from "./memory-batch-runner";
import { createBatchConsentGate } from "./memory-batch-consent-gate";
import type { BatchQueue } from "./memory-batch-repository";

const batchId = "batch-1";
const result = { candidates: ["candidate-1"] };
const queue: BatchQueue = { scopeKey: "scope", actorKey: "actor", projectKey: null, sessionId: "session" };

// The writer owns all durable transitions. Keep this port in memory to stop at precise
// await boundaries; transaction and restart durability are tested against SQLite separately.
function fixture(initial: BatchPhase | null = "unsent") {
  let phase = initial;
  let owner = initial === "result-saved" ? "saved-attempt" : null;
  const applied: typeof result[] = [];
  let saved = phase === "result-saved" ? result : undefined;
  const claim = async (_queue: BatchQueue, id: string, epoch: number, attempt: string) => {
    if (epoch !== 1 || id !== batchId || phase !== "unsent") return false;
    owner = attempt; phase = "result-unknown"; return true;
  };
  const gate = createBatchConsentGate({ claimSend: claim, setConsent: (_who, _expected, enabled) => ({ enabled, epoch: 2 }) });
  const model = vi.fn(async (id: string) => {
    expect([id, phase]).toEqual([batchId, "result-unknown"]);
    return result;
  });
  const ops = {
    get: vi.fn(async (id: string) => id === batchId && phase !== null ? { phase, attemptToken: owner } : null),
    dispatch: vi.fn((id: string, attempt: string) => gate.dispatch(queue, id, 1, attempt, () => model(id))),
    saveResult: vi.fn(async (id: string, attempt: string, value: typeof result) => {
      if (id !== batchId || phase !== "result-unknown" || owner !== attempt) return false;
      saved = value; phase = "result-saved"; return true;
    }),
    applySaved: vi.fn(async (id: string, attempt: string) => {
      if (id !== batchId || phase !== "result-saved" || attempt !== owner || !saved) return;
      applied.push(saved); phase = "applied";
    }),
  } satisfies MemoryBatchRunnerOps<typeof result>;
  return { ops, model, applied, phase: () => phase, invalidate: () => { phase = "invalidated"; } };
}

it("lets only the winning claim send, even when two independent runners read unsent", async () => {
  const f = fixture();
  await Promise.all([createMemoryBatchRunner(f.ops).run(batchId), createMemoryBatchRunner(f.ops).run(batchId)]);
  expect(f.ops.dispatch).toHaveBeenCalledTimes(2);
  const attempts = f.ops.dispatch.mock.calls.map(([, attempt]) => attempt);
  expect(new Set(attempts).size).toBe(2);
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.ops.saveResult).toHaveBeenCalledWith(batchId, attempts[0], result);
  expect(f.applied).toEqual([result]);
});

it.each([null, "result-unknown", "applied", "invalidated"] as const)("does nothing for %s, including after a restart", async phase => {
  const f = fixture(phase);
  await createMemoryBatchRunner(f.ops).run(batchId);
  expect(f.ops.dispatch).not.toHaveBeenCalled();
  expect(f.model).not.toHaveBeenCalled();
  expect(f.ops.saveResult).not.toHaveBeenCalled();
  expect(f.ops.applySaved).not.toHaveBeenCalled();
});

it("does not invent a replacement attempt for a saved result without its token", async () => {
  const f = fixture("result-saved");
  f.ops.get.mockResolvedValueOnce({ phase: "result-saved", attemptToken: null });
  await createMemoryBatchRunner(f.ops).run(batchId);
  expect(f.ops.dispatch).not.toHaveBeenCalled();
  expect(f.ops.applySaved).not.toHaveBeenCalled();
});

it.each(["model", "save"] as const)("does not send again after a %s exception with no saved result", async boundary => {
  const f = fixture();
  if (boundary === "model") f.model.mockRejectedValueOnce(Error("provider outcome unknown"));
  else f.ops.saveResult.mockImplementationOnce(() => { throw Error("save failed"); });
  await expect(createMemoryBatchRunner(f.ops).run(batchId)).rejects.toThrow();
  expect(f.phase()).toBe("result-unknown");
  await createMemoryBatchRunner(f.ops).run(batchId);
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.ops.applySaved).not.toHaveBeenCalled();
});

it("does not apply a response rejected by the writer while the model was in flight", async () => {
  const f = fixture();
  f.model.mockImplementationOnce(async () => { f.invalidate(); return result; });
  await createMemoryBatchRunner(f.ops).run(batchId);
  expect(f.phase()).toBe("invalidated");
  expect(f.ops.applySaved).not.toHaveBeenCalled();
});

it("retries only the local transaction after an application failure; applied is final", async () => {
  const f = fixture("result-saved");
  f.ops.applySaved.mockImplementationOnce(() => { throw Error("apply rolled back"); });
  await expect(createMemoryBatchRunner(f.ops).run(batchId)).rejects.toThrow("apply rolled back");
  await createMemoryBatchRunner(f.ops).run(batchId);
  await createMemoryBatchRunner(f.ops).run(batchId);
  expect(f.applied).toEqual([result]);
  expect(f.ops.dispatch).not.toHaveBeenCalled();
  expect(f.model).not.toHaveBeenCalled();
  expect(f.ops.saveResult).not.toHaveBeenCalled();
  expect(f.ops.applySaved).toHaveBeenCalledTimes(2);
  expect(f.ops.applySaved).toHaveBeenCalledWith(batchId, "saved-attempt");
});
