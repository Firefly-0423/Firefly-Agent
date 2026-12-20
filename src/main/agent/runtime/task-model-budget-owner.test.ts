import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { expect, it } from "vitest";
import { AgentRunStore } from "../loop/run-store";
import { openTaskModelBudget } from "./task-model-budget-owner";

it("reopens the same main/child allowance after interruption without recharging an unknown prior send", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p21-budget-journal-"));
  const write = (store: AgentRunStore, runId: string, resumedFromRunId?: string) => store.create({
    conversationId: "workspace-task", runId, resumedFromRunId, messages: [],
    request: { provider: "fixture", model: "synthetic", mode: "work", contextWindowTokens: 36_000,
      promptFingerprint: "fixture", toolSchemaFingerprint: "fixture" },
  });
  try {
    let store = new AgentRunStore(root);
    write(store, "task-first");
    const first = openTaskModelBudget(store, "task-first", "workspace-task", 36_000);
    first.reserve({ estimatedInput: 1000, maxOutput: 500 });
    store.markTerminal("task-first", "interrupted");

    store = new AgentRunStore(root);
    write(store, "task-resume", "task-first");
    const parent = openTaskModelBudget(store, "task-resume", "workspace-task", 128_000);
    const child = openTaskModelBudget(store, "task-resume", "workspace-task", 128_000);
    expect(store.readTaskModelBudget("task-first", "workspace-task")).toMatchObject({ charged: 1500, attempts: 1, maxTotal: 300_000 });
    expect(store.readTaskModelBudget("task-resume", "workspace-task")).toBeUndefined();
    const one = parent.reserve({ estimatedInput: 550, maxOutput: 170 });
    child.reserve({ estimatedInput: 620, maxOutput: 200 }).settle({ input: 40, output: 10 });
    one.settle(); one.settle({ input: 4, output: 5 });
    expect(store.readTaskModelBudget("task-first", "workspace-task")).toMatchObject({ charged: 2270, attempts: 3, maxTotal: 300_000 });
    expect(() => openTaskModelBudget(store, "task-resume", "different-task", 128_000)).toThrow("MEMORY_TASK_TOKEN_BUDGET_UNAVAILABLE");
    store.markTerminal("task-resume", "completed");
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});
