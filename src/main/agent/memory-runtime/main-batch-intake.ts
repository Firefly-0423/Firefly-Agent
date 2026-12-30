import { projectBatchTurnSnapshot, type ReadOrdinaryBatchRunProof } from "../../conversation/transcript/conversation-transcript-settlement";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type { BatchJournalQueue, BatchJournalReconcileResult, BatchJournalSnapshot } from "../../memory/core/memory-batch-worker-contract";
import type { MemoryClient } from "../../memory/core/worker-client";

interface SettledTurn {
 readonly runId: string;
 readonly userTurnId: string;
 readonly userRevision: number;
}
export type MainBatchLearningRoute =
 | { readonly kind: "single" }
 | { readonly kind: "batch"; settle(turn: SettledTurn): Promise<void> };
export interface MainBatchIntakeOptions {
 readonly store: Pick<ConversationTranscriptStore,"withDurableBatchReadLease">;
 readonly port: Pick<MemoryClient,"memoryBatchCommand">;
 isEligible(sessionId: string): boolean;
 eligibleTurnIds(sessionId: string): ReadonlySet<string>;
 readOrdinary?(sessionId: string): ReadOrdinaryBatchRunProof;
}

/** Main-only C1 intake. This owns neither a provider nor an apply/confirm command. */
export function createMainBatchIntake(options: MainBatchIntakeOptions) {
 const command: MemoryClient["memoryBatchCommand"] = c=>options.port.memoryBatchCommand(c);
 const project=(view: BatchJournalSnapshot, sessionId: string): BatchJournalSnapshot => {
  const eligible=options.eligibleTurnIds(sessionId);
  return {...view,turns:view.turns.filter(t=>eligible.has(t.userTurnId))};
 };
 return {
  /** Revalidate an existing queue without establishing a new consent baseline. */
  async withCurrentQueue<T>(input: BatchJournalQueue, epoch: number, operation: (batches: BatchJournalReconcileResult["batches"]) => Promise<T>): Promise<T | undefined> {
   const queue=Object.freeze({...input}),{sessionId,scopeKey,actorKey}=queue;
   if(queue.projectKey!==null || !options.isEligible(sessionId)) return;
   const owner={scopeKey,actorKey};
   return options.store.withDurableBatchReadLease(sessionId,async(raw,incarnation)=>{
    if(!options.isEligible(sessionId)) return;
    const current=await command({operation:"getConsent",owner});
    if(!current.enabled || current.epoch!==epoch || !options.isEligible(sessionId)) return;
    const view=project(projectBatchTurnSnapshot(raw,incarnation,options.readOrdinary?.(sessionId)),sessionId);
    let result: BatchJournalReconcileResult;
    try { result=await command({operation:"reconcile",queue,epoch,snapshot:view}); }
    catch(error) {
     if(error instanceof Error && error.message==="MEMORY_BATCH_STALE_CURSOR") return;
     throw error;
    }
    if(!options.isEligible(sessionId)) return;
    return operation(result.batches);
   });
  },
  /** Called after a committed canonical rewind, not from a before-mutation observer. */
  async reconcileRewind(input: BatchJournalQueue): Promise<void> {
   const queue=Object.freeze({...input}),{sessionId,scopeKey,actorKey}=queue;
   if(queue.projectKey!==null || !options.isEligible(sessionId)) return;
   const owner={scopeKey,actorKey};
   const {enabled,epoch}=await command({operation:"getConsent",owner});
   if(!enabled) return;
   await options.store.withDurableBatchReadLease(sessionId,async(raw,incarnation)=>{
    if(!options.isEligible(sessionId)) return;
    const view=project(projectBatchTurnSnapshot(raw,incarnation,options.readOrdinary?.(sessionId)),sessionId);
    // A rewind is not an enable event; never create or move the initial baseline.
    await command({operation:"reconcile",queue,epoch,snapshot:view});
   });
  },
  async prepare(input: BatchJournalQueue): Promise<MainBatchLearningRoute> {
   const queue=Object.freeze({...input}), {sessionId,scopeKey,actorKey}=queue;
   if(queue.projectKey!==null || !options.isEligible(sessionId)) return {kind:"single"};
   const owner={scopeKey,actorKey}, consent=await command({operation:"getConsent",owner});
   if(!consent.enabled) return {kind:"single"};
   const {epoch}=consent;
   const trust=await options.store.withDurableBatchReadLease(sessionId,async (raw,incarnation)=>{
    if(!options.isEligible(sessionId)) throw Error("MEMORY_BATCH_SCOPE_DENIED");
    const view=project(projectBatchTurnSnapshot(raw,incarnation,options.readOrdinary?.(sessionId)),sessionId);
    // An existing epoch/instance keeps its real cursor; first activation or a new
    // incarnation starts at the observed tail and never imports pre-consent history.
    await command({operation:"begin",queue,epoch,incarnation,afterSeq:view.throughSeq});
    await command({operation:"reconcile",queue,epoch,snapshot:view});
    return {incarnation,throughSeq:view.throughSeq};
   });
   let consumed=false;
   return Object.freeze({
    kind:"batch",
    async settle(turn: SettledTurn) {
     if(consumed) return;
     consumed=true;
     if(!options.isEligible(sessionId)) return;
     await options.store.withDurableBatchReadLease(sessionId,async (raw,incarnation)=>{
      if(incarnation!==trust.incarnation || !options.isEligible(sessionId)) return;
      const current=await command({operation:"getConsent",owner});
      if(!current.enabled || current.epoch!==epoch) return;
      const view=project(projectBatchTurnSnapshot(raw,incarnation,options.readOrdinary?.(sessionId)),sessionId);
      const proof=view.turns.find(p=>p.userTurnId===turn.userTurnId && p.userRevision===turn.userRevision);
      if(!proof || proof.settlementSeq<=trust.throughSeq
        || !raw.entries.some(e=>e.kind==="assistant"&&e.id===proof.assistantEntryId&&e.runId===turn.runId)) return;
      await command({operation:"reconcile",queue,epoch,snapshot:view});
     });
    },
   });
  },
 };
}
