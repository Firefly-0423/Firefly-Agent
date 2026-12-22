import type { FactView, SourceRef } from "./memory-contracts";

/** Renderer DTOs only. No actor tokens, provider handles, keys or filesystem paths. */
export interface PanelRecallSnapshot {generation:number;projectionRevision:number;visibilityRevision:number}
export interface MemoryPanelFact extends FactView {recall?:PanelRecallSnapshot & {visibility:"normal"|"archived";pinned:boolean;strength:number}}
export type MemoryPanelAction=LegacyPanelAction | (PanelRecallSnapshot & {kind:"projection";id:string;expectedRevision:number;action:"pin"|"unpin"|"archive"|"restore"});
interface LegacyPanelAction {
  kind: "confirm" | "reject" | "correct" | "forget";
  id: string;
  expectedRevision: number;
  text?: string;
  contentHash?: string;
}
export interface MemoryPanelOutcome {
  status: "candidate" | "active" | "rejected" | "suppressed" | "forgotten" | "pending-review";
  reason?: string;
  candidateId?: string;
  candidateRevision?: number;
  factId?: string;
  factRevision?: number;
}
export interface MemoryPanelCandidate {
  /** Content readiness only; source, scope, suppression and conflict checks still run on confirmation. */
  reviewState: "ready" | "reference-only";
  time?: import("./memory-contracts").FactTime;
  candidateId: string;
  revision: number;
  attribute: string;
  value: string | null;
  assertion: string;
  reason: string;
  sourceRef: SourceRef;
  occurredAt?: number | null;
  /** Where the candidate would apply once confirmed. */
  scope?: "global" | "project";
  /** Opaque handle for the candidate's project, equal for items of the same project during one run. Never the project key. */
  projectRef?: string;
  projectName?: string;
  /** Title of the conversation the candidate came from, when Main still has it. Decoration, never authority. */
  sourceTitle?: string;
  /** Main-internal; removed before the renderer sees it. */
  projectKey?: string;
  contentHash?: string;
}
/** Structural mirror of the metadata-only native PresenceCoverage, without a Main import. */
export interface MemoryPanelCoverage {
  status: "measured" | "not-measured";
  reason?: string;
  population: number | null;
  present: number | null;
  missing: number | null;
  unknownDenied: number | null;
  exactRatio: number | null;
  lowerRatio: number | null;
  upperRatio: number | null;
  reasons: Readonly<Record<string, number>>;
  evidence: { status: "not-evaluated"; eligible: null; ineligible: null; unknown: number | null; ratio: null };
}
export interface MemoryPanelState {
  facts: MemoryPanelFact[];
  candidates: MemoryPanelCandidate[];
  coverage: MemoryPanelCoverage;
  backendStatus: { available: boolean; reason?: string };
}
export interface MemoryPanelSourceAudit {
  factId: string;
  revision: number | null;
  status: "eligible" | "pending-review" | "forgotten";
  reason: string;
  sources: Array<{
    sourceId: string;
    revision: number;
    kind: "automatic" | "explicitUserConfirmed" | "review";
    validity: string;
    occurredAt: number | null;
  }>;
}
export interface MemoryPolicyPanelApi {
  getState(): Promise<MemoryPanelState>;
  onInvalidated?(receive:()=>void):()=>void;
  applyAction(action: MemoryPanelAction): Promise<MemoryPanelOutcome>;
  auditSource(factId: string): Promise<MemoryPanelSourceAudit>;
}
