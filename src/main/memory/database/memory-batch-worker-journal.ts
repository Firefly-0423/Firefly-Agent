import type { DatabaseSync } from "node:sqlite";
import { initializeBatchWorkerJournal } from "../core/memory-batch-schema";
import { parseMemoryBatchWorkerCommand, type MemoryBatchWorkerCommand, type MemoryBatchWorkerResult } from "../core/memory-batch-worker-contract";
import { MemoryBatchRepository } from "../policy/memory-batch-repository";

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
    const simulation = cmd.operation==="claimSend" || cmd.operation==="saveResult" || cmd.operation==="completeSimulation" || cmd.operation==="inspect";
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
      case "claimSend": return repo.claimSend(cmd.queue,cmd.id,cmd.epoch,cmd.attempt);
      case "saveResult": return repo.saveResult(cmd.queue,cmd.id,cmd.epoch,cmd.attempt,cmd.result);
      case "completeSimulation": return repo.applySaved(cmd.queue,cmd.id,cmd.epoch,cmd.attempt,()=>{});
    }
  }
}
