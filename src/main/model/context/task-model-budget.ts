import { AsyncLocalStorage } from "node:async_hooks";
import { ContextError, contextFail } from "./context-contracts";

export type TaskModelBudgetPolicy = { maxTotal: number; maxPerRequest: number; maxOutput: number };
export type TaskModelBudgetSnapshot = TaskModelBudgetPolicy & {
  version: 1; charged: number; attempts: number; providerExceeded: boolean;
};
export type TaskModelBudgetJournal = {
  read(): TaskModelBudgetSnapshot | undefined;
  /** Must durably publish the snapshot synchronously or throw before allowing any send. */
  persist(snapshot: TaskModelBudgetSnapshot): void;
};
export type TaskModelReportedUsage = { input: number; output: number; cachedInput?: number; cacheCreation?: number };
export type TaskModelAttempt = { settle(usage?: TaskModelReportedUsage): void };
export type TaskModelBudget = {
  readonly maxOutput: number;
  reserve(input: { estimatedInput: number; maxOutput: number; signal?: AbortSignal }): TaskModelAttempt;
};

export const TASK_TOKEN_BUDGET_EXCEEDED = "MEMORY_TASK_TOKEN_BUDGET_EXCEEDED";
export const TASK_TOKEN_BUDGET_UNAVAILABLE = "MEMORY_TASK_TOKEN_BUDGET_UNAVAILABLE";
export const TASK_TOKEN_OUTPUT_UNVERIFIED = "MEMORY_TASK_TOKEN_OUTPUT_UNVERIFIED";

export function isTaskModelBudgetError(error: unknown): error is ContextError {
  return error instanceof ContextError && [TASK_TOKEN_BUDGET_EXCEEDED, TASK_TOKEN_BUDGET_UNAVAILABLE, TASK_TOKEN_OUTPUT_UNVERIFIED].includes(error.code);
}

const scope = new AsyncLocalStorage<TaskModelBudget>();
export const currentTaskModelBudget = (): TaskModelBudget | undefined => scope.getStore();
export function runInTaskModelBudget<T>(budget: TaskModelBudget, work: () => T): T { return scope.run(budget, work); }

const tokens = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown): value is number => tokens(value) && value > 0;

export function resumeTaskModelBudgetSnapshot(value: unknown): TaskModelBudgetSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE);
  const { version, maxTotal, maxPerRequest, maxOutput, charged, attempts, providerExceeded } = value as Partial<TaskModelBudgetSnapshot>;
  if (version !== 1 || !positive(maxTotal) || !positive(maxPerRequest) || !positive(maxOutput)
    || maxOutput >= maxPerRequest || maxPerRequest > maxTotal || !tokens(charged) || !tokens(attempts)
    || !attempts && charged !== 0 || typeof providerExceeded !== "boolean") contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE);
  return { version, maxTotal, maxPerRequest, maxOutput, charged, attempts, providerExceeded };
}

function knownCharge(usage: TaskModelReportedUsage): number | undefined {
  if (!tokens(usage.input) || !tokens(usage.output)) return undefined;
  if (!usage.input && !usage.cachedInput && !usage.cacheCreation) return undefined;
  if (usage.cachedInput !== undefined && !tokens(usage.cachedInput)) return undefined;
  if (usage.cacheCreation !== undefined && !tokens(usage.cacheCreation)) return undefined;
  // Anthropic reports uncached, cache-read, and cache-write inputs separately.
  const fullInput = usage.input + (usage.cacheCreation === undefined ? 0 : (usage.cachedInput ?? 0) + usage.cacheCreation);
  const combined = fullInput + usage.output;
  return tokens(combined) ? combined : undefined;
}

export function createTaskModelBudget(policy: TaskModelBudgetPolicy, journal: TaskModelBudgetJournal): TaskModelBudget {
  const initial = resumeTaskModelBudgetSnapshot({ version: 1, ...policy, charged: 0, attempts: 0, providerExceeded: false });
  let failed = false;
  function checked<T>(operation: () => T): T {
    if (failed) contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE);
    try { return operation(); }
    catch { failed = true; return contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE); }
  }
  const persisted = checked(() => journal.read());
  if (!persisted) checked(() => journal.persist(initial));
  else resumeTaskModelBudgetSnapshot(persisted);
  const current = () => checked(() => resumeTaskModelBudgetSnapshot(journal.read()));
  return {
    get maxOutput() { return Math.min(policy.maxOutput, current().maxOutput); },
    reserve({ estimatedInput, maxOutput, signal }) {
      signal?.throwIfAborted();
      const before = current();
      const estimate = estimatedInput + maxOutput;
      const limit = Math.min(policy.maxTotal, before.maxTotal);
      if (before.providerExceeded || !tokens(estimatedInput) || !tokens(maxOutput) || !positive(estimate)
        || maxOutput > Math.min(policy.maxOutput, before.maxOutput)
        || estimate > Math.min(policy.maxPerRequest, before.maxPerRequest)
        || estimate > limit - before.charged || before.attempts >= Number.MAX_SAFE_INTEGER) contextFail(TASK_TOKEN_BUDGET_EXCEEDED);

      // Pending attempts are debits too: restart/abort does not make unknown provider work free.
      checked(() => journal.persist({ ...before, charged: before.charged + estimate, attempts: before.attempts + 1 }));
      let settled = false;
      return {
        settle(usage) {
          if (settled) return;
          settled = true;
          const measured = usage && knownCharge(usage);
          if (measured === undefined || measured === 0) return;
          const latest = current();
          const settledCharge = latest.charged - estimate + measured;
          if (latest.charged < estimate || !tokens(settledCharge)) contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE);
          checked(() => journal.persist({ ...latest, charged: settledCharge,
            providerExceeded: latest.providerExceeded || usage!.output > maxOutput || measured > estimate || settledCharge > limit }));
        },
      };
    },
  };
}
