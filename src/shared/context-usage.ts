import type {ProjectedEvidenceMetadata} from "./evidence/untrusted-memory";
import { finiteNonNegative, isHarnessTier, type TurnMeterSnapshot } from "./harness-tier";

export type ContextUsageCategoryKey = "systemPrompt" | "tools" | "skills"
  | "runtimeAndToolLogs" | "conversation" | "other" | "toolDefinitions" | "retrieved";
export type ContextUsagePhase = "preRequest" | "terminal";
export type ContextUsageCategory = { tokens: number; key: ContextUsageCategoryKey };
export type MemoryUseReceipt = Readonly<{ facts: number; historyMatches: number; historyCoverage?: "complete" | "partial"; historyExcerpted?: true }>;
/** Cumulative actual physical chat sends; independent of provider token estimates. */
export type EvidenceDeliveryReceipt=Readonly<{wireRequests:number;sources:readonly ProjectedEvidenceMetadata[]}>;
export type ContextPolicyUsage = Readonly<{
  hardWindowTokens: number;
  hardUsableInputTokens: number;
  effectiveSoftWindow: number;
  softCompactTriggerTokens: number;
}>;
export type ContextCompactionDiagnostics = Readonly<{
  misses: number;
  tripped: boolean;
  attempts: readonly Readonly<{beforeTokens:number; afterTokens:number; reason:"failed" | "no-benefit"}>[];
}>;
export type ContextUsageSnapshot = {
  updatedAt: number;
  messageCount: number;
  categories: ContextUsageCategory[];
  totalTokens: number;
  contextWindowTokens: number;
  round?: number;
  runId?: string;
  phase: ContextUsagePhase;
  /** The total comes from the provider's reported token usage; the categories are estimates scaled to it. */
  measured?: boolean;
  /** Success-only Main receipt; no source text or identifiers are stored in this message. */
  memoryUse?: MemoryUseReceipt;
  evidenceDelivery?:EvidenceDeliveryReceipt;
  policy?: ContextPolicyUsage;
  diagnostics?: ContextCompactionDiagnostics;
  meter?: TurnMeterSnapshot;
};

const knownCategories = new Set<string>([
  "systemPrompt", "tools", "skills", "runtimeAndToolLogs",
  "conversation", "other", "toolDefinitions", "retrieved",
]);
function finiteNumber(candidate: unknown): candidate is number {
  return typeof candidate === "number" && Number.isFinite(candidate);
}
// token 与条数是非负整数；负数或小数说明遥测已损坏。
function wholeCount(candidate: unknown): candidate is number {
  return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0;
}
export function isMemoryUseReceipt(value: unknown): value is MemoryUseReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Partial<MemoryUseReceipt>;
  return Object.keys(data).every(key => key === "facts" || key === "historyMatches" || key === "historyCoverage" || key === "historyExcerpted")
    && wholeCount(data.facts) && wholeCount(data.historyMatches)
    && (data.historyCoverage === undefined || data.historyCoverage === "complete" || data.historyCoverage === "partial")
    && (data.historyExcerpted === undefined || (data.historyExcerpted === true && data.historyMatches > 0));
}
function narrow<T extends object>(value: unknown, fields: readonly string[]): value is T {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(field => fields.includes(field));
}
const evidenceSources=new Set(["fact","history","attachment","worldbook","workspace","project-lesson"]);
export function isEvidenceDeliveryReceipt(value:unknown):value is EvidenceDeliveryReceipt {
  if(!narrow<EvidenceDeliveryReceipt>(value,["wireRequests","sources"])||!wholeCount(value.wireRequests)
    ||!Array.isArray(value.sources)||value.sources.length>6||value.wireRequests===0&&value.sources.length!==0)return false;
  const seen=new Set<string>();
  return value.sources.every(row=>{
    if(!narrow<ProjectedEvidenceMetadata>(row,["source","utf8Bytes","entries","localTokens","status"])
      ||!evidenceSources.has(row.source)||seen.has(row.source)||!wholeCount(row.utf8Bytes)||row.utf8Bytes===0
      ||(row.entries!==undefined&&!wholeCount(row.entries))||(row.localTokens!==undefined&&!wholeCount(row.localTokens))
      ||!["complete","partial","unknown"].includes(row.status))return false;
    seen.add(row.source);return true;
  });
}
function isPolicy(value: unknown): value is ContextPolicyUsage {
  if (!narrow<ContextPolicyUsage>(value, ["hardWindowTokens","hardUsableInputTokens","effectiveSoftWindow","softCompactTriggerTokens"])) return false;
  const {hardWindowTokens:window, hardUsableInputTokens:hard, effectiveSoftWindow:target, softCompactTriggerTokens:soft} = value;
  return [window,hard,target,soft].every(wholeCount) && soft > 0 && soft <= hard && soft <= target && hard <= window && target <= window;
}
function isMeter(value: unknown): value is TurnMeterSnapshot {
  return narrow<TurnMeterSnapshot>(value, ["tier","round","sessionTokens","elapsedMs","cacheHitRate","estimatedCostUsd","partial"])
    && isHarnessTier(value.tier) && wholeCount(value.round) && wholeCount(value.sessionTokens) && finiteNonNegative(value.elapsedMs)
    && (value.cacheHitRate === undefined || finiteNonNegative(value.cacheHitRate) && value.cacheHitRate <= 1)
    && (value.estimatedCostUsd === undefined || finiteNonNegative(value.estimatedCostUsd))
    && (value.partial === undefined || value.partial === true);
}
function isDiagnostics(value: unknown): value is ContextCompactionDiagnostics {
  return narrow<ContextCompactionDiagnostics>(value, ["misses","tripped","attempts"])
    && wholeCount(value.misses) && value.misses <= 3 && value.tripped === (value.misses === 3)
    && Array.isArray(value.attempts) && value.attempts.length === value.misses
    && value.attempts.every(attempt => narrow<ContextCompactionDiagnostics["attempts"][number]>(attempt, ["beforeTokens","afterTokens","reason"])
      && wholeCount(attempt.beforeTokens) && wholeCount(attempt.afterTokens) && (attempt.reason === "failed" || attempt.reason === "no-benefit"));
}
export function isContextUsageSnapshot(value: unknown): value is ContextUsageSnapshot {
  if (!value || typeof value !== "object") return false;
  const usage = value as Partial<ContextUsageSnapshot>;
  if (usage.phase !== "preRequest" && usage.phase !== "terminal") return false;
  if (!wholeCount(usage.contextWindowTokens) || usage.contextWindowTokens < 1) return false;
  if (!wholeCount(usage.totalTokens)) return false;
  if (!wholeCount(usage.messageCount)) return false;
  if (!finiteNumber(usage.updatedAt)) return false;
  if (!Array.isArray(usage.categories)) return false;
  if (usage.policy !== undefined && !isPolicy(usage.policy)) return false;
  if (usage.meter !== undefined && !isMeter(usage.meter)) return false;
  if (usage.diagnostics !== undefined && !isDiagnostics(usage.diagnostics)) return false;
  if (usage.memoryUse !== undefined && (usage.phase !== "terminal" || !isMemoryUseReceipt(usage.memoryUse))) return false;
  if (usage.evidenceDelivery!==undefined&&(usage.phase!=="terminal"||!isEvidenceDeliveryReceipt(usage.evidenceDelivery)))return false;
  if (usage.measured !== undefined && typeof usage.measured !== "boolean") return false;
  return usage.categories.every((part) => part && typeof part === "object"
    && typeof part.key === "string" && knownCategories.has(part.key)
    && wholeCount(part.tokens));
}
