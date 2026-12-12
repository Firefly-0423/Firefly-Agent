import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { execFileSync } from "node:child_process";
import { createMemoryBatchCoordinator } from "../policy/memory-batch-coordinator";
import { build } from "esbuild";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

let bundle: string, previousBundle: string;
const roots: string[] = [], workers = new Set<Worker>();
beforeAll(async () => {
  const built = await build({entryPoints:["src/main/memory/database/worker.ts"], bundle:true, write:false, platform:"node", target:"node24", format:"cjs"});
  bundle = built.outputFiles[0].text;
  if (process.env.FIREFLY_VERIFY_C1_ROLLBACK !== "1") return;
  // Bundle the complete historical source graph instead of mixing old entry files
  // with current dependencies (the current tree has retired the shadow repository).
  const previousRevision = "5560e709";
  const historical = new Set(execFileSync("git", ["ls-tree", "-r", "--name-only", previousRevision], {encoding:"utf8"}).split(/\r?\n/));
  const entry = "src/main/memory/database/worker.ts";
  const previous = await build({entryPoints:[entry],bundle:true,write:false,platform:"node",target:"node24",format:"cjs",
    plugins:[{name:"previous-dev-worker",setup(builder){
      builder.onResolve({filter:/.*/},args=>
        args.kind==="entry-point" ? {path:entry,namespace:"historical-worker"} : undefined);
      builder.onResolve({filter:/^\.{1,2}\//,namespace:"historical-worker"},args=>{
        const stem=path.posix.join(path.posix.dirname(args.importer),args.path);
        const name=[stem,stem+".ts",stem+".json",path.posix.join(stem,"index.ts")].find(candidate=>historical.has(candidate));
        if(!name) return {errors:[{text:"Missing historical Worker import: "+stem}]};
        return {path:name,namespace:"historical-worker"};
      });
      builder.onLoad({filter:/.*/,namespace:"historical-worker"},args=>({
        contents:execFileSync("git",["show",previousRevision+":"+args.path],{encoding:"utf8"}),
        loader:args.path.endsWith(".json")?"json":"ts",resolveDir:process.cwd(),
      }));
    }}]});
  previousBundle=previous.outputFiles[0].text;
});
afterEach(async () => {
  await Promise.all([...workers].map(worker => worker.terminate())); workers.clear();
  for (const root of roots.splice(0)) fs.rmSync(root, {recursive:true, force:true});
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-f1-worker-")); roots.push(root);
  const databasePath = path.join(root, "memory.sqlite"), key = randomBytes(32);
  return {
    async open(enabled = false, workerBundle = bundle) {
      const worker = new Worker(workerBundle, {eval:true, workerData:{databasePath,key,...(enabled ? {enableBatchJournal:true} : {})}});
      workers.add(worker);
      expect((await once(worker,"message"))[0]).toEqual({type:"ready"});
      let seq = 0;
      async function send(type: string, body: unknown) {
        const id = ++seq, reply = once(worker,"message"); worker.postMessage({id,type,body});
        const [message] = await reply; expect(message.id).toBe(id);
        if (!message.ok) throw Error(message.error);
        return message.result;
      }
      return {send,cmd:(body: unknown) => send("memory-batch-journal",body), async close(){
        const done = once(worker,"exit"); await send("close",null); expect(await done).toEqual([0]); workers.delete(worker);
      }};
    },
    inspect() {
      const db = new DatabaseSync(databasePath,{readOnly:true});
      try { return {version:db.prepare("PRAGMA user_version").get()!.user_version,
        objects:db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'memory_batch*' ORDER BY name").all().map(row=>row.name)}; }
      finally { db.close(); }
    },
    databasePath,
  };
}
const owner={scopeKey:"personal",actorKey:"jay"};
const queue={...owner,sessionId:"native:session",projectKey:null};
const snapshot={incarnation:"instance-a",throughSeq:12,turns:[0,1,2,3].map(i=>({
  userTurnId:"turn-"+i,userRevision:1,assistantEntryId:"run-"+i+":assistant:s-response",settlementSeq:i*3+3,
}))};
const set=(enabled:boolean,expectedEpoch:number)=>({operation:"setConsent",owner,enabled,expectedEpoch});
it("ordinary open, read and opt-in preflight leave the existing database untouched; a DTO cannot activate the feature",async()=>{
  const f=fixture(), off=await f.open();
  expect(await off.cmd({operation:"getConsent",owner})).toEqual({enabled:false,epoch:0});
  await expect(off.cmd({operation:"claimSend",queue,id:"synthetic",epoch:1,attempt:"fake"})).rejects.toThrow(/^MEMORY_BATCH_JOURNAL_DISABLED$/);
  await expect(off.cmd({...set(true,0),enableBatchJournal:true})).rejects.toThrow();
  await off.close(); const initial=f.inspect(); expect(initial.objects).toEqual([]);
  const on=await f.open(true);
  expect(await on.cmd({operation:"recoverable",queue})).toEqual([]);
  expect(await on.cmd(set(false,0))).toEqual({enabled:false,epoch:0});
  await expect(on.cmd(set(true,7))).rejects.toThrow(/^MEMORY_BATCH_CONSENT_CONFLICT$/);
  await on.close(); expect(f.inspect()).toEqual(initial);
});
it("commits four proofs once in the real worker, reopens for recovery and rejects stale or revoked work",async()=>{
  const f=fixture(), old=await f.open();
  const existing={table:"sources",id:"existing-row",revision:1,payload:{label:"existing private data"}};
  await old.send("batch",{commandId:"existing-record",scopeKey:owner.scopeKey,records:[existing]});
  await old.close(); const before=f.inspect();
  const a=await f.open(true);
  expect(await a.cmd(set(true,0))).toEqual({enabled:true,epoch:1});
  expect(await a.cmd({operation:"begin",queue,epoch:1,incarnation:snapshot.incarnation,afterSeq:0})).toBeNull();
  const cmd={operation:"reconcile",queue,epoch:1,snapshot}, original=await a.cmd(cmd), id=original.batches[0].id;
  expect(original).toEqual({throughSeq:12,pending:0,batches:[{id,phase:"unsent",turns:snapshot.turns}]});
  expect(await a.cmd(cmd)).toEqual(original);
  await a.close(); const installed=f.inspect();
  expect(installed.version).toBe(before.version); expect(installed.objects).toContain("memory_batches");
  expect(installed.objects).not.toContain("memory_batch_fact_insert");
  const b=await f.open(true); expect(await b.cmd({operation:"recoverable",queue})).toEqual([id]);
  expect(await b.cmd(set(false,1))).toEqual({enabled:false,epoch:2});
  expect(await b.cmd(set(true,2))).toEqual({enabled:true,epoch:3});
  await expect(b.cmd(cmd)).rejects.toThrow(/^MEMORY_BATCH_STALE_CURSOR$/);
  expect(await b.cmd({operation:"recoverable",queue})).toEqual([]);
  await b.close(); const masked=await f.open();
  expect(await masked.cmd({operation:"getConsent",owner})).toEqual({enabled:true,epoch:3});
  expect(await masked.send("rows",{table:"sources",scopeKey:owner.scopeKey})).toEqual([{
    id:existing.id,revision:1,sourceId:null,parentId:null,state:"recorded",payload:existing.payload,
  }]);
  await masked.close();
});

// The old source is available locally. CI uses shallow checkouts and exercises the current-format tests.
it.runIf(process.env.FIREFLY_VERIFY_C1_ROLLBACK === "1")("opens and writes the migrated database with the previous dev Worker", async () => {
  expect(previousBundle).toContain("MEMORY_WORKER_REQUIRED");
  const f=fixture(), old=await f.open(false,previousBundle);
  const existing={table:"sources",id:"existing-row",revision:1,payload:{label:"existing private data"}};
  const write=(worker: Awaited<ReturnType<typeof f.open>>,id: string) => worker.send("batch",{commandId:id,scopeKey:owner.scopeKey,records:[{...existing,id}]});
  await expect(old.cmd({operation:"getConsent",owner})).rejects.toThrow(/^MEMORY_PROTOCOL_INVALID$/);
  await write(old,existing.id); await old.close();
  const before=f.inspect(), upgraded=await f.open();
  await upgraded.cmd(set(true,0)); await upgraded.cmd(set(false,1)); await upgraded.close();
  const installed=f.inspect();
  expect(installed.version).toBe(before.version);
  expect(installed.objects).toContain("memory_batch_worker_format");
  const rollback=await f.open(false,previousBundle);
  expect(await rollback.send("rows",{table:"sources",scopeKey:owner.scopeKey})).toMatchObject([{id:existing.id,payload:existing.payload}]);
  await write(rollback,"written-by-old-worker"); await rollback.close();
  expect(f.inspect()).toEqual(installed);
  const upgradedAgain=await f.open();
  expect(await upgradedAgain.cmd({operation:"getConsent",owner})).toEqual({enabled:false,epoch:2});
  expect(await upgradedAgain.send("rows",{table:"sources",scopeKey:owner.scopeKey})).toHaveLength(2);
  await upgradedAgain.close();
});
it("rejects raw text, project queues, additional fields and non-journal operations before migration",async()=>{
  const f=fixture(), worker=await f.open(true);
  for(const body of [
    {...set(true,0),extra:"private"}, {operation:"getConsent",owner:{...owner,sessionId:"other"}},
    {operation:"begin",queue:{...queue,projectKey:"project-a"},epoch:1,incarnation:"i",afterSeq:0},
    {operation:"reconcile",queue,epoch:1,snapshot:{...snapshot,turns:[{...snapshot.turns[0],text:"private"}]}},
    {operation:"claimSend",queue,id:"untrusted",attempt:"bad",sourceText:"private"},
  ]) await expect(worker.cmd(body)).rejects.toThrow(/^MEMORY_(INPUT_INVALID|BATCH_SCOPE_DENIED)$/);
  await worker.close(); expect(f.inspect().objects).toEqual([]);
});
it("does not adopt or rewrite a pre-existing unversioned experimental journal",async()=>{
  const f=fixture(), off=await f.open(); await off.close();
  const db=new DatabaseSync(f.databasePath);
  try { db.exec("CREATE TABLE memory_batches(legacy_only TEXT); INSERT INTO memory_batches VALUES ('preserve')"); } finally { db.close(); }
  const original=f.inspect(), on=await f.open(true);
  await expect(on.cmd(set(true,0))).rejects.toThrow(/^MEMORY_BATCH_SCHEMA_UNSUPPORTED$/);
  await on.close(); expect(f.inspect()).toEqual(original);
  const verify=new DatabaseSync(f.databasePath,{readOnly:true}); try { expect(verify.prepare("SELECT legacy_only FROM memory_batches").all()).toEqual([{legacy_only:"preserve"}]); } finally { verify.close(); }
});

it("stores a fake result once across a real Worker restart without writing facts",async()=>{
  const f=fixture(), worker=await f.open(true);
  await worker.cmd(set(true,0));
  await worker.cmd({operation:"begin",queue,epoch:1,incarnation:snapshot.incarnation,afterSeq:0});
  const {batches:[{id}]}=await worker.cmd({operation:"reconcile",queue,epoch:1,snapshot});
  const identity={queue,id,epoch:1,attempt:"attempt-a"};
  const claim={operation:"claimSend",...identity};
  const writer = {
    setConsent: (owner: typeof queue, expectedEpoch: number, enabled: boolean) => worker.cmd({operation:"setConsent",owner:{scopeKey:owner.scopeKey,actorKey:owner.actorKey},expectedEpoch,enabled}),
    getBatchStatus: (queue: typeof identity.queue,id: string,epoch: number) => worker.cmd({operation:"inspect",queue,id,epoch}),
    claimSend: (queue: typeof identity.queue,id: string,epoch: number,attempt: string) => worker.cmd({operation:"claimSend",queue,id,epoch,attempt}),
    saveResult: (queue: typeof identity.queue,id: string,epoch: number,attempt: string,result: {candidateCount: number}) => worker.cmd({operation:"saveResult",queue,id,epoch,attempt,result}),
    applySaved: async () => { throw Error("synthetic restart before local apply"); },
  };
  const transport=vi.fn(async()=>({candidateCount:1}));
  await expect(createMemoryBatchCoordinator(writer).runBatch(queue,1,id,transport)).rejects.toThrow("synthetic restart");
  await expect(createMemoryBatchCoordinator(writer).runBatch(queue,1,id,transport)).rejects.toThrow("synthetic restart");
  expect(transport).toHaveBeenCalledTimes(1);
  const state=await worker.cmd({operation:"inspect",queue,id,epoch:1});
  identity.attempt=state.attemptToken;
  await worker.close();
  const reopened=await f.open(true);
  expect(await reopened.cmd({operation:"recoverable",queue})).toEqual([id]);
  expect(await reopened.cmd(claim)).toBe(false);
  expect(await reopened.cmd({operation:"completeSimulation",...identity})).toBe(true);
  expect(await reopened.cmd({operation:"completeSimulation",...identity})).toBe(true);
  expect(await reopened.cmd({operation:"recoverable",queue})).toEqual([]);
  expect(await reopened.send("rows",{table:"current_facts",scopeKey:owner.scopeKey})).toEqual([]);
  expect(await reopened.send("rows",{table:"candidates",scopeKey:owner.scopeKey})).toEqual([]);
  await reopened.cmd(set(false,1));
  expect(await reopened.cmd({operation:"completeSimulation",...identity})).toBe(false);
  await reopened.close();
});

it("recovers two trusted queues on startup, leaves unknown and excluded queues alone, and applies once",async()=>{
  const { createMainBatchIntake }=await import("../../agent/memory-runtime/main-batch-intake");
  const { createMainBatchRecovery }=await import("../../agent/memory-runtime/main-batch-recovery");
  const f=fixture(), first=await f.open(true);
  const savedQueue={...queue,sessionId:"saved"}, unknownQueue={...queue,sessionId:"unknown"}, excludedQueue={...queue,sessionId:"excluded"};
  await first.cmd(set(true,0));
  const entries=snapshot.turns.flatMap((turn,i)=>{
    const runId="run-"+i, assistantTurnId="answer-"+i;
    return [
      {kind:"user",id:"user-"+i,seq:i*3+1,at:i,turnId:turn.userTurnId,revision:1,payload:{text:"fixture"}},
      {kind:"assistant",id:turn.assistantEntryId,seq:i*3+2,at:i,runId,turnId:assistantTurnId,roundId:"s-response",sSettlement:{version:1,userTurnId:turn.userTurnId,userRevision:1},payload:{role:"assistant",content:"ok"}},
      {kind:"assistant_settlement",id:"settled-"+i,seq:i*3+3,at:i,runId,turnId:assistantTurnId,payload:{binding:{runId,assistantTurnId,assistantEntryId:turn.assistantEntryId,userTurnId:turn.userTurnId,userRevision:1},result:"success",safeReason:"completed"}},
    ];
  }) as import("../../conversation/transcript/conversation-transcript-types").TranscriptEntry[];
  const proof={schemaVersion:1 as const,throughSeq:12,entries,seenEntryIds:entries.map(e=>e.id),seenUserRevisions:[]};
  async function seed(q:typeof queue) {
    await first.cmd({operation:"begin",queue:q,epoch:1,incarnation:snapshot.incarnation,afterSeq:0});
    const {batches:[{id}]}=await first.cmd({operation:"reconcile",queue:q,epoch:1,snapshot});
    return {queue:q,id,epoch:1,attempt:"first-attempt"};
  }
  const fresh=await seed(queue), saved=await seed(savedQueue), unknown=await seed(unknownQueue), excluded=await seed(excludedQueue);
  await first.cmd({operation:"claimSend",...saved});
  await first.cmd({operation:"saveResult",...saved,result:{candidateCount:2}});
  await first.cmd({operation:"claimSend",...unknown});
  await first.close();

  const beforeApply=new DatabaseSync(f.databasePath);
  try {
    beforeApply.exec("CREATE TRIGGER fixture_fail_apply BEFORE UPDATE OF phase ON memory_batches WHEN NEW.phase='applied' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  } finally { beforeApply.close(); }
  const interrupted=await f.open(true);
  await expect(interrupted.cmd({operation:"completeSimulation",...saved})).rejects.toThrow();
  const {attempt:_savedAttempt,...savedRef}=saved;
  expect(await interrupted.cmd({operation:"inspect",...savedRef})).toMatchObject({phase:"result-saved"});
  await interrupted.close();
  const verification=new DatabaseSync(f.databasePath);
  try {
    expect(verification.prepare("SELECT name FROM sqlite_schema WHERE name='batch_simulation_effects'").all()).toEqual([]);
    verification.exec("DROP TRIGGER fixture_fail_apply");
  } finally { verification.close(); }

  const reopened=await f.open(true), leases:string[]=[];
  let includeExcluded=false;
  const port={memoryBatchCommand:reopened.cmd};
  const intake=createMainBatchIntake({
    store:{async withDurableBatchReadLease(id,op) { leases.push(id); return op(proof,snapshot.incarnation); }},
    port,isEligible:id=>includeExcluded||id!==excludedQueue.sessionId,eligibleTurnIds:()=>new Set(snapshot.turns.map(t=>t.userTurnId)),
  });
  const model=vi.fn(async()=>({candidateCount:1}));
  const recovery=createMainBatchRecovery({
    owner,listSessionIds:()=>[queue.sessionId,savedQueue.sessionId,unknownQueue.sessionId,excludedQueue.sessionId,queue.sessionId],
    intake,port,startModel:model,signal:new AbortController().signal,
  });
  await recovery.run();
  await recovery.run();
  expect(model).toHaveBeenCalledExactlyOnceWith(fresh.queue.sessionId,fresh.id,expect.any(AbortSignal));
  expect(leases).not.toContain(excludedQueue.sessionId);
  for (const [target,phase] of [[fresh,"applied"],[saved,"applied"],[unknown,"result-unknown"],[excluded,"unsent"]] as const) {
    const {attempt:_,...ref}=target;
    expect(await reopened.cmd({operation:"inspect",...ref})).toMatchObject({phase});
  }
  includeExcluded=true;
  model.mockImplementationOnce(async()=>{
    expect(await reopened.cmd(set(false,1))).toEqual({enabled:false,epoch:2});
    expect(await reopened.cmd(set(true,2))).toEqual({enabled:true,epoch:3});
    return {candidateCount:3};
  });
  await recovery.run();
  expect(model).toHaveBeenCalledTimes(2);
  expect(await reopened.cmd({operation:"recoverable",queue:excludedQueue})).toEqual([]);
  const db=new DatabaseSync(f.databasePath,{readOnly:true});
  try {
    const rows=db.prepare("SELECT batch_id,candidate_count FROM batch_simulation_effects ORDER BY candidate_count").all();
    expect(rows).toEqual([{batch_id:fresh.id,candidate_count:1},{batch_id:saved.id,candidate_count:2}]);
  } finally { db.close(); }
  expect(await reopened.send("rows",{table:"current_facts",scopeKey:owner.scopeKey})).toEqual([]);
  expect(await reopened.send("rows",{table:"candidates",scopeKey:owner.scopeKey})).toEqual([]);
  await reopened.close();
});
