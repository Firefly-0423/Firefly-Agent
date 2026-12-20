import { describe, expect, it } from "vitest";
import { createTaskModelBudget, resumeTaskModelBudgetSnapshot, runInTaskModelBudget, currentTaskModelBudget,
  type TaskModelBudgetSnapshot } from "./task-model-budget";

const policy = Object.freeze({ maxPerRequest: 100, maxTotal: 150, maxOutput: 30 });

function createFixture(start?: TaskModelBudgetSnapshot) {
  let snapshot: TaskModelBudgetSnapshot | undefined = start;
  const journal = { read: () => snapshot, persist: (state: TaskModelBudgetSnapshot) => { snapshot = structuredClone(state); } };
  return { journal, get snapshot() { return snapshot; } };
}

describe("Main task model budget", () => {
  it("holds one shared cap for concurrent parent/children and reconciles usage once", async () => {
    const store = createFixture(), main = createTaskModelBudget(policy, store.journal);
    const children = await runInTaskModelBudget(main, () => Promise.allSettled([
      Promise.resolve().then(() => currentTaskModelBudget()!.reserve({ estimatedInput: 55, maxOutput: 30 })),
      Promise.resolve().then(() => currentTaskModelBudget()!.reserve({ estimatedInput: 55, maxOutput: 30 })),
    ]));
    expect(children.map(request => request.status)).toEqual(["fulfilled", "rejected"]);
    if (children[0].status !== "fulfilled" || children[1].status !== "rejected") throw Error("unexpected reservations");
    expect(children[1].reason).toMatchObject({ code: "MEMORY_TASK_TOKEN_BUDGET_EXCEEDED" });
    expect(store.snapshot).toMatchObject({ charged: 85, attempts: 1 });
    children[0].value.settle({ input: 25, output: 5, cachedInput: 10 });
    children[0].value.settle({ input: 95, output: 20 });
    expect(store.snapshot).toMatchObject({ charged: 30, attempts: 1 });
    const last = main.reserve({ estimatedInput: 60, maxOutput: 30 });
    last.settle();
    expect(store.snapshot).toMatchObject({ charged: 120, attempts: 2 });
  });

  it("reserves before dispatch, counts uncertainty once, and does not reset a resumed task", () => {
    const store = createFixture(), original = createTaskModelBudget(policy, store.journal);
    const abort = new AbortController(); abort.abort();
    expect(() => original.reserve({ estimatedInput: 50, maxOutput: 20, signal: abort.signal })).toThrow();
    expect(store.snapshot).toMatchObject({ charged: 0, attempts: 0 });
    const wire = original.reserve({ estimatedInput: 58, maxOutput: 20 });
    expect(store.snapshot).toMatchObject({ charged: 78, attempts: 1 });
    wire.settle(); wire.settle({ input: 50, output: 3 });
    const recoveredStore = createFixture(resumeTaskModelBudgetSnapshot(structuredClone(store.snapshot!)));
    const recovered = createTaskModelBudget({ ...policy, maxTotal: 400 }, recoveredStore.journal);
    expect(() => recovered.reserve({ estimatedInput: 60, maxOutput: 20 })).toThrow(/MEMORY_TASK_TOKEN_BUDGET_EXCEEDED/);
    expect(recoveredStore.snapshot).toMatchObject({ charged: 78, attempts: 1, maxTotal: 150 });
    const next = recovered.reserve({ estimatedInput: 20, maxOutput: 20 });
    next.settle({ input: 17, output: 5 });
    expect(recoveredStore.snapshot).toMatchObject({ charged: 100, attempts: 2 });
  });

  it("keeps the full cost if provider usage is missing, fails closed on per-call caps, and stops after an overage", () => {
    const store = createFixture(), budget = createTaskModelBudget(policy, store.journal);
    expect(() => budget.reserve({ estimatedInput: 90, maxOutput: 20 })).toThrow(/MEMORY_TASK_TOKEN_BUDGET_EXCEEDED/);
    expect(() => budget.reserve({ estimatedInput: 50, maxOutput: 31 })).toThrow(/MEMORY_TASK_TOKEN_BUDGET_EXCEEDED/);
    expect(() => budget.reserve({ estimatedInput: Number.NaN, maxOutput: 15 })).toThrow(/MEMORY_TASK_TOKEN_BUDGET_EXCEEDED/);
    expect(store.snapshot).toMatchObject({ charged: 0, attempts: 0 });
    budget.reserve({ estimatedInput: 60, maxOutput: 20 }).settle({ input: 75, output: 27 });
    expect(store.snapshot).toMatchObject({ charged: 102, attempts: 1, providerExceeded: true });
    expect(() => budget.reserve({ estimatedInput: 5, maxOutput: 5 })).toThrow(/MEMORY_TASK_TOKEN_BUDGET_EXCEEDED/);
  });

  it("does not mint new budget when persisted metadata is malformed or the durable update fails", () => {
    const corrupted = { version: 1, maxTotal: 150, maxPerRequest: 100, maxOutput: 30, charged: -1, attempts: 1, providerExceeded: false };
    expect(() => resumeTaskModelBudgetSnapshot(corrupted)).toThrow(/MEMORY_TASK_TOKEN_BUDGET_UNAVAILABLE/);
    const store = createFixture();
    const budget = createTaskModelBudget(policy, { ...store.journal, persist(next) {
      if (next.charged > 0) throw Error("fixture journal unavailable");
      store.journal.persist(next);
    } });
    expect(() => budget.reserve({ estimatedInput: 25, maxOutput: 15 })).toThrow(/MEMORY_TASK_TOKEN_BUDGET_UNAVAILABLE/);
    expect(store.snapshot).toMatchObject({ charged: 0, attempts: 0 });
  });
});
