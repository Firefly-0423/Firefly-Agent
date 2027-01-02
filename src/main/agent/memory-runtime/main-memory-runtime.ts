import { createNativeContinuity } from "../../model/providers/native-continuation";
import { bindAssistantOrigin } from "../loop/transcript-sink";
import { recordLlmSpan } from "../../base/telemetry";
import {probeInboundEvidence,mergeInboundTaint,type InboundProbeResult} from "../governance/inbound-injection-probe";
import {prepareRecallWireEvidence,factSelectionKey,type RecallWireSet,type RecallSelection} from "./recall-wire-evidence";
import { clearOldToolPayloads, protectedToolUnitIds, STORED_FACT_POLICY } from "../../model/context/working-context";
import { estimateMessageTokens, estimateTokens } from "../loop/context-manager";
import { createTurnMeter, createTurnMeterState, resolveHarnessTier, type TurnMeterState } from "../loop/turn-meter";
import type { HarnessTier, TurnMeterRates } from "../../../shared/harness-tier";
import { artifactObservationsForRun, replayArtifactPagesOnReceipts } from "../../model/prompt/artifact-observation";
import { liveDesktopObservation } from "../../model/prompt/desktop-observation";
import type { MainMemoryRun } from "../loop/run-ports";
export type { MainMemoryRun };
import type { MainActorAuthority } from "../../memory/core/main-actor-authority";
import { canonicalJson } from "../../memory/core/repository-types";
import { readHistoryEvidence } from "../../memory/history/main-history";
import type { createMainSourceRegistry } from "../../memory/sources/source-registry";
import { AgentRuntimeError } from "../../model/errors/agent-runtime-error";
import { captureStableSystemCacheProof, readStableSystemCacheProof, readTrustedPromptContext } from "../../model/prompt/prompt-layers";
import { isExplicitStreamUnsupported } from "../../model/providers/stream-support";
import type { TranscriptSink } from "../loop/transcript-sink";
import { dispatchPreparedModelCall, prepareModelCall, preparedEvidenceMetadata, type PreparedModelCall, type PreparedModelCallInput } from "../../model/providers/prepared-model-call";
import { copyResponseJson } from "../../model/providers/response-request-snapshot";
import {wireRequestCount, verifiedWireHttpStatus, attachWireFailure, httpFailure} from "../../model/providers/wire-attempt";
import type {ProjectedEvidenceMetadata} from "../../../shared/evidence/untrusted-memory";
import type {EvidenceDeliveryReceipt} from "../../../shared/context-usage";
import type { SdkStreamRunInput } from "../../model/providers/sdk-stream/runtime";
import type { ChatMessage, ChatRequest, ChatResponse, ChatVendorAdapter, VendorConfig } from "../../model/providers/types";
import { isOllamaContextLimitCode } from "../../../shared/run-failure";
import { ContextError, contextFail, type ContextBudget, type ContextFact, type ContextTransport, type ContextUnit, type PreparedRequest, type TokenCounter } from "../../model/context/context-contracts";
import { createMainContext } from "../../memory/context/main-context";
import type { MemoryRunAuthority, MemoryRunContext, MemoryRunGrant } from "../../memory/context/main-memory-contracts";
import { assertContextSecretFree, maskContextSecrets } from "../../memory/core/source-secret-screen";
import { planManagedGoogleCache, sendManagedGoogleCache } from "../../model/providers/google-managed-cache";
import { requestDigest, selectBudget } from "../../memory/core/token-budget";
import { isTaskModelBudgetError } from "../../model/context/task-model-budget";
import {factContextMessages as memoryMessages} from "../../memory/context/fact-context-messages";

