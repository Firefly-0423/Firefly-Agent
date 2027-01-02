import type { ContextPolicy } from "../../../shared/context-policy";
import { emitPreCompact, emitPostCompact, type RunLifecycleHooks } from "../loop/lifecycle-hooks";
import { AutoCompactionFuse } from "../../model/context/working-context";
import type { TranscriptRunReader } from "../loop/conversation-transcript-context";
import type { BoundSourceRef } from "../../../shared/memory-contracts";
import type { RunAdjustmentPermit } from "../runtime/pending-adjustment";
import type { RunAdjustmentMessage } from "../loop/types";
import type { MainActorAuthority } from "../../memory/core/main-actor-authority";
import { canonicalJson } from "../../memory/core/repository-types";
import { readHistoryEvidence } from "../../memory/history/main-history";
import { requireCommittedUserSource, type createMainUserFactCoordinator } from "../../memory/policy/main-user-fact-coordinator";
import type { createMainFactSelector } from "../../memory/recall/main-fact-selector";
import type { createMainSourceRegistry } from "../../memory/sources/source-registry";
import type { ConversationTranscriptStore, TranscriptAppendGuard } from "../../conversation/transcript/conversation-transcript-store";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";
import { canonicalToolResultPayload, requireTranscriptSinkBinding, wrapTranscriptSink, type GuardedTranscriptSinkMethod, type TranscriptSink, type TranscriptSinkGuardInput } from "../loop/transcript-sink";
import { copyResponseJson } from "../../model/providers/response-request-snapshot";
import { contextFail, type FactDependency } from "../../model/context/context-contracts";
import { createConversationTranscriptAdapter } from "./conversation-transcript-adapter";
import type { createMainContext } from "../../memory/context/main-context";
import type { ChatMessage } from "../../model/providers/types";
import { prepareRuntimeSummary, type RuntimeSummaryProjection } from "../../memory/context/runtime-summary";
import type { MainMemoryCapture, MainMemoryRunLifecycle } from "./main-memory-runtime";

/** Optional, Main-owned request-time eligibility; a false gate skips only this projection. */
export type DefaultRunSummaryProjection = RuntimeSummaryProjection & { readonly availableForCall?: () => boolean };

export interface DefaultRunCaptureOptions {
  /** Main-owned live event provenance, retained between runs; never inferred from stored history. */
  observedEventEpochs?: Map<string, number>;
  context: ReturnType<typeof createMainContext>;
  actorAuthority: MainActorAuthority;
  actorToken: object;
  registry: ReturnType<typeof createMainSourceRegistry>;
  store: ConversationTranscriptStore;
  runReader?: TranscriptRunReader;
  conversationId: string;
  runId: string;
  assistantTurnId: string;
  scopedRetrieval?:boolean|"workspace-files";
  /** Main-only authorized attachment projection provider. */
  attachmentProjection?: object;
  /** Share the canonical adapter's observer so native invalidation precedes each write. */
  beforeMutation?: Parameters<typeof createConversationTranscriptAdapter>[0]["beforeMutation"];
  facts?: {
    currentUserSource(binding: { userTurnId: string; userRevision: number }): Promise<BoundSourceRef>;
    /** 省略时进入只读召回模式（CLI 首版 F1-B）：仅做召回与审计，绝不执行 policy.integrate 写入长期记忆。 */
    coordinator?: ReturnType<typeof createMainUserFactCoordinator>;
    /** Main-only status text; does not contain user content or authorize storage. */
    sourceNotice?(ref:BoundSourceRef):string|undefined;
    selector: ReturnType<typeof createMainFactSelector>;
    limits: { maxFacts: number };
  };
  /** Called with the verified current user source of a persistent desktop run; carries no authority. */
  onUserSource?: (input: { sourceRef: BoundSourceRef; userTurnId: string; userRevision: number; userText: string }) => void | Promise<void>;
  /** A derived desktop checkpoint still needs a fresh canonical lease in this run. */
  checkpointProjection?: (proofs: readonly string[], eligiblePrefix: number) => { prefix: number; message: import("../../model/providers/types").ChatMessage } | undefined;
  /** Main injects its bound budget's protected turn count. Threshold/counting stay inside context. */
  summary?: { protectedRecentTurns: number; leaseMs?: number; project?: DefaultRunSummaryProjection; policy?: ContextPolicy; fuse?: AutoCompactionFuse; hooks?: RunLifecycleHooks };
  /** Main-owned query must return genuine evidence whose entire partition excludes this session. */
  history?: { query(capture: { userTurnId: string; userRevision: number; userText: string }, signal?: AbortSignal): Promise<object[] | { tokens: object[]; notice?: string; coverage?: "complete" | "partial" }> };
}

