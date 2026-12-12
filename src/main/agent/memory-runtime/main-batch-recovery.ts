import { prepareBatchExtraction } from "../../memory/policy/memory-batch-extractor";
import type { ExtractionModel } from "../../memory/core/extraction-model-call";
import type { BatchJournalOwner, BatchJournalQueue, BatchJournalReconcileResult, BatchSimulationResult, BatchCandidateSource, BatchJournalTurn } from "../../memory/core/memory-batch-worker-contract";
import type { MemoryClient } from "../../memory/core/worker-client";
import { createBatchConsentGate } from "../../memory/policy/memory-batch-consent-gate";
import { createMemoryBatchRunner } from "../../memory/policy/memory-batch-runner";
import type { createMainBatchIntake } from "./main-batch-intake";

export type BatchSimulationModel = (sessionId: string, batchId: string, signal: AbortSignal) => Promise<BatchSimulationResult>;

interface Options {
  owner: BatchJournalOwner;
  listSessionIds(): readonly string[];
  intake: Pick<ReturnType<typeof createMainBatchIntake>, "withCurrentQueue">;
  port: Pick<MemoryClient, "memoryBatchCommand">;
  startModel?: BatchSimulationModel;
  pending?: {
    sources(queue:BatchJournalQueue,turns:readonly BatchJournalTurn[]):Promise<BatchCandidateSource[]>;
    model(queue:BatchJournalQueue):Promise<ExtractionModel>;
  };
  signal: AbortSignal;
  onError?(): void;
}

/** Main-owned isolation probe. The backend is responsible for enforcing simulation-only commands. */
export function createMainBatchRecovery(options: Options) {
  const command: MemoryClient["memoryBatchCommand"] = input => options.port.memoryBatchCommand(input);
  const preparedClaims = new Map<string,BatchCandidateSource[]>();
  const gate = createBatchConsentGate({
    setConsent: (owner, expectedEpoch, enabled) => command({ operation: "setConsent", owner, expectedEpoch, enabled }),
    claimSend: (queue,id,epoch,attempt) => {
      const sources=preparedClaims.get(attempt);
      if(options.pending && !sources)return false;
      return sources?command({operation:"claimPending",queue,id,epoch,attempt,sources})
        :command({operation:"claimSend",queue,id,epoch,attempt});
    },
  });
  const live = () => !options.signal.aborted;
  let active: Promise<void> | undefined;
  let rescan = false;

  async function resume(queue: BatchJournalQueue, epoch: number, batchId: string) {
    type Proof=BatchJournalReconcileResult["batches"][number];
    const guarded = <T>(id: string, phase: Proof["phase"], action: (batch:Proof) => Promise<T>) =>
      options.intake.withCurrentQueue(queue,epoch,async available=>{
        const current=available.find(batch=>batch.id===id&&batch.phase===phase);
        return live()&&current?action(current):undefined;
      });
    async function stage<T>(id:string,phase:Proof["phase"],
        action:(sources:BatchCandidateSource[], model?:ExtractionModel)=>Promise<T>,prepareModel=false) {
      const pending=options.pending;
      if(!pending)return;
      const turns=await guarded(id,phase,async batch=>batch.turns);
      if(!turns||!live())return;
      // Never take source/provider locks while a transcript lease is held: an edit can
      // acquire them in the opposite order. Compare the full proof again under the lease.
      const sources=await pending.sources(queue,turns);
      const model=prepareModel?await pending.model(queue):undefined;
      const expected=JSON.stringify(turns);
      return guarded(id,phase,async batch=>JSON.stringify(batch.turns)===expected?action(sources,model):undefined);
    }
    type Reply=BatchSimulationResult|string;
    await createMemoryBatchRunner<Reply>({
      get: id => command({ operation: "inspect", queue, epoch, id }),
      async dispatch(id, attempt) {
        const launch=(start:(signal:AbortSignal)=>Promise<Reply>)=>gate.dispatch(queue,id,epoch,attempt,signal=>{
          const lifetime=AbortSignal.any([options.signal,signal]);
          lifetime.throwIfAborted();
          return start(lifetime);
        });
        if(options.pending){
          return await stage(id,"unsent",async(sources,model)=>{
            if(!model)return null;
            const ready=prepareBatchExtraction(sources.map(({ref,text})=>({userTurnId:ref.binding.messageId,text})),model);
            if(!ready)return null;
            preparedClaims.set(attempt,sources);
            try{return await launch(ready.sendRaw)}finally{preparedClaims.delete(attempt)}
          },true)??null;
        }
        const simulation=options.startModel;
        return simulation?await guarded(id,"unsent",()=>launch(signal=>simulation(queue.sessionId,id,signal)))??null:null;
      },
      async saveResult(id,attempt,result) {
        if(options.pending&&typeof result==="string")
          return await stage(id,"result-unknown",sources=>command({operation:"savePending",queue,epoch,id,attempt,sources,raw:result}))??false;
        if(options.pending||typeof result==="string")return false;
        return await guarded(id,"result-unknown",()=>command({operation:"saveResult",queue,epoch,id,attempt,result}))??false;
      },
      async applySaved(id,attempt) {
        if(options.pending)await stage(id,"result-saved",sources=>command({operation:"applyPending",queue,epoch,id,attempt,sources}));
        else await guarded(id,"result-saved",()=>command({operation:"completeSimulation",queue,epoch,id,attempt}));
      },
    }).run(batchId);
  }

  async function recover() {
    if (!live()) return;
    const { enabled, epoch } = await command({ operation: "getConsent", owner: options.owner });
    if (!enabled || !live()) return;
    for (const sessionId of new Set(options.listSessionIds())) {
      if (!live()) return;
      const queue: BatchJournalQueue = { ...options.owner, sessionId, projectKey: null };
      try {
        const ids = await options.intake.withCurrentQueue(queue, epoch, async available =>
          ["result-saved", "unsent"].flatMap(phase => available.filter(batch => batch.phase === phase).map(batch => batch.id)));
        for (const id of ids ?? []) {
          if (!live()) return;
          try { await resume(queue, epoch, id); } catch { options.onError?.(); }
        }
      } catch { options.onError?.(); }
    }
  }

  return {
    setConsent(expectedEpoch:number,enabled:boolean){return gate.setConsent(options.owner,expectedEpoch,enabled);},
    run(): Promise<void> {
      if (active) { rescan = true; return active; }
      active = Promise.resolve().then(async () => {
        do {
          rescan = false;
          await recover();
        } while (rescan && live());
      }).finally(() => { active = undefined; });
      return active;
    },
  };
}
