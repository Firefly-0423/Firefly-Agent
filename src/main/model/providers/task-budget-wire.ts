import { contextFail } from "../context/context-contracts";
import { currentTaskModelBudget, TASK_TOKEN_OUTPUT_UNVERIFIED, type TaskModelAttempt, type TaskModelReportedUsage } from "../context/task-model-budget";
import type { ChatRequest, Transport } from "./types";

/** Clamp before serialization and before any prompt digest, to the same cap on retries. */
export function capTaskModelOutput<T extends ChatRequest>(request: T, transport: Transport): T {
  const budget = currentTaskModelBudget();
  if (!budget) return request;
  const defaultCap = transport === "anthropic" || transport === "ollama-native" ? 4_096 : budget.maxOutput;
  return { ...request, maxTokens: Math.min(request.maxTokens ?? defaultCap, budget.maxOutput) };
}
export function serializedOutputCap(wire: Record<string, unknown>, transport: Transport): number | undefined {
  const protocolMax = transport === "google-genai"
    ? (wire.generationConfig as { maxOutputTokens?: unknown } | undefined)?.maxOutputTokens
    : transport === "ollama-native" ? (wire.options as { num_predict?: unknown } | undefined)?.num_predict
      : undefined;
  const values = [protocolMax, wire.max_tokens, wire.max_output_tokens, wire.max_completion_tokens].filter(value => value !== undefined);
  if (!values.length || values.some(value => typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) return undefined;
  return Math.max(...values as number[]);
}

export function reserveTaskSerializedBody(
  body: string, transport: Transport, signal?: AbortSignal,
): TaskModelAttempt | undefined {
  if (!currentTaskModelBudget()) return undefined;
  const wire = JSON.parse(body) as Record<string, unknown>;
  // Prepared dispatch provides separately verified cache usage. A direct body
  // containing only a Google cache handle has no countable local input proof.
  return reserveTaskWire(body, wire.cachedContent === undefined ? serializedOutputCap(wire, transport) : undefined, signal);
}

/** Anthropic normally reports three separate input buckets. Missing zero
 * cache creation in an Anthropic receipt must not erase its cache reads. */
export function settleTaskWire(
  lease: TaskModelAttempt | undefined, usage: TaskModelReportedUsage | undefined, transport: Transport,
): void {
  lease?.settle(transport === "anthropic" && usage ? { ...usage, cacheCreation: usage.cacheCreation ?? 0 } : usage);
}

/** A host admission metric, not provider billable usage: bytes reserve framing headroom. */
export function reserveTaskWire(
  serializedBody: string, maxOutputTokens: number | undefined, signal?: AbortSignal, cachedInputTokens = 0,
): TaskModelAttempt | undefined {
  const budget = currentTaskModelBudget();
  if (!budget) return undefined;
  if (maxOutputTokens === undefined) contextFail(TASK_TOKEN_OUTPUT_UNVERIFIED);
  return budget.reserve({ estimatedInput: Buffer.byteLength(serializedBody, "utf8") + cachedInputTokens + 256, maxOutput: maxOutputTokens, signal });
}
