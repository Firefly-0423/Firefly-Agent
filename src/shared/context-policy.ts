import { autoCompactTriggerTokens, fitLocalContextReserves } from "./context-window";

const DEFAULT_SOFT_WINDOW = 400_000;
const LARGE_SOFT_WINDOW = 128_000;
const LARGE_WINDOW_BUFFER = 33_000;
const CUA_HARD_WINDOW = 65_536;

export function validContextTokenTarget(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export interface ContextPolicyInput {
  modelPhysicalWindow: number;
  ollamaRuntimeCapacity?: number;
  scope?: "default" | "cua";
  reservedOutputTokens?: number;
  safetyMarginTokens?: number;
  runOverrideTokens?: number;
  sessionTargetCompactTokens?: number;
  profileTargetCompactTokens?: number;
  globalTargetCompactTokens?: number;
  compactionThreshold?: number;
}
export interface ContextPolicy {
  readonly hardWindowTokens: number;
  readonly hardUsableInputTokens: number;
  readonly effectiveSoftWindow: number;
  readonly softCompactTriggerTokens: number;
  readonly reservedOutputTokens: number;
  readonly safetyMarginTokens: number;
}
export interface CompactionDiagnostics {
  readonly tripped: boolean;
  readonly misses: number;
  readonly attempts: readonly Readonly<{ beforeTokens:number; afterTokens:number; reason:"failed"|"no-benefit" }>[];
}

/** A soft target may schedule optional compaction; it cannot evict history or enlarge a provider window. */
export function resolveContextPolicy(input: ContextPolicyInput): ContextPolicy {
  const physical = validContextTokenTarget(input.modelPhysicalWindow);
  if (physical === undefined) throw new RangeError("CONTEXT_POLICY_INVALID_WINDOW");
  const hardWindowTokens = Math.min(physical, validContextTokenTarget(input.ollamaRuntimeCapacity) ?? Infinity,
    input.scope === "cua" ? CUA_HARD_WINDOW : Infinity);
  const wantedOutput = validContextTokenTarget(input.reservedOutputTokens) ?? 8192;
  const wantedMargin = input.safetyMarginTokens === 0 ? 0 : validContextTokenTarget(input.safetyMarginTokens) ?? 512;
  const { reservedOutputTokens, safetyMarginTokens } = hardWindowTokens === 1
    ? { reservedOutputTokens: 0, safetyMarginTokens: 0 }
    : fitLocalContextReserves(hardWindowTokens, wantedOutput, wantedMargin);
  const reserve = reservedOutputTokens + safetyMarginTokens;
  const hardUsableInputTokens = hardWindowTokens - reserve;
  const target = [input.runOverrideTokens, input.sessionTargetCompactTokens, input.profileTargetCompactTokens, input.globalTargetCompactTokens]
    .map(validContextTokenTarget).find(value => value !== undefined) ?? DEFAULT_SOFT_WINDOW;
  const effectiveSoftWindow = Math.min(hardWindowTokens, target);
  const smallReserves = fitLocalContextReserves(effectiveSoftWindow, Math.max(1, reservedOutputTokens), safetyMarginTokens);
  const trigger = effectiveSoftWindow >= LARGE_SOFT_WINDOW
    ? effectiveSoftWindow - Math.max(reserve, LARGE_WINDOW_BUFFER)
    : autoCompactTriggerTokens(effectiveSoftWindow, { ...smallReserves, threshold: input.compactionThreshold });
  return Object.freeze({ hardWindowTokens, hardUsableInputTokens, effectiveSoftWindow,
    softCompactTriggerTokens: Math.max(1, Math.min(hardUsableInputTokens, trigger)), reservedOutputTokens, safetyMarginTokens });
}