export interface MainMemoryModelBinding {
  signContinuation?(scope: readonly string[]): string;
  readonly policy?: import("../../../shared/context-policy").ContextPolicy;
  readonly profileId: string;
  readonly revision: number;
  readonly config: VendorConfig;
  readonly adapter: ChatVendorAdapter;
  readonly counter: TokenCounter;
  readonly budget: ContextBudget;
  /** Revalidates the saved profile/configuration revision without mutating settings. */
  assertCurrent(): void;
}
type SearchSendFrame=import("../loop/search-observation").SearchSendFrame;
export type MainMemoryCapturedContext = Omit<Parameters<ReturnType<typeof createMainContext>["assemble"]>[1], "sessionId" | "signal"> & {
  /** Synchronous Main capture fence, rechecked at the SDK's final wire-send boundary. */
  assertCurrent(): void;
  /** Main-owned coverage description, included in the same counted system frame. */
  contextNotice?: string;
  /** Do not retain diagnostic prompts or model replies with transient authorized retrieval. */
  transientRetrieval?:boolean;
  searchFrame?: SearchSendFrame;
  /** Optional Main-only projection tied to the exact authorized historical transcript prefix. */
  summaryProjection?: { id: string; token: object; messages: ChatMessage[] };
  historyCoverage?: import("../../../shared/context-usage").MemoryUseReceipt["historyCoverage"];
};
export interface MainMemoryRunLifecycle {
  readonly signal: AbortSignal;
  assertCurrent(): void;
  /** Track the real operation, including rejection, until resources may safely close. */
  track<T>(operation: () => Promise<T>): Promise<T>;
}
/** Supplied only by trusted Main composition; strings from the request confer no source authority. */
export interface MainMemoryCapture {
  getAcceptedCompactionGeneration?():number|undefined;
  getCompactionDiagnostics?(): import("../../../shared/context-policy").CompactionDiagnostics;
  capture(request: Readonly<ChatRequest>, signal: AbortSignal, logical?:object): Promise<MainMemoryCapturedContext>;
  /** Receives the opaque successful snapshot only inside trusted Main composition. */
  onResponse?(response: { snapshot: object; signal: AbortSignal }): void | Promise<void>;
  /** Must preserve the genuine sink binding and canonical mutation/commit proof. */
  bindSink?(sink: TranscriptSink, lifecycle: MainMemoryRunLifecycle): TranscriptSink;
  close?(): Promise<void>;
}
export interface MainMemoryTemporaryCapture extends Pick<MainMemoryCapture, "bindSink" | "close"> {
  /** Main-owned in-memory transcript view; never reconstructed from caller history. */
  captureTemporary(request: Readonly<ChatRequest>, signal: AbortSignal,logical?:object): Promise<{ units: ContextUnit[]; searchFrame?:SearchSendFrame; assertCurrent(): void }>;
}
export interface MainMemoryRuntimeOptions {
  transcriptLineage?(session: string): string | undefined;
  actorAuthority: MainActorAuthority;
  registry: ReturnType<typeof createMainSourceRegistry>;
  transport: ContextTransport;
  runAuthority: MemoryRunAuthority;
  resolveModel(grant: MemoryRunGrant, localRunWindow?: number, ollamaRunCapacity?: import("../../model/config/ollama-show").RunContextCapacity, target?: import("./production-model-registry").RunCompactTarget): MainMemoryModelBinding;
  createCapture(input: { context: ReturnType<typeof createMainContext>; run: Readonly<MemoryRunContext>; modelBudget: ContextBudget; policy?: import("../../../shared/context-policy").ContextPolicy; runOptions: MainMemoryRunOptions; verifyContinuation: (message:ChatMessage)=>boolean }): MainMemoryCapture;
  createTemporaryCapture?(input: { run: Readonly<MemoryRunContext> }): MainMemoryTemporaryCapture;
  clock?: () => number;
  onModelExecution?: PreparedModelCallInput["onModelExecution"];
  desktopMeterOptions?(identity: Readonly<MemoryRunContext>["identity"]): { tier?: HarnessTier; rates?: TurnMeterRates };
  /** Owner closes its one shared backend after every real operation has settled. */
  close?(): Promise<void>;
}
/** Trusted Main observer allocation. No IDs or callbacks are accepted from model/IPC call DTOs. */
export interface MainMemoryRunOptions {
  guardWorkspaceFileResults?:boolean;
  historyAffiliation?:(entry:import("../../conversation/transcript/conversation-transcript-types").TranscriptEntry)=>import("../../memory/history/history-origins").HistoryAffiliation|undefined;
  evidenceEpoch?:import("./desktop-evidence-epoch").DesktopEvidenceEpoch;
  prepareRunEvidence?:import("./run-evidence-source").PrepareRunEvidence;
  /** Resolved by Main, never accepted from IPC/model calls. */
  localRunWindow?: number;
  compactTarget?: import("./production-model-registry").RunCompactTarget;
  lifecycleHooks?: import("../loop/lifecycle-hooks").RunLifecycleHooks;
  ollamaRunCapacity?: import("../../model/config/ollama-show").RunContextCapacity;
  createModelExecutionObserver?: () => PreparedModelCallInput["onModelExecution"];
}
export interface MainMemoryRuntime {
  openRun(grant: MemoryRunGrant, options?: MainMemoryRunOptions): Promise<MainMemoryRun>;
  quiesce(): void;
  close(): Promise<void>;
}
function frozen<T>(value: T): T {
  if (value && typeof value === "object") { for (const child of Object.values(value)) frozen(child); Object.freeze(value); }
  return value;
}
function safeFailure(error: unknown, fallback: string, signal?: AbortSignal): never {
  if (signal?.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
  if (error instanceof AgentRuntimeError && (error.code === "E_MODEL_REQUEST_TIMEOUT" || error.code === "E_MODEL_CONNECTION_LOST")) contextFail(error.code);
  // Keep the exact unknown-send error, including only its private owner-issued
  // diagnostic, without altering its execution code or cancellation handling.
  if (error instanceof ContextError && error.code === "MEMORY_CONTEXT_SEND_UNKNOWN") throw error;
  if (error instanceof Error && /^(MEMORY_[A-Z0-9_]{1,100}|E_MODEL_REQUEST_TIMEOUT|E_MODEL_CONNECTION_LOST)$/.test(error.message)) contextFail(error.message);
  contextFail(fallback);
}
function explicitStreamRejection(error: unknown): boolean {
  const seen = new Set<unknown>(); let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { status?: unknown; cause?: unknown };
    if ((record.status === 400 || record.status === 422) && isExplicitStreamUnsupported(current)) return true;
    current = record.cause;
  }
  return false;
}
/** Only an explicit image capability refusal on a definite 400/422 is retryable.
 * Never expose provider text or infer this from caller messages or transport names. */
