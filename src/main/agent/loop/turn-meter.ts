import { isLocalModelEndpoint } from "../../../shared/custom-endpoint-state";
import { finiteNonNegative, isHarnessTier, type HarnessTier, type TurnMeterRates, type TurnMeterSnapshot } from "../../../shared/harness-tier";
import type { ChatResponse } from "../../model/providers/types";

const frontierModelIds = [
  /^claude-opus-(?:4|5)(?:[.-][0-9]+)*(?:-[0-9]{8})?$/,
  /^gpt-6(?:[.][0-9]+)*(?:-astra)?(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$/,
  /^gemini-(?:3(?:[.][0-9]+)?-pro(?:-preview(?:-[0-9]{2}-[0-9]{4})?)?|4-carbon)$/,
];
export function resolveHarnessTier(
  profile: { model: string; provider?: string; baseUrl?: string; explicitTransport?: string }, override?: unknown,
): HarnessTier {
  if (isHarnessTier(override)) return override;
  if (profile.explicitTransport === "ollama-native" || isLocalModelEndpoint(profile)) return "standard";
  const model = profile.model.trim().toLowerCase().replace(/^(anthropic|openai|google)\//, "");
  return frontierModelIds.some(pattern => pattern.test(model)) ? "frontier" : "standard";
}

export interface TurnMeterState {
  round: number;
  elapsedMs: number;
  sessionTokens: number;
  cost: number;
  usageComplete: boolean;
  costComplete: boolean;
  cacheHitRate?: number;
}
export function createTurnMeterState(): TurnMeterState {
  return { round: 0, elapsedMs: 0, sessionTokens: 0, cost: 0, usageComplete: true, costComplete: true };
}

const count = (value: unknown): value is number => finiteNonNegative(value) && Number.isSafeInteger(value);
export function createTurnMeter(tier: HarnessTier, rates?: TurnMeterRates, state = createTurnMeterState(), cacheAccounting: "separate" | "included" = "included") {
  function record(usage: ChatResponse["usage"], elapsedMs: number) {
    state.round++;
    if (finiteNonNegative(elapsedMs)) state.elapsedMs += elapsedMs;
    state.cacheHitRate = undefined;
    if (!usage || !count(usage.input) || !count(usage.output)) {
      state.usageComplete = state.costComplete = false;
      return;
    }
    const read = usage.cachedInput, write = usage.cacheCreation;
    const separate = cacheAccounting === "separate";
    const input = separate ? usage.input + (count(read) ? read : 0) + (count(write) ? write : 0) : usage.input;
    if (count(state.sessionTokens + input + usage.output)) state.sessionTokens += input + usage.output;
    else state.usageComplete = false;
    if (input > 0 && count(read) && read <= input) state.cacheHitRate = read / input;
    const validCache = (read === undefined || count(read) && read <= input) && (write === undefined || count(write));
    const uncached = separate ? usage.input : input - (read ?? 0);
    if (!rates || !validCache || (read && rates.cacheRead === undefined) || (write && rates.cacheWrite === undefined)) {
      state.costComplete = false;
      return;
    }
    const cost = (uncached * rates.input + usage.output * rates.output + (read ?? 0) * (rates.cacheRead ?? 0)
      + (write ?? 0) * (rates.cacheWrite ?? 0)) / 1_000_000;
    if (Number.isFinite(state.cost + cost)) state.cost += cost;
    else state.costComplete = false;
  }

  function snapshot(): TurnMeterSnapshot {
    return { tier, round: state.round, sessionTokens: state.sessionTokens, elapsedMs: state.elapsedMs,
      ...(state.cacheHitRate === undefined ? {} : { cacheHitRate: state.cacheHitRate }),
      ...(state.round > 0 && state.costComplete ? { estimatedCostUsd: Number(state.cost.toPrecision(10)) } : {}),
      ...(!state.usageComplete ? { partial: true } : {}) };
  }
  function line(contextTokens: number, contextWindow: number): string {
    const value = snapshot();
    const cache = value.cacheHitRate === undefined ? "—" : `${Number((value.cacheHitRate * 100).toFixed(1))}%`;
    const cost = value.estimatedCostUsd === undefined ? "=—" : `≈$${value.estimatedCostUsd}`;
    const guidance = tier === "standard" ? " · 按步骤执行，避免重复读取；复用已有结果，只读取必要片段，操作后核对结果" : "";
    return `[Per-Turn Meter] ${tier === "frontier" ? "Frontier" : "Standard"} · #${value.round + 1} · ctx≈${contextTokens}/${contextWindow} · cache=${cache} · tokens${value.partial ? "≥" : "="}${value.sessionTokens} · cost${cost} · ${Number((value.elapsedMs / 1_000).toFixed(1))}s${guidance}`;
  }
  return { record, snapshot, line };
}
