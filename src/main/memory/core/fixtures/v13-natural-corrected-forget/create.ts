// Synthetic fixture generator. Bundle with esbuild against the ORIGINAL v13 writer
// 4c17cf33167ff081303b27d2bfecd2b373520c85; never run with a user directory.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {gzipSync} from "node:zlib";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
// @ts-expect-error resolved via explicit alias to the old synthetic fixture.
import {createSmhFixture} from "fixture-v13-writer";

(async()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),"f1-v13-natural-fixture-")),f=createSmhFixture(root);try{
 const text="I use Vim, I prefer English for our chats, I like tea",s=await f.source(text);
 const raw=JSON.stringify({facts:[
  {subject:"user",attribute:"tool",value:"Vim",polarity:"positive",status:"asserted",quote:"I use Vim, I prefer English for our chats",reason:"user statement"},
  {subject:"user",attribute:"language",value:"English",polarity:"positive",status:"asserted",quote:"I prefer English for our chats",reason:"user statement"},
  {subject:"user",attribute:"preference",value:"tea",polarity:"positive",status:"asserted",quote:"I like tea",reason:"user statement"}
 ]});
 const proposed=await f.policy.extractNatural(f.actor,s.ref,{profile:{id:"fake",revision:1},assertCurrent(){},prepare(){return {ok:true,async send(){return {ok:true,text:raw}}}}});
 if(proposed.items.length!==3)throw Error("Expected three independent proposals");
 const pending=(await f.policy.candidates(f.actor,{limit:20})).items;
 const event=async(kind:string,extra:object)=>f.policy.act(f.actor,await f.policy.event(f.actor,{kind,nonce:randomUUID(),...extra}));
 const confirm=async(attr:string)=>{const c=pending.find((x:{attribute:string})=>x.attribute===attr),proof=await f.source("Confirm this memory");if(!c)throw Error("Missing "+attr);return event("confirm",{candidateId:c.candidateId,revision:c.revision,sourceRef:proof.ref})};
 const tool=await confirm("tool"),language=await confirm("language"),preference=await confirm("preference");
 const correction=await f.source("I use Emacs");
 await event("correct",{factId:tool.factId,revision:1,sourceRef:correction.ref});
 await event("forget",{factId:language.factId,revision:1});
 const history=f.repo.history("scope-a",tool.factId),testOnlyKey=f.key.toString("hex");f.repo.close();
 const db=new DatabaseSync(f.databasePath,{readOnly:true});if(db.prepare("PRAGMA user_version").get()!.user_version!==13)throw Error("Wrong writer");db.close();
 const out=process.argv[2];fs.writeFileSync(path.join(out,"memory.sqlite.gz"),gzipSync(fs.readFileSync(f.databasePath)));
 fs.copyFileSync(f.databasePath+".auth",path.join(out,"memory.sqlite.auth"));
 fs.writeFileSync(path.join(out,"fixture.json"),JSON.stringify({testOnlyKey,forgotten:language.factId,active:tool.factId,independent:preference.factId,oldEvidenceSource:s.ref,activeHistory:history},null,2)+"\n");
}finally{f.close();fs.rmSync(root,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exitCode=1});