function explicitImageRejection(error: unknown): boolean {
  const seen = new Set<unknown>(); let current = error;
  const imageUnsupported = /(?:\b(?:images?|image_url|image inputs?|vision|multimodal)\b[^\r\n]{0,60}(?:not supported|unsupported|does not support|unavailable)|(?:not supported|unsupported|does not support)[^\r\n]{0,60}\b(?:images?|image_url|image inputs?|vision|multimodal)\b|不支持.{0,12}(?:图片|图像|视觉|多模态)|(?:图片|图像|视觉|多模态).{0,12}不支持)/i;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current); const record = current as { status?: unknown; message?: unknown; cause?: unknown };
    if ((record.status === 400 || record.status === 422) && typeof record.message === "string" && imageUnsupported.test(record.message)) return true;
    current = record.cause;
  }
  return false;
}
function contextMessages(units: ContextUnit[]): ChatMessage[] {
  return units.flatMap(unit => unit.messages.map(message => {
    const { text, toolCallIds: _ids, ...fields } = message;
    // Rich canonical payloads retain their transport envelopes; text remains the searchable projection.
    return { ...fields, content: (message as typeof message & { content?: ChatMessage["content"] }).content ?? text };
  }));
}
/** Shared Main owner. Each run has isolated preparation state; all use the same actor mutation queue. */
export function createMainMemoryRuntime(options: MainMemoryRuntimeOptions): MainMemoryRuntime {
  let closing = false, closePromise: Promise<void> | undefined;
  const runs = new Set<{ quiesce(): void; close(): Promise<void> }>();
  const usedRuns = new Set<string>();
  const evidenceAuthority=new WeakMap<object,MemoryRunGrant>();
  const sessionMeters = new WeakMap<object, TurnMeterState>();
  const assertOpen = () => { if (closing) contextFail("MEMORY_CONTEXT_RUNTIME_CLOSED"); };

  async function openRun(grant: MemoryRunGrant, runOptions: MainMemoryRunOptions = {}): Promise<MainMemoryRun> {
    const createModelExecutionObserver = runOptions.createModelExecutionObserver;
    assertOpen();
    let run: Readonly<MemoryRunContext>, supplied: MainMemoryModelBinding;
    try { run = options.runAuthority.require(grant); }
    catch (error) { return safeFailure(error, "MEMORY_RUN_DENIED"); }
    const temporary = run.identity.sessionMode === "temporary";
    if (temporary && !options.createTemporaryCapture) contextFail("MEMORY_CONTEXT_TEMPORARY_UNSUPPORTED");
    const actor = options.actorAuthority.requireActor(run.actorToken);
    const key = canonicalJson({ scope: actor.scopeKey, actor: actor.actorKey, provider: actor.providerId, session: actor.sessionId, run: run.identity.runId });
    if (usedRuns.has(key)) contextFail("MEMORY_CONTEXT_RUN_REUSED");
    try { supplied = options.resolveModel(grant, runOptions.localRunWindow, runOptions.ollamaRunCapacity, runOptions.compactTarget); supplied.assertCurrent(); }
    catch (error) { return safeFailure(error, "MEMORY_RUN_PROFILE_DENIED"); }
    if (supplied.profileId !== run.identity.modelProfileId || !Number.isSafeInteger(supplied.revision) || supplied.revision < 1) contextFail("MEMORY_RUN_PROFILE_DENIED");
    if (supplied.revision !== run.profileRevision) contextFail("MEMORY_RUN_PROFILE_CHANGED");
    const profileRevision = supplied.revision;
    const sign = supplied.signContinuation, session = run.identity.sessionId;
    const lineage = options.transcriptLineage?.(session);
    const continuity = createNativeContinuity(supplied.adapter, sign && lineage
      ? (row,digest) => sign([run.accountKey ?? actor.scopeKey, actor.scopeKey, actor.actorKey, session, lineage, row, digest]) : undefined);
    const config = frozen(copyResponseJson(supplied.config, true)), configJson = canonicalJson(config);
    const budget = frozen(copyResponseJson(supplied.budget, true));
    const capability = frozen(copyResponseJson(supplied.counter.capability, true));
    const desktopMeter = run.identity.entry === "desktop" ? options.desktopMeterOptions?.(run.identity) : undefined;
    let meter: ReturnType<typeof createTurnMeter> | undefined;
    if (desktopMeter) {
      const state = sessionMeters.get(run.actorToken) ?? createTurnMeterState();
      sessionMeters.set(run.actorToken, state);
      meter = createTurnMeter(resolveHarnessTier(config, desktopMeter.tier), desktopMeter.rates, state,
        supplied.adapter.transport === "anthropic" ? "separate" : "included");
    }
    const controller = new AbortController(), signal = AbortSignal.any([run.signal, controller.signal]);
    let stopped = false, runClose: Promise<void> | undefined, active: {
      request: ChatRequest; signal: AbortSignal; desktop?: ReturnType<typeof liveDesktopObservation>; artifacts?: ReturnType<typeof artifactObservationsForRun>; trustedPromptContext: ChatMessage[]; contextNotice?: string; transientRetrieval?:boolean; searchFrame?:SearchSendFrame;
      summaryProjection?: Omit<NonNullable<MainMemoryCapturedContext["summaryProjection"]>, "token">;
      recallWire?:RecallWireSet;
      extra?:readonly import("../../../shared/evidence/untrusted-memory").PreparedEvidenceV1[];
      requiredEvidence?:import("../../model/providers/prepared-model-call").PreparedModelCallOptions["requiredEvidence"];
      meterToolTokens?: number;
      cache: Map<string, PreparedModelCall>; calls: Map<string, PreparedModelCall>; validateCurrent?: () => void;
    } | undefined;
    let responsePreparation: typeof active;
    let tail: Promise<unknown> = Promise.resolve();
    const pending = new Set<Promise<unknown>>();
    function assertCurrent() {
      if (signal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
      if (stopped || closing) contextFail("MEMORY_CONTEXT_RUNTIME_CLOSED");
      options.runAuthority.require(grant); supplied.assertCurrent();
      if (supplied.revision !== profileRevision) contextFail("MEMORY_RUN_PROFILE_CHANGED");
      if (supplied.profileId !== run.identity.modelProfileId || supplied.config.model !== config.model
        || canonicalJson(copyResponseJson(supplied.config, true)) !== configJson
        || canonicalJson(copyResponseJson(supplied.counter.capability, true)) !== canonicalJson(capability)
        || canonicalJson(copyResponseJson(supplied.budget, true)) !== canonicalJson(budget)) contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
    }
    function track<T>(operation: () => Promise<T>): Promise<T> {
      // Invoke synchronously: context.dispatch owns the last no-await mutation/send boundary.
      const result = operation(); pending.add(result);
      void result.then(() => { pending.delete(result); }, () => { pending.delete(result); });
      return result;
    }
    const counter: TokenCounter = { capability, count: async (request, countOptions) => {
      assertCurrent(); const value = await supplied.counter.count(request, countOptions); assertCurrent(); return value;
    } };
    const observationGates=new WeakMap<PreparedModelCall,()=>void>();
    function prepare(units: ContextUnit[], facts: ContextFact[], sOnly = false): PreparedRequest {
      assertCurrent(); const frame = active ?? responsePreparation;
      if (!frame) contextFail("MEMORY_CONTEXT_RUNTIME_INACTIVE");
      const cacheKey = canonicalJson({ sOnly, units, facts });
      const cached = frame.cache.get(cacheKey); if (cached) return cached.request;
      // A response commit can only reuse an already counted frame, never serialize a new one.
      if (!active) contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
      const recall=frame.recallWire;
      const selectedEvidence=recall?[...(sOnly?[]:facts.map(f=>{const p=recall.facts.get(factSelectionKey(f));if(!p)throw Error("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");return p})),
        ...units.flatMap(u=>recall.history.has(u.id)?[recall.history.get(u.id)!]:[])]:[];
      const contextWithProjection = units.filter(u=>!recall?.history.has(u.id)).flatMap(unit => frame.summaryProjection?.id === unit.id
        ? frame.summaryProjection.messages : contextMessages([unit]));
      const compiled = clearOldToolPayloads(contextWithProjection, estimateTokens);
      const systems = frame.request.messages.filter(message => message.role === "system");
      const includesFactPolicy = systems.some(message => typeof message.content === "string" && message.content.includes(STORED_FACT_POLICY));
      // The local wire's num_predict must carry the actual budget, including S-only counting
      // and small allocations. The adapter's unbound fallback is not an admission limit.
      const maxTokens = supplied.adapter.transport==="ollama-native"
        ? Math.min(frame.request.maxTokens ?? budget.reservedOutputTokens,budget.reservedOutputTokens)
        : frame.request.maxTokens;
      const prefix = sOnly ? [] : [...systems, ...(recall
        ? (facts.length && !includesFactPolicy ? [{ role:"system" as const, content:STORED_FACT_POLICY }] : [])
        : memoryMessages(facts, !includesFactPolicy))];
      const request: ChatRequest = sOnly
        ? { model: config.model, stream: false, ...(maxTokens === undefined ? {} : { maxTokens }), messages: compiled }
        : { ...frame.request,
          ...(maxTokens!==undefined ? { maxTokens } : supplied.adapter.transport === "google-genai"
            ? { maxTokens: budget.reservedOutputTokens } : {}),
          messages: [...prefix,
          ...replayArtifactPagesOnReceipts(compiled, frame.artifacts ?? [], maskContextSecrets),
          ...(frame.contextNotice ? [{ role: "user" as const, content: `<runtime_context>\n${frame.contextNotice}\n</runtime_context>` }] : []),
          ...frame.trustedPromptContext, ...(frame.desktop ? [frame.desktop.message] : [])] };
      const dynamicTail = !sOnly && meter ? meter.line(
        estimateMessageTokens(request.messages) + (frame.meterToolTokens ??=
          request.tools?.length ? estimateTokens(JSON.stringify(request.tools)) : 0),
        budget.maxContextTokens,
      ) : undefined;
      // 先在正式会话中找本轮起点，避免把后加的运行时提示、桌面观察误认成新问题。
      let completedHistoryEnd: number | undefined;
      if (!sOnly && supplied.adapter.capability.requiresThinkingHistory) {
        for (let i = compiled.length - 1; i > 0; i--) {
          const m = compiled[i];
          if (m.role !== "user" || m.internal || m.visibility === "internal") continue;
          completedHistoryEnd = prefix.length + i;
          break;
        }
      }
      const included=[...selectedEvidence,...(sOnly?[]:frame.extra??[])];
      const call = prepareModelCall(supplied.adapter, request, config, { providerId: capability.providerId, model: capability.model, transport: capability.transport, framingVersion: capability.framingVersion }, { completedHistoryEnd, authorizeContinuation:continuity.authorize, evidence:included, validateCurrent: frame.validateCurrent ?? assertCurrent, persistDiagnostics: !temporary && !frame.desktop && !frame.summaryProjection && !frame.artifacts?.length && !frame.transientRetrieval,
        ...(!sOnly && !selectedEvidence.length && frame.requiredEvidence ? { requiredEvidence:frame.requiredEvidence } : {}),
        ...(dynamicTail ? { dynamicTail } : {}),
        ...(supplied.adapter.transport === "ollama-native" ? { ollamaContextTokens: budget.maxContextTokens } : {}) });
      const observationGate=!sOnly && frame.searchFrame?.release(request.messages);
      if(observationGate)observationGates.set(call,observationGate);
      if ((call.request.maxOutputTokens ?? 0) > budget.reservedOutputTokens) contextFail("MEMORY_CONTEXT_OUTPUT_RESERVE_INVALID");
      const probe=probeInboundEvidence(included.flatMap(p=>p.atSend()?.content??[]));if(probe)probed.set(call,probe);
      frame.cache.set(cacheKey, call);
      if (!sOnly) frame.calls.set(requestDigest(call.request), call);
      return call.request;
    }
    async function readExtra(validate:()=>void){
      const frame=active;if(!frame||!runOptions.prepareRunEvidence)return;
            const hostActor=options.actorAuthority.requireActor(run.actorToken),projectKey=hostActor.project?.()??null;
            const target=Object.freeze({runSignal:signal,evidenceEpoch:runOptions.evidenceEpoch,accountKey:run.accountKey??hostActor.scopeKey,actorKey:hostActor.actorKey,sessionId:run.identity.sessionId,projectKey,runId:run.identity.runId,modelProfileId:run.identity.modelProfileId,grantEpoch:run.grantGeneration,assertCurrent(){validate();if((options.actorAuthority.requireActor(run.actorToken).project?.()??null)!==projectKey)contextFail("MEMORY_RUN_READ_DENIED");}});
            frame.extra=await runOptions.prepareRunEvidence(target,frame.signal);target.assertCurrent();
            for(const prepared of frame.extra){const original=evidenceAuthority.get(prepared);if(original&&original!==grant)contextFail("MEMORY_RUN_READ_DENIED");evidenceAuthority.set(prepared,grant);}
            const before=frame.extra.filter(p=>p.atSend()!==null);
            frame.validateCurrent=()=>{target.assertCurrent();if(before.some(p=>!p.atSend()))contextFail("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");};
            // S-only, deltas and other direct frame checks keep the full guard.
            // The prepared request may delegate the same required permit reads
            // to its admitted body witnesses, once in each synchronous check.
            if(before.length)frame.requiredEvidence={permits:before,validateIndependentCurrent:target.assertCurrent};

    }
    function authorizeRead(target: { providerId: string; sessionId: string }) {
      assertCurrent();
      const allowed = [run.actorToken, ...run.readActorTokens].some(token => {
        const candidate = options.actorAuthority.requireActor(token);
        return candidate.scopeKey === actor.scopeKey && candidate.actorKey === actor.actorKey
          && candidate.providerId === target.providerId && candidate.sessionId === target.sessionId;
      });
      if (!allowed) contextFail("MEMORY_RUN_READ_DENIED");
    }
    const contextOptions = { historyAffiliation:runOptions.historyAffiliation, onInspectedRecall:async (selection:RecallSelection)=>{
      const frame=active;if(!frame)throw Error("MEMORY_CONTEXT_RUNTIME_INACTIVE");
      const guard=frame.validateCurrent??assertCurrent;
      const audience=()=>{guard();const actual=options.actorAuthority.requireActor(run.actorToken);return {accountKey:run.accountKey??actual.scopeKey,actorKey:actual.actorKey,sessionKey:run.identity.sessionId,projectKey:actual.project?.()??null};};
      frame.recallWire=await prepareRecallWireEvidence(selection,audience,run.grantGeneration,guard,frame.signal);
    }, actorAuthority: options.actorAuthority, registry: options.registry, transport: options.transport,
      clock: options.clock, includeFactSupportMetadata: true, protectWorkingToolHistory:true, preserveAuthorizedTurns:!!supplied.policy && run.identity.entry === "desktop", counter, budget,
      authorizeSourceRead: (_actor: unknown, ref: import("../../../shared/memory-contracts").BoundSourceRef) => authorizeRead(ref.binding),
      prepare: (units: ContextUnit[], facts: ContextFact[]) => prepare(units, facts), prepareS: (units: ContextUnit[]) => prepare(units, [], true) };
    const context = temporary ? undefined : createMainContext(contextOptions);
    let capture: MainMemoryCapture | MainMemoryTemporaryCapture;
    try { capture = temporary ? options.createTemporaryCapture!({ run }) : options.createCapture({ context: context!, run, modelBudget: budget, policy: supplied.policy, runOptions, verifyContinuation:continuity.authorize });
      if (!capture || (temporary ? typeof (capture as MainMemoryTemporaryCapture).captureTemporary : typeof (capture as MainMemoryCapture).capture) !== "function") contextFail("MEMORY_CONTEXT_CAPTURE_UNSUPPORTED"); assertCurrent(); }
    catch (error) { return safeFailure(error, "MEMORY_CONTEXT_CAPTURE_UNSUPPORTED", signal); }
    usedRuns.add(key);

    let recallTaint:InboundProbeResult|undefined;
    const probed=new WeakMap<PreparedModelCall,InboundProbeResult>();
    let memoryUse: import("../../../shared/context-usage").MemoryUseReceipt | undefined;
    let evidenceUse:EvidenceDeliveryReceipt|undefined;
    let admittedLogicalCall=false;
    const collectDelivery=(prepared:PreparedModelCall,requests:number)=>{
      // Private F0 and background sessions publish no public per-session receipt.
      if(!requests||run.identity.entry!=="desktop"||run.identity.sessionMode!=="persistent")return;
      const sources=new Map(evidenceUse?.sources.map(row=>[row.source,row]));
      for(const row of preparedEvidenceMetadata(prepared)){
        const prior=sources.get(row.source);
        const status=prior?.status==="partial"||row.status==="partial"?"partial":prior?.status==="unknown"||row.status==="unknown"?"unknown":"complete";
        const count=(key:"entries"|"localTokens")=>row[key]===undefined||prior&&prior[key]===undefined?undefined:(prior?.[key]??0)+row[key]!*requests;
        const entries=count("entries"),localTokens=count("localTokens");
        sources.set(row.source,Object.freeze({source:row.source,utf8Bytes:(prior?.utf8Bytes??0)+row.utf8Bytes*requests,status,
          ...(entries===undefined?{}:{entries}),...(localTokens===undefined?{}:{localTokens})}));
      }
      evidenceUse=Object.freeze({wireRequests:(evidenceUse?.wireRequests??0)+requests,sources:Object.freeze([...sources.values()].sort((a,b)=>a.source<b.source?-1:a.source>b.source?1:0))});
    };
    let explicitGoogleCacheAttempted = false;
    function call(input: SdkStreamRunInput & {validatePlanSend?:()=>void}): Promise<ChatResponse> {
      const validatePlanSend=input.validatePlanSend;
      let desktop: ReturnType<typeof liveDesktopObservation>;
      let artifacts: ReturnType<typeof artifactObservationsForRun>;
      let stableCacheProof: ReturnType<typeof captureStableSystemCacheProof>;
      let request: ChatRequest, trustedPromptContext: ChatMessage[], inputSignal: AbortSignal | undefined, timeoutMs: number;
      let wireAttempt: object | undefined;
      let onDelta: SdkStreamRunInput["onDelta"];
      let onDiagnostic: SdkStreamRunInput["onDiagnostic"];
      try {
        assertCurrent();
        trustedPromptContext = frozen(readTrustedPromptContext(input.request.messages));
        if (run.identity.entry === "desktop" && !temporary && config.googleContextCaching === true)
          stableCacheProof = captureStableSystemCacheProof(input.request);
        desktop = liveDesktopObservation(input.request.messages);
        artifacts = artifactObservationsForRun(input.request.messages, { runId: run.identity.runId, sessionId: run.identity.sessionId });
        // Artifact pages are applied only to their matching authorized receipt after canonical capture.
        // Never clone their bodies into the capture's untrusted request input.
        if (desktop && (run.identity.entry !== "desktop" || desktop.runId !== run.identity.runId
          || desktop.sessionId !== run.identity.sessionId)) contextFail("MEMORY_CONTEXT_OBSERVATION_INVALID");
        // Keep pixels out of capture, canonical S, transcript, summaries and diagnostics.
        // Only the final non-S frame carries them into the normal counter and egress gate.
        const source = desktop || artifacts.length ? { ...input.request,
          messages: input.request.messages.filter(message => message !== desktop?.message &&
            !artifactObservationsForRun([message], { runId: run.identity.runId, sessionId: run.identity.sessionId }).length),
        } : input.request;
        request = frozen(copyResponseJson(source, true));
        if (input.adapter !== supplied.adapter || canonicalJson(copyResponseJson(input.config, true)) !== configJson || request.model !== config.model) contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
        timeoutMs = input.timeoutMs; if (!Number.isFinite(timeoutMs) || timeoutMs < 0) contextFail("MEMORY_CONTEXT_INPUT_INVALID");
        if (!Array.isArray(request.messages)) contextFail("MEMORY_CONTEXT_INPUT_INVALID");
        wireAttempt = input.wireAttempt??Object.freeze({});
        inputSignal = input.signal; onDelta = input.onDelta; onDiagnostic = input.onDiagnostic;
        if (inputSignal?.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
      } catch (error) { return Promise.reject(error instanceof Error && /^MEMORY_[A-Z0-9_]{1,100}$/.test(error.message) ? error : new Error("MEMORY_CONTEXT_INPUT_INVALID")); }
      const callSignal = AbortSignal.any([signal, ...(inputSignal ? [inputSignal] : [])]);
      const result = tail.then(async () => {
        assertCurrent(); validatePlanSend?.(); if (callSignal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
        admittedLogicalCall=true;
        responsePreparation = undefined; memoryUse = undefined;
        active = { request, signal: callSignal, desktop, artifacts, trustedPromptContext, cache: new Map(), calls: new Map() };
        const meterStarted = meter ? performance.now() : 0;
        let providerFailure: unknown, boundaryFailure: unknown, receivedDelta = false, providerTerminalHttp = false;
        const sendPrepared = (prepared: PreparedModelCall, guardSend?: PreparedModelCallInput["guardSend"]) => {
          const validate = active!.validateCurrent ?? assertCurrent;
          let observer: PreparedModelCallInput["onModelExecution"];
          try { observer = createModelExecutionObserver?.(); } catch { /* Observation cannot alter send authorization. */ }
          const startedAtMs = Date.now();
          const marker=wireAttempt!,priorRequests=wireRequestCount(marker);
          return track(() => dispatchPreparedModelCall({
          prepared, config, timeoutMs, signal: callSignal, wireAttempt,
          onDelta: delta => { receivedDelta ||= delta.type !== "usage" && (!("delta" in delta) || delta.delta.length > 0);
            try { validate(); if (callSignal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED"); }
            catch (error) { boundaryFailure = error; throw error; }
            onDelta?.(delta); },
          onModelExecution: (phase, terminal) => {
            for (const callback of [observer, options.onModelExecution]) {
              try { void Promise.resolve(callback?.(phase, terminal)).catch(() => undefined); } catch { /* Best effort only. */ }
            }
          },
          onDiagnostic,
          guardSend, ...(observationGates.has(prepared)?{beforeActualDelivery:observationGates.get(prepared),allowRetries:false}:{}),
        }).then(result=>{continuity.received(result);recallTaint=mergeInboundTaint(recallTaint,probed.get(prepared));return result;}).catch(error => {
          if (boundaryFailure !== undefined) { providerFailure = boundaryFailure; throw boundaryFailure; }
          // Explicit capability refusal is the only safe retry signal; do not expose provider text.
          if (!callSignal.aborted && !receivedDelta) {
            const refusal = request.stream !== false && explicitStreamRejection(error) ? "MEMORY_CONTEXT_STREAM_UNSUPPORTED"
              : prepared.request.inputTypes.includes("image") && explicitImageRejection(error) ? "MEMORY_CONTEXT_IMAGE_UNSUPPORTED" : null;
            if (refusal) {
              // The caller also sees these codes for local capability checks.
              recordLlmSpan({ providerName: config.provider, model: config.model, startedAtMs,
                durationMs: Math.max(0, Date.now() - startedAtMs), status: "error",
                sessionId: run.identity.sessionId, runId: run.identity.runId });
              providerFailure = new Error(refusal);
              throw providerFailure;
            }
          }
          providerFailure = error;
          const observed=verifiedWireHttpStatus(error);
          providerTerminalHttp = !receivedDelta && !callSignal.aborted && wireRequestCount(marker)>priorRequests
            && observed!==undefined && httpFailure(marker)===`HTTP_${observed}`;
          throw error;
        }).finally(()=>{
          // Count only the actual markSent boundary, after the transport settles,
          // never a preparation, model-start callback or denied release.
          try{collectDelivery(prepared,wireRequestCount(marker)-priorRequests)}catch{/* best effort metadata */}
        })); };
        try {
          if (temporary) {
            let captured: Awaited<ReturnType<MainMemoryTemporaryCapture["captureTemporary"]>>;
            try { captured = await (capture as MainMemoryTemporaryCapture).captureTemporary(request, callSignal,Object.freeze({})); }
            catch (error) { return safeFailure(error, "MEMORY_CONTEXT_CAPTURE_FAILED", callSignal); }
            if (!captured || !Array.isArray(captured.units) || !captured.units.length || typeof captured.assertCurrent !== "function") contextFail("MEMORY_CONTEXT_RECENT_INCOMPLETE");
            const validate = () => { assertCurrent(); validatePlanSend?.(); if (callSignal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED"); captured.assertCurrent(); desktop?.assertCurrent(); };
            validate(); active.validateCurrent = validate;active.searchFrame=captured.searchFrame;
            await readExtra(validate);
            const units = maskContextSecrets(copyResponseJson(captured.units, true));
            const selected = await selectBudget({ counter, budget, units, requiredUnitIds: supplied.policy ? units.map(unit=>unit.id) : protectedToolUnitIds(units), prepare: units => prepare(units, []), prepareS: units => prepare(units, [], true), signal: callSignal });
            const prepared = active.calls.get(selected.requestDigest); if (!prepared || !selected.selectedIds.length) contextFail("MEMORY_CONTEXT_RECENT_INCOMPLETE");
            // Private preparation handle is the one-use permit for an entirely ephemeral run.
            // Return a wrapper so the shared queue does not await the model operation.
            const sent = await options.actorAuthority.coordinate(() => {
              validate(); active!.calls.delete(selected.requestDigest);
              // Actual transport can be later than this ephemeral admission. Keep the same grant and
              // batch fence until the prepared sender reaches its real first byte, without durable state.
              const search=observationGates.has(prepared)?captured.searchFrame:undefined;
              return { result: sendPrepared(prepared,search?async send=>{
                const claimed=await options.actorAuthority.coordinate(()=>search.atFinal(()=>{
                  validate();return {pending:send()};
                }));
                return claimed.pending;
              }:undefined) };
            });
            const response = await sent.result; validate();
            meter?.record(response.usage, performance.now() - meterStarted);
            return response;
          }
          let sources: MainMemoryCapturedContext;
          try { sources = await (capture as MainMemoryCapture).capture(request, callSignal,Object.freeze({})); }
          catch (error) { return safeFailure(error, "MEMORY_CONTEXT_CAPTURE_FAILED", callSignal); }
          assertCurrent(); validatePlanSend?.(); if (callSignal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
          if (!sources || typeof sources.assertCurrent !== "function" || !Array.isArray(sources.sourceRefs) || !sources.transcriptTokens?.length && !sources.sourceRefs.length) contextFail("MEMORY_CONTEXT_RECENT_INCOMPLETE");
          if (sources.contextNotice !== undefined && typeof sources.contextNotice !== "string") contextFail("MEMORY_CONTEXT_INPUT_INVALID");
          active.contextNotice = sources.contextNotice;
          active.transientRetrieval = sources.transientRetrieval;active.searchFrame=sources.searchFrame;
          if (sources.summaryProjection) active.summaryProjection = frozen(copyResponseJson({
            id: sources.summaryProjection.id, messages: sources.summaryProjection.messages,
          }, true));
          const validate = () => { assertCurrent(); validatePlanSend?.(); if (callSignal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED"); sources.assertCurrent(); desktop?.assertCurrent(); };
          validate(); active.validateCurrent = validate;
          await readExtra(validate);
          // History capabilities are genuine Main objects, but their selected sessions still need this run's scope.
          let availableHistoryMatches = 0;
          for (const token of sources.historyTokens ?? []) {
            const dependencies = readHistoryEvidence(options.actorAuthority, run.actorToken, token).dependencies;
            availableHistoryMatches += dependencies.length;
            for (const dependency of dependencies) {
              authorizeRead(dependency); for (const target of dependency.partition.sessions) authorizeRead(target);
            }
          }
          const { assertCurrent: _captureFence, contextNotice: _contextNotice, summaryProjection: _summaryProjection, transientRetrieval:_transientRetrieval, searchFrame:_searchFrame, historyCoverage, ...evidence } = sources;
          const assemble = () => context!.assemble(run.actorToken, { ...evidence,
            ...(sources.summaryProjection ? { summaryProjectionToken: sources.summaryProjection.token } : {}),
            sessionId: run.identity.sessionId, signal: callSignal });
          let snapshot = await assemble();
          if (stableCacheProof && !explicitGoogleCacheAttempted && snapshot.request.transport === "google-genai"
            && !snapshot.request.body.cachedContent && !active.summaryProjection && !active.desktop) {
            const stableSystem = readStableSystemCacheProof(stableCacheProof);
            if (stableSystem) {
              const plan = (() => {
                try {
                  const plan = planManagedGoogleCache(config, snapshot.request.body, stableCacheProof!);
                  assertContextSecretFree(JSON.parse(plan.body));
                  return plan;
                } catch { return undefined; }
              })();
              if (plan) {
                explicitGoogleCacheAttempted = true;
                let issued = false;
                try {
                  // Separate opt-in resource operation. No chat permit, user/history bytes, or
                  // diagnostics are used by cache creation. The normal response still needs its
                  // own measured, exact, validated claim below.
                  await sendManagedGoogleCache(plan, config, async (intent, send) => {
                    const claim = await options.actorAuthority.coordinate(() => {
                      validate();
                      if (issued || intent !== plan || intent.digest !== plan.digest || config.googleContextCaching !== true)
                        contextFail("MEMORY_CONTEXT_CACHE_CREATE_DENIED");
                      issued = true;
                      return { result: send() };
                    });
                    return claim.result;
                  }, callSignal);
                } catch {
                  validate();
                  // Unsupported model or uncertain create response: no automatic repeat. The
                  // original (uncached) prompt still holds every system/tool restriction.
                }
                validate();
                active.cache.clear(); active.calls.clear();
                snapshot = await assemble();
              }
            }
          }
          if (!snapshot.selectedIds.length) contextFail("MEMORY_CONTEXT_RECENT_INCOMPLETE");
          const prepared = active.calls.get(snapshot.requestDigest); if (!prepared) contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
          // Diagnostics are best effort and cannot widen or block the send.
          let described: ReturnType<ReturnType<typeof createMainContext>["describeMemoryUse"]> | undefined;
          if ((run.identity.entry === "desktop" || run.identity.entry === "cli") && run.identity.sessionMode === "persistent") {
            try { described = context!.describeMemoryUse(run.actorToken, snapshot); } catch { /* stale diagnostics are hidden */ }
          }
          const permit = await context!.validateForDispatch(run.actorToken, snapshot, callSignal);
          const sent = await context!.dispatch(run.actorToken, permit, approved => {
            assertCurrent(); validatePlanSend?.(); if (callSignal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
            if (requestDigest(approved) !== snapshot.requestDigest || JSON.stringify(approved.body) !== prepared.serializedBody) contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
            return sendPrepared(prepared, (send, attempt) => context!.invokeClaimedRequest(run.actorToken, snapshot, send, callSignal, validate, attempt > 0,observationGates.has(prepared)?active?.searchFrame?.atFinal:undefined));
          }, callSignal);
          if (sent.status !== "sent") {
            if (isTaskModelBudgetError(providerFailure)) throw providerFailure;
            if (providerFailure instanceof ContextError && isOllamaContextLimitCode(providerFailure.code)) throw providerFailure;
            if (providerFailure instanceof Error && ["MEMORY_CONTEXT_STREAM_UNSUPPORTED", "MEMORY_CONTEXT_IMAGE_UNSUPPORTED", "MEMORY_HISTORY_STALE"].includes(providerFailure.message)) contextFail(providerFailure.message);
            // Timeout identifies why the result is unknown; it never authorizes replay.
            if (providerFailure instanceof AgentRuntimeError && (providerFailure.code === "E_MODEL_REQUEST_TIMEOUT" || providerFailure.code === "E_MODEL_CONNECTION_LOST")) contextFail(providerFailure.code);
            const unknown=new ContextError("MEMORY_CONTEXT_SEND_UNKNOWN");
            // Only the actual provider rejection in this call may explain its
            // unknown send. A refused guard or unconfirmed claim stays unknown.
            if(providerTerminalHttp&&boundaryFailure===undefined&&!callSignal.aborted&&!receivedDelta)
              attachWireFailure(unknown,wireAttempt);
            throw unknown;
          }
          assertCurrent(); validatePlanSend?.(); if (callSignal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
          try { await track(() => Promise.resolve((capture as MainMemoryCapture).onResponse?.({ snapshot, signal: callSignal }))); }
          catch (error) { return safeFailure(error, "MEMORY_CONTEXT_RESPONSE_FAILED", callSignal); }
          assertCurrent(); validatePlanSend?.(); if (callSignal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
          responsePreparation = active;
          if (described) {
            const coverage = described.historyMatches < availableHistoryMatches ? "partial" : historyCoverage;
            if (described.facts || described.historyMatches || coverage === "partial")
              memoryUse = Object.freeze({ ...described, ...(coverage ? { historyCoverage: coverage } : {}) });
          }
          meter?.record(sent.result.usage, performance.now() - meterStarted);
          return sent.result;
        } catch (error) { return safeFailure(error, "MEMORY_CONTEXT_RUN_FAILED", callSignal); }
        finally { active = undefined; }
      });
      tail = result.catch(() => undefined); return track(() => result);
    }
    const lifecycle: MainMemoryRunLifecycle = Object.freeze({ signal, assertCurrent, track });
    const owner = {
      quiesce() { if (stopped) return; stopped = true; controller.abort(); options.runAuthority.revoke(grant); },
      close(): Promise<void> { if (!runClose) { owner.quiesce(); runClose = (async () => { await tail; while (pending.size) await Promise.allSettled([...pending]); try { await capture.close?.(); } catch { contextFail("MEMORY_CONTEXT_CLOSE_FAILED"); } responsePreparation = undefined; runs.delete(owner); })(); } return runClose; },
    };
    runs.add(owner);
    const boundSinks = new WeakMap<TranscriptSink, TranscriptSink>();
    const ownFacades = new WeakSet<TranscriptSink>();
    return Object.freeze({ call, getContextPolicy: () => stopped ? undefined : supplied.policy,
      getAcceptedCompactionGeneration:()=>stopped?undefined:("getAcceptedCompactionGeneration" in capture?capture.getAcceptedCompactionGeneration?.():undefined),
      getCompactionDiagnostics: () => stopped ? undefined : ("getCompactionDiagnostics" in capture ? capture.getCompactionDiagnostics?.() : undefined),
      getTurnMeter: () => stopped ? undefined : meter?.snapshot(),
      getEvidenceTaint:()=>stopped?undefined:recallTaint,
      getMemoryUse: () => stopped ? undefined : memoryUse, getEvidenceUse:()=>{
        if(stopped||signal.aborted||!admittedLogicalCall||run.identity.entry!=="desktop"||run.identity.sessionMode!=="persistent")return undefined;
        // This is a read of the current run grant, not another read of any source.
        try{assertCurrent();return evidenceUse??Object.freeze({wireRequests:0,sources:Object.freeze([])})}
        catch{return undefined}
      }, bindSink(sink: TranscriptSink) {
      assertCurrent();
      if (!sink || typeof sink !== "object") contextFail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
      if (ownFacades.has(sink)) return sink;
      const cached = boundSinks.get(sink); if (cached) return cached;
      if (!capture.bindSink) contextFail("MEMORY_CONTEXT_STREAM_SINK_UNSUPPORTED");
      try {
        const bound = capture.bindSink(sink, lifecycle);
        if (!bound || typeof bound !== "object" || bound === sink) contextFail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
        if (sign && lineage) bindAssistantOrigin(bound, continuity.append);
        boundSinks.set(sink, bound); ownFacades.add(bound); return bound;
      } catch (error) { return safeFailure(error, "MEMORY_CONTEXT_STREAM_SINK_DENIED", signal); }
    }, close: () => owner.close() });
  }
  const runtime: MainMemoryRuntime = {
    openRun,
    quiesce() { if (closing) return; closing = true; for (const run of runs) run.quiesce(); },
    close() { if (!closePromise) { runtime.quiesce(); closePromise = (async () => { const settled = await Promise.allSettled([...runs].map(run => run.close())); try { await options.close?.(); } catch { contextFail("MEMORY_CONTEXT_CLOSE_FAILED"); } if (settled.some(result => result.status === "rejected")) contextFail("MEMORY_CONTEXT_CLOSE_FAILED"); })(); } return closePromise; },
  };
  return Object.freeze(runtime);
}
