import { createSearchSendFrame } from "../loop/search-observation";
import { currentStoredRetrievalMessage, currentStoredRetrievalDenial } from "../loop/scoped-retrieval-evidence";
import type { TranscriptRunReader } from "../loop/conversation-transcript-context";
import type { TranscriptEntry, TranscriptSnapshot } from "../../conversation/transcript/conversation-transcript-types";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { requireTranscriptSinkBinding, wrapTranscriptSink, type TranscriptSink } from "../loop/transcript-sink";
import { contextFail } from "../../model/context/context-contracts";
import { canonicalTurnUnits } from "./conversation-transcript-adapter";
import type { MainMemoryRunLifecycle, MainMemoryTemporaryCapture } from "./main-memory-runtime";

export interface TemporaryRunCaptureOptions {
  store: ConversationTranscriptStore;
  scopedRetrieval?:boolean;
  /** Main-owned cutoff captured on explicit side-model changes. Never renderer-supplied. */
  priorProviderThroughSeq?:number;
  runReader?: TranscriptRunReader;
  conversationId: string;
  runId: string;
  assistantTurnId: string;
  /** Called once when the run's capture closes. */
  onClose?: () => void;
}

/** Project, never rewrite, old provider history. Preserve direct user text and completed
 * plain text Chat replies; a tool-bearing run may contain private contents even in its
 * public assistant answer, so none of its model text/results crosses to the new model. */
export function projectTemporaryProviderContext(snapshot:TranscriptSnapshot,cutoff:number):TranscriptSnapshot {
  const toolRuns=new Set(snapshot.entries.filter(row=>row.seq<=cutoff&&
    (row.kind==="tool_result"||row.kind==="assistant"&&!!row.payload.toolCalls?.length)).map(row=>row.runId));
  const entries:TranscriptEntry[]=[];
  for(const row of snapshot.entries){
    if(row.seq>cutoff){entries.push(row);continue;}
    if(row.kind==="user"){
      const {text}=row.payload;entries.push({...row,payload:{text}});continue;
    }
    if(row.kind==="assistant"&&!toolRuns.has(row.runId)&&!row.payload.internal&&row.payload.visibility!=="internal"
        &&typeof row.payload.content==="string"&&row.payload.content.trim()){
      // Discard every old transport-specific field, including reasoning and citations.
      const {sSettlement:_oldSettlement,...visible}=row;
      entries.push({...visible,payload:{role:"assistant",content:row.payload.content}});
    }
  }
  return {...snapshot,entries};
}

/**
 * Context for a temporary (zero-persistence) chat run. The conversation is read back from the
 * in-memory transcript of that conversation only; it has no summaries, facts, history or ledger,
 * so nothing here touches long-term memory. Writes still go through the genuine run sink.
 */
export function createTemporaryRunCapture(options: TemporaryRunCaptureOptions): MainMemoryTemporaryCapture {
  const { store, conversationId, runId, assistantTurnId } = options;
  if (![conversationId, runId, assistantTurnId].every(value => typeof value === "string" && value.length > 0)) contextFail("MEMORY_CONTEXT_INPUT_INVALID");
  const target = { conversationId, runId, assistantTurnId };
  let epoch = 0, closed = false, tail: Promise<void> = Promise.resolve();
  let runLifecycle: MainMemoryRunLifecycle | undefined;
  const facades = new WeakMap<TranscriptSink, TranscriptSink>();
  // Any canonical write to this conversation, including this run's own, retires an earlier capture.
  // Registered on first use, so a run that fails to open never leaves the single observer slot taken.
  let releaseObserver: (() => void) | undefined;
  const observe = () => { releaseObserver ??= store.observeMutations(conversationId, async () => { epoch++; }); };
  const check = (signal?: AbortSignal) => {
    if (signal?.aborted) contextFail("MEMORY_CONTEXT_CANCELLED");
    if (closed) contextFail("MEMORY_CONTEXT_TRANSCRIPT_ADAPTER_CLOSED");
  };
  return {
    async captureTemporary(_request, signal, logical) {
      check(signal); observe();
      const seen = epoch;
      const snapshot = await store.withReadLease(conversationId, read => read());
      check(signal);
      const checks=new Set<()=>void>();
      const searchFrame=options.scopedRetrieval?createSearchSendFrame(logical):undefined;
      const projected = options.priorProviderThroughSeq===undefined?snapshot:projectTemporaryProviderContext(snapshot,options.priorProviderThroughSeq);
      const units = canonicalTurnUnits(projected, conversationId, options.runReader, options.scopedRetrieval?{
        scopedRetrieval:true,checks,frame:searchFrame,denial:(entry,parent)=>currentStoredRetrievalDenial(store,conversationId,runId,entry,parent),proof:(entry,projection)=>currentStoredRetrievalMessage(store,conversationId,runId,entry,projection)
      }:undefined);
      if (!units.length) contextFail("MEMORY_CONTEXT_RECENT_INCOMPLETE");
      return { units, searchFrame, assertCurrent: () => { check(signal); if (epoch !== seen) contextFail("MEMORY_CONTEXT_TRANSCRIPT_STALE"); for(const proof of checks)proof(); } };
    },
    bindSink(sink, lifecycle) {
      check(lifecycle.signal); lifecycle.assertCurrent(); requireTranscriptSinkBinding(sink, target, store);
      if (runLifecycle && runLifecycle !== lifecycle) contextFail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
      runLifecycle = lifecycle;
      const previous = facades.get(sink);
      if (previous) return previous;
      const bound = wrapTranscriptSink(sink, {
        run: (method, operation) => {
          const result = tail.then(async () => {
            check();
            if (method === "closeInterruption") { if (!lifecycle.signal.aborted) contextFail("MEMORY_CONTEXT_CANCELLED"); }
            else if (method !== "checkpoint") lifecycle.assertCurrent();
            return operation();
          });
          tail = result.then(() => undefined, () => undefined);
          return lifecycle.track(() => result);
        },
      });
      facades.set(sink, bound); facades.set(bound, bound);
      return bound;
    },
    async close() {
      if (closed) return;
      closed = true; await tail; releaseObserver?.(); releaseObserver = undefined;
      try { options.onClose?.(); } catch { /* Cleanup callbacks cannot fail the run's close. */ }
    },
  };
}
