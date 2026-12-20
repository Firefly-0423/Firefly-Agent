import { contextFail } from "../../model/context/context-contracts";
import { createTaskModelBudget, TASK_TOKEN_BUDGET_UNAVAILABLE } from "../../model/context/task-model-budget";
import type { AgentRunStore } from "../loop/run-store";

export function openTaskModelBudget(store: AgentRunStore, runId: string, conversationId: string, contextWindow: number) {
  const visited = new Set<string>();
  let root = runId;
  for (;;) {
    if (visited.size >= 128 || visited.has(root)) contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE);
    visited.add(root);
    const source = store.get(root);
    if (!source || source.conversationId !== conversationId) contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE);
    if (!source.resumedFromRunId) break;
    root = source.resumedFromRunId;
  }
  const capacity = Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : 128_000;
  // Per-call admission and task total are independent of (and never a substitute for) the vendor context limit.
  const maxTotal = Math.min(4_000_000, Math.max(300_000, capacity * 6));
  const maxPerRequest = Math.min(maxTotal, Math.max(24_000, Math.ceil(capacity * 4.25)));
  const maxOutput = Math.min(8_192, Math.max(256, Math.floor(capacity / 4)));
  return createTaskModelBudget({ maxTotal, maxPerRequest, maxOutput }, {
    read: () => store.readTaskModelBudget(root, conversationId),
    persist: (snapshot) => store.recordTaskModelBudget(root, conversationId, snapshot),
  });
}