export interface MainDefaultRunCapture extends MainMemoryCapture {
  /** Only the current round after existing direct-user source verification. */
  verifiedCurrentUserText():string|undefined;
  /** Trusted Main poller transaction; same-shaped functions and ordinary appends confer no authority. */
  commitRunAdjustment(permit: RunAdjustmentPermit, commitHistory: () => RunAdjustmentMessage | Promise<RunAdjustmentMessage>): Promise<RunAdjustmentMessage>;
}

type CapturedRun = Awaited<ReturnType<NonNullable<ReturnType<typeof createConversationTranscriptAdapter>>["captureRun"]>>;
interface Round {
  capture: CapturedRun;
  signal: AbortSignal;
  snapshot?: object;
  throughSeq: number;
  mutationRevision: number;
  assistantEntryId?: string;
  pendingTools: Set<string>;
  verifiedUserSource?: BoundSourceRef;
}

/** Main-only bridge from canonical storage to each counted model round and its guarded writes. */
export function createDefaultRunCapture(options: DefaultRunCaptureOptions): MainDefaultRunCapture {
  const { context, actorAuthority, actorToken, store, conversationId, runId, assistantTurnId } = options;
  const actor = actorAuthority.requireActor(actorToken);
  if (actor.sessionMode !== "persistent") contextFail("MEMORY_CONTEXT_TEMPORARY_UNSUPPORTED");
  if (conversationId !== actor.sessionId) contextFail("MEMORY_ACTOR_DENIED");
  if (![conversationId, runId, assistantTurnId].every(value => typeof value === "string" && value.length > 0)) contextFail("MEMORY_CONTEXT_INPUT_INVALID");
  const summary = options.summary ? { protectedRecentTurns: options.summary.protectedRecentTurns, leaseMs: options.summary.leaseMs ?? 60000 } : undefined;
  if (summary && (!Number.isSafeInteger(summary.protectedRecentTurns) || summary.protectedRecentTurns < 1 || summary.protectedRecentTurns > 1000
    || !Number.isSafeInteger(summary.leaseMs) || summary.leaseMs < 1 || summary.leaseMs > 300000)) contextFail("MEMORY_CONTEXT_INPUT_INVALID");
  const transcript = createConversationTranscriptAdapter({ enabled: true, store, context, actorAuthority, actorToken, runReader: options.runReader,
    scopedRetrieval:options.scopedRetrieval, scopedRetrievalRunId:runId, beforeMutation: options.beforeMutation,
    attachmentProjection: options.attachmentProjection, observedEventEpochs: options.observedEventEpochs })!;
  const target = { conversationId, runId, assistantTurnId };
  let captured = false, closed = false, interrupted = false, round: Round | undefined;
  let tail: Promise<void> = Promise.resolve();
  let runLifecycle: MainMemoryRunLifecycle | undefined;
  const summaryFuse = options.summary?.fuse ?? new AutoCompactionFuse();
  let acceptedCompactionGeneration=0;
  let summaryIds: string[] = [], summaryTurn: string | undefined;
  let summaryProjection: { id: string; token: object; messages: ChatMessage[] } | undefined;
  const facades = new WeakMap<TranscriptSink, { lifecycle: MainMemoryRunLifecycle; sink: TranscriptSink }>();
  const check = (signal?: AbortSignal) => {
    if (signal?.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
    if (closed) contextFail("MEMORY_CONTEXT_TRANSCRIPT_ADAPTER_CLOSED");
    if (interrupted) contextFail("MEMORY_CONTEXT_CANCELLED");
    actorAuthority.requireActor(actorToken);
  };

  function guard(method: GuardedTranscriptSinkMethod, input: TranscriptSinkGuardInput, lifecycle: MainMemoryRunLifecycle): TranscriptAppendGuard {
    lifecycle.assertCurrent(); check(lifecycle.signal);
    if (method !== "appendAssistant" && method !== "appendToolResult") contextFail("MEMORY_CONTEXT_RESPONSE_METHOD_DENIED");
    const current = round;
    if (!current?.snapshot) contextFail("MEMORY_CONTEXT_RESPONSE_UNSENT");
    check(current.signal);
    const snapshot = current.snapshot, throughSeq = current.throughSeq, revision = current.mutationRevision + 1;
    const { guard: _callerGuard, ...payload } = input;
    const data = copyResponseJson(payload, true) as unknown as Parameters<TranscriptSink["appendAssistant"]>[0] & Partial<Parameters<TranscriptSink["appendToolResult"]>[0]>;
    // The actual sink owns IDs and envelopes. This copy proves all semantic payload fields.
    let expected: unknown;
    if (method === "appendAssistant") {
      if (current.assistantEntryId) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_DENIED");
      if (data.message.role !== "assistant") contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_DENIED");
      const ids = data.message.toolCalls?.map(call => call.id) ?? [];
      if (new Set(ids).size !== ids.length) contextFail("MEMORY_CONTEXT_TOOL_PAIR_INVALID");
      expected = data.message;
    } else {
      if (!current.assistantEntryId || data.assistantEntryId !== current.assistantEntryId || data.message.role !== "tool"
        || !data.message.toolCallId || !current.pendingTools.has(data.message.toolCallId)) contextFail("MEMORY_CONTEXT_TOOL_PAIR_INVALID");
      // The real sink already removed unsealed data before copying; preserve the private frozen value in the original equality check.
      const sealed=(input as Parameters<TranscriptSink["appendToolResult"]>[0]).codeCommand;
      expected = canonicalToolResultPayload(data,data.message.toolCallId,sealed);
    }
    const expectedPayload = canonicalJson(expected);
    const prove = () => {
      lifecycle.assertCurrent(); check(current.signal);
      if (round !== current) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_STALE");
      const mutation = transcript.mutationState(), entry = mutation.entry;
      if (mutation.kind !== "append" || mutation.revision !== revision || !entry || entry.seq !== throughSeq + 1
        || entry.kind !== (method === "appendAssistant" ? "assistant" : "tool_result") || entry.runId !== runId
        || entry.roundId !== (data.roundId || undefined) || canonicalJson(entry.payload) !== expectedPayload) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_STALE");
      if (method === "appendAssistant" && (entry.turnId !== assistantTurnId || entry.kind !== "assistant" || entry.sSettlement !== undefined
        || (data.roundId ? entry.id !== `${runId}:assistant:${data.roundId}` : !entry.id.startsWith(`${runId}:assistant:n`)))) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_STALE");
      if (method === "appendToolResult" && entry.id !== `${runId}:tool:${data.message.toolCallId}`) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_STALE");
      return mutation;
    };
    return {
      throughSeq,
      checkCurrent: () => { prove(); },
      validate: async () => {
        lifecycle.assertCurrent(); check(current.signal);
        if (round !== current) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_STALE");
        // This executes under the store's guard before mutation observers invalidate S.
        await context.validateResponse(actorToken, snapshot, current.signal);
        lifecycle.assertCurrent(); check(current.signal);
      },
      commit: async write => {
        const mutation = prove();
        if (!mutation.receipt) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_DENIED");
        context.bindResponseProgress(actorToken, snapshot, mutation.receipt, prove);
        const entry: TranscriptEntry = await context.commitResponse(actorToken, snapshot, write, current.signal, prove, mutation.entry);
        current.throughSeq = entry.seq; current.mutationRevision = revision;
        if (method === "appendAssistant") {
          current.assistantEntryId = entry.id;
          for (const call of data.message.toolCalls ?? []) current.pendingTools.add(call.id);
        } else current.pendingTools.delete(data.message.toolCallId!);
        return entry;
      },
    };
  }

  return Object.freeze({
    commitRunAdjustment(permit, commitHistory) {
      const lifecycle = runLifecycle;
      if (!lifecycle) return Promise.reject(Error("MEMORY_CONTEXT_ADJUSTMENT_DENIED"));
      const result = tail.then(async () => {
        lifecycle.assertCurrent(); check(lifecycle.signal);
        if (!round) {
          const current = captured ? await transcript.captureRunRound(runId) : await transcript.captureRun(runId);
          captured = true; lifecycle.assertCurrent(); check(lifecycle.signal);
          round = { capture: current, signal: lifecycle.signal, throughSeq: current.throughSeq, mutationRevision: current.mutationRevision, pendingTools: new Set() };
        }
        const current = round; check(current.signal);
        if (current.pendingTools.size) contextFail("MEMORY_CONTEXT_TOOL_PAIR_INVALID");
        // The adapter owns canonical proof and partial-write retry state. Keeping
        // this exact boundary on failure allows only that genuine permit to retry.
        const message = await transcript.commitRunAdjustment(runId, permit,
          { throughSeq: current.throughSeq, mutationRevision: current.mutationRevision, assertCurrent: () => { lifecycle.assertCurrent(); check(current.signal); } }, commitHistory);
        round = undefined;
        return message;
      });
      tail = result.then(() => undefined, () => undefined);
      return lifecycle.track(() => result);
    },
    async capture(_request, signal, logical) {
      await tail; check(signal);
      if (round?.pendingTools.size) contextFail("MEMORY_CONTEXT_TOOL_PAIR_INVALID");
      round = undefined;
      const current = captured ? await transcript.captureRunRound(runId,logical) : await transcript.captureRun(runId,logical);
      captured = true; check(signal);
      if (current.store !== store || !current.transcriptTokens.length || current.userTurnId === assistantTurnId) contextFail("MEMORY_CONTEXT_RECENT_INCOMPLETE");
      let currentUserSourceRef: BoundSourceRef | undefined, factRefs: FactDependency[] | undefined;
      if (options.facts) {
        const candidate = await options.facts.currentUserSource({ userTurnId: current.userTurnId, userRevision: current.userRevision });
        check(signal);
        const verified = requireCommittedUserSource(actorAuthority, actorToken, candidate, "MEMORY_CONTEXT_TEMPORARY_UNSUPPORTED");
        if (verified.sourceRef.binding.messageId !== current.userTurnId || verified.sourceRef.binding.contentRevision !== current.userRevision
          || await options.registry.readEvidence(actor.access, actor.adapter, verified.sourceRef) !== current.userText) contextFail("MEMORY_CONTEXT_STREAM_TURN_STALE");
        check(signal); currentUserSourceRef = verified.sourceRef;
        await store.withReadLease(conversationId,async read=>{
          current.assertCurrent();const snapshot=await read(),entry=snapshot.entries.find(e=>(e.kind==='user'||e.kind==='turn_rewind')&&e.turnId===current.userTurnId&&e.revision===current.userRevision);
          if(!entry)contextFail('MEMORY_CONTEXT_STREAM_TURN_STALE');
          const payload=entry.kind==='user'?entry.payload:entry.kind==='turn_rewind'?entry.payload.replacementUser:undefined;
          if(payload&&!payload.attachments?.length)await context.recordHistoryUser(actorToken,verified.sourceRef,entry);
          current.assertCurrent();check(signal);
        });
        if (options.facts.coordinator) {
          await options.facts.coordinator.onCommittedUserSource(actorToken, currentUserSourceRef, signal);
          check(signal);
        }
        // The synchronous fact path owns the predecessor; intake must observe its committed result.
        try { await options.onUserSource?.({ sourceRef: verified.sourceRef, userTurnId: current.userTurnId, userRevision: current.userRevision, userText: current.userText }); } catch { /* Observers cannot alter the run. */ }
        check(signal);
        factRefs = (await options.facts.selector.selectFactRefs(actorToken, currentUserSourceRef, options.facts.limits, signal)).map(({ factId, revision }) => ({ factId, revision }));
      }
      const historyResult = options.history ? await options.history.query({ userTurnId: current.userTurnId, userRevision: current.userRevision, userText: current.userText }, signal) : undefined;
      const tokens = Array.isArray(historyResult) ? historyResult : historyResult?.tokens;
      const historyNotice = Array.isArray(historyResult) ? undefined : historyResult?.notice;
      if(historyNotice!==undefined&&typeof historyNotice!=="string")contextFail("MEMORY_CONTEXT_INPUT_INVALID");
      const sourceNotice=currentUserSourceRef&&options.facts?.sourceNotice?.(currentUserSourceRef);
      const contextNotice=[sourceNotice,historyNotice].filter(Boolean).join("\n")||undefined;
      if (historyResult !== undefined && (!Array.isArray(tokens) || contextNotice !== undefined && typeof contextNotice !== "string")) contextFail("MEMORY_CONTEXT_INPUT_INVALID");
      const historyCoverage = Array.isArray(historyResult) ? undefined : historyResult?.coverage;
      const historyTokens = tokens?.slice();
      check(signal);
      for (const token of historyTokens ?? []) {
        for (const dependency of readHistoryEvidence(actorAuthority, actorToken, token).dependencies) {
          if ([dependency, ...dependency.partition.sessions].some(session => session.providerId === actor.providerId && session.sessionId === actor.sessionId)) contextFail("MEMORY_CONTEXT_HISTORY_CURRENT_SESSION_DENIED");
        }
      }
      const checkpoint = summary && options.checkpointProjection?.(current.checkpointProofs, current.summaryTurnCount(summary.protectedRecentTurns));
      let acceptedNewSummary=false;
      let checkpointDemand: number | undefined;
      let liveCheckpoint: typeof summaryProjection;
      if (checkpoint) {
        try {
          const lease = await context.prepareSummary(actorToken, {
            sessionId: conversationId, transcriptTokens: current.transcriptTokens.slice(0, checkpoint.prefix), leaseMs: 60_000,
          }, signal);
          if (options.summary?.policy && options.summary.project) {
            checkpointDemand = await context.measureSummaryProjection(actorToken, lease, current.transcriptTokens, [checkpoint.message], signal);
          }
          const projection = await context.finishSummaryProjection(actorToken, lease, signal);
          check(signal); current.assertCurrent();
          liveCheckpoint = { ...projection, messages: [checkpoint.message] };
        } catch {
          check(signal); current.assertCurrent();
          // If the optional projection fails authorization, keep canonical history.
        }
      }
      if (summary && (!liveCheckpoint || checkpointDemand !== undefined)) {
        // captureRun has just rematerialized every canonical turn. A summary depends on
        // its historical turns, while the changing conversation-view guard protects this
        // request. Ordinary tool appends must not retire unchanged historical summaries.
        if (summaryIds.length) {
          const valid = await context.validateSummaryIds(actorToken, summaryIds, signal);
          check(signal); current.assertCurrent(); summaryIds = valid.availableIds;
        }
        const turn = canonicalJson([current.userTurnId, current.userRevision]);
        if (summaryTurn !== turn) {
          summaryProjection = undefined;
          const historical = current.transcriptTokens.slice(0, current.summaryTurnCount(summary.protectedRecentTurns));
          const policy=options.summary?.policy,project=options.summary?.project;
          // A native-only sidecar may be unavailable for a governed run. Keep the
          // canonical source candidates and let the existing selector enforce its limits.
          const projectAvailable = project?.availableForCall?.() !== false;
          if(policy&&project&&projectAvailable){
            const activeCheckpoint = liveCheckpoint ? checkpoint : undefined;
            const before=activeCheckpoint ? checkpointDemand! : await context.measureCompactionDemand(actorToken,current.transcriptTokens,signal);
            check(signal);current.assertCurrent();
            if(summaryFuse.shouldTry(before>=policy.softCompactTriggerTokens)&&historical.length > (activeCheckpoint?.prefix ?? 0)){
              const event={runId,reason:"auto" as const,beforeTokens:before,
                softCompactTriggerTokens:policy.softCompactTriggerTokens,hardUsableInputTokens:policy.hardUsableInputTokens};
              const hooks=options.summary?.hooks;
              let started=false;
              const finish=(outcome:"success"|"no-benefit"|"failed"|"cancelled",afterTokens:number)=>{
                if(!started)return;
                const {misses,tripped}=summaryFuse.diagnostics();
                emitPostCompact(hooks,{...event,outcome,afterTokens,misses,tripped});
                started=false;
              };
              try {
                const receipt=await prepareRuntimeSummary(context,actorToken,
                  {sessionId:conversationId,transcriptTokens:historical,summaryIds,leaseMs:summary.leaseMs},signal,{
                    ...project,authorize:actorAuthority.coordinate,assertCurrent:()=>{check(signal);current.assertCurrent();runLifecycle?.assertCurrent();},
                    automatic:{checkpoint:activeCheckpoint,allTurns:current.transcriptTokens,beforeTokens:before,softTrigger:policy.softCompactTriggerTokens,
                      onAttempt:()=>{started=true;emitPreCompact(hooks,event);}},
                  });
                check(signal);current.assertCurrent();
                const after=("afterTokens" in receipt?receipt.afterTokens:undefined)??before;
                if(receipt.status==="projected"){ acceptedNewSummary=true; summaryProjection=receipt.modelProjection;summaryIds=[]; }
                if(started){
                  summaryFuse.record(before,after,after>=policy.softCompactTriggerTokens,receipt.status==="failed"?"failed":"no-benefit");
                  finish(receipt.status==="projected"?"success":receipt.status==="failed"?"failed":"no-benefit",after);
                }
                if(before>policy.hardUsableInputTokens&&(receipt.status==="failed"||receipt.status==="not-attempted"))
                  contextFail("MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE");
              } catch(error) {
                finish(signal.aborted?"cancelled":"failed",before);
                if(!(error instanceof Error)||error.message!=="MEMORY_CONTEXT_SOURCE_UNAVAILABLE")throw error;
                check(signal);current.assertCurrent();
              }
              summaryTurn=turn;
            }
          }else if(!policy&&projectAvailable&&summaryFuse.shouldTry(historical.length>0)){
            try {
              const receipt = await prepareRuntimeSummary(context, actorToken,
                { sessionId: conversationId, transcriptTokens: historical, summaryIds, leaseMs: summary.leaseMs }, signal,
                project && { ...project, authorize: actorAuthority.coordinate, assertCurrent: () => {
                  check(signal); current.assertCurrent(); runLifecycle?.assertCurrent();
                } });
              check(signal); current.assertCurrent();
              const counting = "counting" in receipt ? receipt.counting : undefined;
              const beforeTokens = !counting ? 1 : counting.mode === "exact" ? counting.beforeTokens : counting.estimatedBeforeTokens;
              const afterTokens = !counting ? 1 : counting.mode === "exact" ? counting.afterTokens : counting.estimatedAfterTokens;
              if(receipt.status==="not-needed")summaryFuse.shouldTry(false);
              else if(receipt.status!=="not-attempted")summaryFuse.record(beforeTokens,afterTokens,receipt.status==="no-benefit");
              if (project) {
                summaryProjection = receipt.status === "projected" ? receipt.modelProjection : undefined;
                acceptedNewSummary=receipt.status==="projected";
                summaryIds = [];
              } else if (receipt.status === "committed" && receipt.summaryId) {
                summaryIds = [receipt.summaryId];acceptedNewSummary=true;
              }
            } catch (error) {
              // Existing policy may suppress an older summary input while canonical
              // assembly can still safely filter it. Only that stable availability code
              // makes this optional optimization skippable; all other failures propagate.
              if (!(error instanceof Error) || error.message !== "MEMORY_CONTEXT_SOURCE_UNAVAILABLE") throw error;
              check(signal); current.assertCurrent(); summaryIds = []; summaryProjection = undefined;
            }
          }
          // A below-line request does not spend an attempt. If a later tool round grows
          // this same user turn above the soft line, it can still trigger once.
          if(!policy||!project||summaryFuse.diagnostics().tripped)summaryTurn=turn;
        }
      }
      const projection = summaryProjection ?? liveCheckpoint;
      if(acceptedNewSummary && (projection || summaryIds.length))acceptedCompactionGeneration++;
      round = { capture: current, signal, throughSeq: current.throughSeq, mutationRevision: current.mutationRevision, pendingTools: new Set(), verifiedUserSource:currentUserSourceRef };
      return { sourceRefs: [], transcriptTokens: current.transcriptTokens, assertCurrent: () => { check(signal); current.assertCurrent(); },
        ...(current.transientRetrieval ? {transientRetrieval:true,searchFrame:current.searchFrame} : {}),
        ...(summary ? { summaryIds: liveCheckpoint ? [] : summaryIds.slice() } : {}),
        ...(projection ? { summaryProjection: projection } : {}),
        currentTranscript: { token: current.transcriptTokens.at(-1)!, user: { turnId: current.userTurnId, revision: current.userRevision } },
        ...(currentUserSourceRef ? { currentUserSourceRef } : {}), ...(factRefs ? { factRefs } : {}), ...(historyTokens ? { historyTokens } : {}), ...(contextNotice !== undefined ? { contextNotice } : {}),
        ...(historyCoverage ? { historyCoverage } : {}) };
    },
    verifiedCurrentUserText:()=>!closed&&round?.verifiedUserSource&&!round.signal.aborted?round.capture.userText:undefined,
    getAcceptedCompactionGeneration:()=>acceptedCompactionGeneration,
    getCompactionDiagnostics:()=>summaryFuse.diagnostics(),
    async onResponse({ snapshot, signal }) {
      check(signal);
      const current = round;
      if (!current || current.signal !== signal || current.snapshot) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_DENIED");
      await context.validateResponse(actorToken, snapshot, signal); check(signal);
      if (round !== current) contextFail("MEMORY_CONTEXT_RESPONSE_PROGRESS_STALE");
      current.snapshot = snapshot;
    },
    bindSink(sink, lifecycle) {
      check(lifecycle.signal); lifecycle.assertCurrent(); requireTranscriptSinkBinding(sink, target, store);
      if (runLifecycle && runLifecycle !== lifecycle) contextFail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
      runLifecycle = lifecycle;
      const previous = facades.get(sink);
      if (previous) { if (previous.lifecycle !== lifecycle) contextFail("MEMORY_CONTEXT_STREAM_SINK_DENIED"); return previous.sink; }
      const bound = wrapTranscriptSink(sink, {
        guard: (method, input) => guard(method, input, lifecycle),
        run: (method, operation) => {
          const result = tail.then(async () => {
            if (closed) contextFail("MEMORY_CONTEXT_TRANSCRIPT_ADAPTER_CLOSED");
            if (method === "closeInterruption") {
              if (!lifecycle.signal.aborted && !round?.signal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
              interrupted = true;
            } else if (method !== "checkpoint") { lifecycle.assertCurrent(); check(round?.signal ?? lifecycle.signal); }
            return operation();
          });
          tail = result.then(() => undefined, () => undefined);
          return lifecycle.track(() => result);
        },
      });
      facades.set(sink, { lifecycle, sink: bound }); facades.set(bound, { lifecycle, sink: bound });
      return bound;
    },
    async close() {
      if (closed) return;
      closed = true; await tail; await transcript.close(); round = undefined;
    },
  } satisfies MainDefaultRunCapture);
}
