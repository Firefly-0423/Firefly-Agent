import type { DatabaseSync } from "node:sqlite";
import { initializeBatchWorkerJournal } from "../core/memory-batch-schema";
import { parseMemoryBatchWorkerCommand, type BatchSimulationResult, type MemoryBatchWorkerCommand, type MemoryBatchWorkerResult } from "../core/memory-batch-worker-contract";
import { MemoryBatchRepository } from "../policy/memory-batch-repository";
import { PolicyRepository } from "../policy/policy-repository";
import { parseBatchExtraction, type BatchExtractionCandidate } from "../policy/memory-batch-extractor";

interface PendingPlan { readonly kind: "pending-f1"; readonly baseline: string }
interface PendingResult extends PendingPlan { readonly candidates: readonly BatchExtractionCandidate[] }
function pendingPlan(value: unknown): PendingPlan {
  const plan=value as Partial<PendingPlan>|null;
  if (plan?.kind!=="pending-f1"||typeof plan.baseline!=="string") throw Error("MEMORY_BATCH_STATE_INVALID");
  return {kind:plan.kind,baseline:plan.baseline};
}

const defaultConsent = () => ({enabled:false,epoch:0});
const tables=["memory_batch_worker_format","memory_batch_consent","memory_batch_cursors","memory_batch_instances","memory_batches",
  "memory_batch_turns"];
const indexes=["memory_batches_queue","memory_batch_pending"];
const unsupported=():never=>{throw Error("MEMORY_BATCH_SCHEMA_UNSUPPORTED");};

/** Owned by the existing dedicated Worker: no alternate database, send path, or renderer handle. */
export class MemoryBatchWorkerJournal {
  private ready: MemoryBatchRepository | undefined;
  constructor(private readonly db: DatabaseSync, private readonly key: Uint8Array, private readonly simulationEnabled: boolean) {}

  private existing(): MemoryBatchRepository | null {
    if(this.ready) return this.ready;
    const rows=this.db.prepare("SELECT name,type FROM sqlite_schema WHERE lower(name) GLOB 'memory_batch*'").all();
    if(!rows.length) return null;
    const objects=new Map(rows.map(r=>[r.name,r.type]));
    if(rows.length!==tables.length+indexes.length || tables.some(t=>objects.get(t)!=="table") || indexes.some(i=>objects.get(i)!=="index")) unsupported();
    try {
      const format=this.db.prepare("SELECT singleton,version FROM memory_batch_worker_format").all();
      if(format.length!==1 || format[0].singleton!==1 || format[0].version!==1) unsupported();
    } catch { unsupported(); }
    return this.ready=new MemoryBatchRepository(this.db,this.key);
  }

  execute(input: unknown): MemoryBatchWorkerResult<MemoryBatchWorkerCommand> {
    const cmd=parseMemoryBatchWorkerCommand(input);
    const simulation = cmd.operation==="claimSend" || cmd.operation==="saveResult" || cmd.operation==="completeSimulation" || cmd.operation==="inspect" || cmd.operation==="claimPending" || cmd.operation==="savePending" || cmd.operation==="applyPending";
    if(simulation && !this.simulationEnabled) throw Error("MEMORY_BATCH_JOURNAL_DISABLED");
    let repo=this.existing();
    if(!repo) {
      if(cmd.operation==="getConsent") return defaultConsent();
      if(cmd.operation==="recoverable") return [];
      if(cmd.operation!=="setConsent") throw Error("MEMORY_BATCH_STALE_CURSOR");
      if(cmd.expectedEpoch!==0) throw Error("MEMORY_BATCH_CONSENT_CONFLICT");
      if(!cmd.enabled) return defaultConsent();
      initializeBatchWorkerJournal(this.db);
      repo=this.ready=new MemoryBatchRepository(this.db,this.key);
    }
    switch(cmd.operation){
      case "getConsent": return repo.getConsent(cmd.owner);
      case "setConsent": return repo.setConsent(cmd.owner,cmd.expectedEpoch,cmd.enabled);
      case "begin": repo.begin(cmd.queue,{epoch:cmd.epoch,incarnation:cmd.incarnation,afterSeq:cmd.afterSeq}); return null;
      case "reconcile": return repo.reconcile(cmd.queue,cmd.epoch,cmd.snapshot);
      case "recoverable": return repo.recoverable(cmd.queue);
      case "inspect": return repo.getBatchStatus(cmd.queue,cmd.id,cmd.epoch);
      case "claimPending": {
        const policy=new PolicyRepository(this.db,this.key);
        return repo.claimSend(cmd.queue,cmd.id,cmd.epoch,cmd.attempt,members=>{
          policy.checkBatchSources(cmd.queue.scopeKey,cmd.queue.sessionId,members,cmd.sources);
          return {kind:"pending-f1",baseline:policy.captureBatchBaseline(cmd.queue)};
        });
      }
      case "savePending": {
        const policy=new PolicyRepository(this.db,this.key);
        return repo.saveResult(cmd.queue,cmd.id,cmd.epoch,cmd.attempt,null,(stored,members)=>{
          const plan=pendingPlan(stored);
          policy.checkBatchSources(cmd.queue.scopeKey,cmd.queue.sessionId,members,cmd.sources);
          if(policy.captureBatchBaseline(cmd.queue)!==plan.baseline)throw Error("MEMORY_BATCH_BASELINE_STALE");
          const candidates=parseBatchExtraction(cmd.raw,cmd.sources.map(({ref,text})=>({userTurnId:ref.binding.messageId,text})));
          return {...plan,candidates};
        });
      }
      case "applyPending": {
        const policy=new PolicyRepository(this.db,this.key);
        return repo.applySaved<PendingResult>(cmd.queue,cmd.id,cmd.epoch,cmd.attempt,(_db,result,members)=>{
          const plan=pendingPlan(result);
          if(!Array.isArray(result.candidates))throw Error("MEMORY_BATCH_STATE_INVALID");
          policy.checkBatchSources(cmd.queue.scopeKey,cmd.queue.sessionId,members,cmd.sources);
          const items=result.candidates.map(candidate=>{
            const source=cmd.sources.find(value=>value.ref.binding.messageId===candidate.userTurnId);
            if(!source)throw Error("MEMORY_BATCH_SOURCE_STALE");
            return {...source,candidate};
          });
          policy.applyBatchPending(cmd.queue,{batchId:cmd.id,epoch:cmd.epoch,sessionId:cmd.queue.sessionId},plan.baseline,items);
        },"apply-pending-f1");
      }
      case "claimSend": return repo.claimSend(cmd.queue,cmd.id,cmd.epoch,cmd.attempt);
      case "saveResult": return repo.saveResult(cmd.queue,cmd.id,cmd.epoch,cmd.attempt,cmd.result);
      case "completeSimulation": return repo.applySaved<BatchSimulationResult>(cmd.queue,cmd.id,cmd.epoch,cmd.attempt,(db,result)=>{
        if (!Number.isSafeInteger(result.candidateCount)) throw Error("MEMORY_BATCH_STATE_INVALID");
        db.exec("CREATE TABLE IF NOT EXISTS batch_simulation_effects (batch_id TEXT PRIMARY KEY, candidate_count INTEGER NOT NULL) STRICT");
        db.prepare("INSERT INTO batch_simulation_effects (batch_id,candidate_count) VALUES (?,?)").run(cmd.id,result.candidateCount);
      });
    }
  }
}
