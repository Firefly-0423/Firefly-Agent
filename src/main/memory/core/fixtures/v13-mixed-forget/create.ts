// Synthetic fixture generator. Bundle with esbuild against the pinned ORIGINAL v13
// writer 4c17cf33167ff081303b27d2bfecd2b373520c85 (import alias below); never run against a user directory.
import fs from "node:fs";
import path from "node:path";
import {gzipSync} from "node:zlib";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
// @ts-expect-error resolved via an explicit alias to the old test writer at build time.
import {recallFixture} from "fixture-v13-writer";
(async()=>{const f=recallFixture();try{
 const source=async(text:string,trust="direct-user-event",at=1000)=>{
  const id={...f.identity,messageId:randomUUID()};f.provider.write(id,{text,role:"user",trust,occurredAt:at,timeZone:"UTC"});
  return f.registry.capture(f.access,f.provider.adapter,id);
 };
 const both=await source("I know Python and Rust");
 const {items}=await f.policy.integrate(f.actor,both);
 const python=items[0].factId,rust=items[1].factId;
 if(!python||!rust)throw Error("Expected independent active facts");
 const support=await source("I know Rust","direct-user-event",2000);
 await f.policy.integrate(f.actor,support);
 const prior=await source("I prefer bash","history");
 const candidate=await f.policy.ingest(f.actor,prior),next=await source("I prefer cmd"),proof=await source("I confirm my shell");
 const event=async(kind:string,extra:object)=>f.policy.act(f.actor,await f.policy.event(f.actor,{kind,nonce:randomUUID(),...extra}));
 await event("revise",{candidateId:candidate.candidateId,revision:1,sourceRef:next});
 const active=await event("confirm",{candidateId:candidate.candidateId,revision:2,sourceRef:proof});
 await event("forget",{factId:active.factId,revision:1});await event("forget",{factId:python,revision:1});
 const testOnlyKey=f.key.toString("hex");f.repo.close();
 const db=new DatabaseSync(f.databasePath,{readOnly:true});if(db.prepare("PRAGMA user_version").get()!.user_version!==13)throw Error("Wrong writer");db.close();
 const out=process.argv[2];
 fs.writeFileSync(path.join(out,"memory.sqlite.gz"),gzipSync(fs.readFileSync(f.databasePath)));
 fs.copyFileSync(f.databasePath+".auth",path.join(out,"memory.sqlite.auth"));
 fs.writeFileSync(path.join(out,"fixture.json"),JSON.stringify({testOnlyKey,forgotten:python,active:rust,oldEvidenceSource:prior,activeHistory:[]},null,2)+"\n");
}finally{f.close()}})().catch(e=>{console.error(e);process.exitCode=1});
