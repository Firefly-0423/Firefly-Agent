export type HarnessTier = "frontier" | "standard";
export type TurnMeterSnapshot = Readonly<{
  tier: HarnessTier;
  round: number;
  sessionTokens: number;
  elapsedMs: number;
  cacheHitRate?: number;
  estimatedCostUsd?: number;
  partial?: true;
}>;

/** Opt-in USD per million tokens; a model name never grants an assumed rate. */
export interface TurnMeterRates {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export function isHarnessTier(value: unknown): value is HarnessTier {
  return value === "frontier" || value === "standard";
}

export function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function normalizeTurnMeterRates(value: unknown): TurnMeterRates | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { input, output, cacheRead, cacheWrite } = value as Partial<TurnMeterRates>;
  if (!finiteNonNegative(input) || !finiteNonNegative(output)
    || (cacheRead !== undefined && !finiteNonNegative(cacheRead))
    || (cacheWrite !== undefined && !finiteNonNegative(cacheWrite))) return;
  return { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) };
}
