import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {afterEach,it,expect,vi} from "vitest";
import {ephemeralConversations} from "../../base/storage/ephemeral-conversations";
import {ConversationTranscriptStore} from "./conversation-transcript-store";
import type {TranscriptAppendInput} from "./conversation-transcript-types";
import type {CodeCommandMark} from "./observed-command-commit";

const roots:string[]=[],closers:(()=>void)[]=[];
afterEach(()=>{for(const close of closers.splice(0))close();for(const dir of roots.splice(0))rmSync(dir,{recursive:true,force:true})});
async function setup(sqlite=true){
 const dir=mkdtempSync(join(tmpdir(),"ff-code-observe-"));roots.push(dir);let primary=true;
 const store=new ConversationTranscriptStore(dir);
 const owner=sqlite?store.startSqliteOwner({legacyDataRoot:dir,assertPrimary:()=>primary}):undefined;
 if(owner)closers.push(owner.close);
 return {store,dir,owner,lostPrimary:()=>{primary=false}};
}
const args='{"verificationType":"test"}', hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const assistant=(name="run_verification",actualArgs=args):TranscriptAppendInput=>({id:"a",kind:"assistant",turnId:"u-model",runId:"r",payload:{role:"assistant",content:"",toolCalls:[{id:"c",name,arguments:actualArgs}]}});
const command=(assistantSeq:number):CodeCommandMark=>({v:1,id:randomUUID(),kind:"test",attempt:1,scope:hash("scope"),recipe:hash("recipe"),declaration:hash(args),assistantSeq,writeGeneration:0,executed:true,exitCode:0,signalExit:false,cancelled:false,timedOut:false,spawnFailed:false});
const draft=(mark:CodeCommandMark):Extract<TranscriptAppendInput,{kind:"tool_result"}>=>({id:"r:tool:c",kind:"tool_result",runId:"r",payload:{assistantEntryId:"a",toolCallId:"c",outcome:"success",message:{role:"tool",name:"run_verification",toolCallId:"c",content:"not proof"},codeCommand:mark}});
async function record(store:ConversationTranscriptStore,session="s",name="run_verification",actualArgs=args){
 store.watchCodeCommandRun(session,"r");
 const a=await store.append(session,assistant(name,actualArgs)),mark=command(a.seq),r=await store.append(session,draft(mark));
 return {r,mark,get:()=>store.readNewCodeCommandCommit(session,r,mark)};
}
it("only the exact new SQLite COMMIT owns a scope-limited witness; replay, lookalike and wrong scope do not",async()=>{
 const {store}=await setup();const {r,mark,get}=await record(store);const fact=get();expect(fact?.sequence).toBe(2);expect(fact?.current()).toBe(true);
 expect(store.readNewCodeCommandCommit("s",structuredClone(r),mark)).toBeUndefined();
 expect(store.readNewCodeCommandCommit("other",r,mark)).toBeUndefined();
 expect(store.readNewCodeCommandCommit("s",r,{...mark,attempt:2})).toBeUndefined();
 for(const next of [mark,{...mark,id:randomUUID()}]){
   const duplicate=await store.append("s",draft(next));expect(duplicate.id).toBe(r.id);
   expect(store.readNewCodeCommandCommit("s",duplicate,next)).toBeUndefined();
 }
});
it.each(["jsonl","ephemeral","wrong-tool","different-declaration"] as const)("does not mint for %s",async kind=>{
 const {store}=await setup(kind!=="jsonl"),s="fixture-"+randomUUID();
 if(kind==="ephemeral")ephemeralConversations.mark(s);
 try {const {get}=await record(store,s,kind==="wrong-tool"?"read_file":"run_verification",kind==="different-declaration"?"{}":args);expect(get()).toBeUndefined()}
 finally {if(kind==="ephemeral")ephemeralConversations.release(s)}
});
it("retire a receipt on rewind, and never revive it after deletion/recreation",async()=>{
 const {store}=await setup();await store.append("s",{kind:"user",id:"u",turnId:"u",revision:1,payload:{text:"synthetic"}});
 const {get}=await record(store);const a=get()!;expect(a.current()).toBe(true);
 await store.append("s",{kind:"turn_rewind",id:"rewind",runId:"next",payload:{anchorUserTurnId:"u",reason:"regenerate",disposition:"keep_user"}});
 expect(a.current()).toBe(false);await store.deleteConversation("s");const next=await record(store);expect(next.get()?.current()).toBe(true);expect(a.current()).toBe(false);
});
it("does not rely on full history for validity and fails closed when ownership is lost",async()=>{
 const {store,owner,lostPrimary}=await setup();const {get}=await record(store);const r=get()!;
 const read=vi.spyOn(store,"read"),history=vi.spyOn(store,"readOwnedSqliteHistory");
 expect(r.current()).toBe(true);expect(read).not.toHaveBeenCalled();expect(history).not.toHaveBeenCalled();
 lostPrimary();expect(r.current()).toBe(false);owner?.close();expect(r.current()).toBe(false);
});
it("rejects a receipt during pending restore, not only after a cold restart",async()=>{
 const f=await setup();await f.store.append("prior",{kind:"user",id:"u",turnId:"u",revision:1,payload:{text:"test"}});f.owner!.close();
 const backup=readFileSync(join(f.dir,"session-events","active","events.sqlite"));
 const store=new ConversationTranscriptStore(f.dir),owner=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:f.dir});closers.push(owner.close);
 const {get}=await record(store);const before=get()!;expect(before.current()).toBe(true);owner.stageRestore(backup);expect(before.current()).toBe(false);
});

it("does not issue a fresh witness for an old first-write-wins assistant or for a different check kind",async()=>{
 const {store}=await setup();await store.append("s",assistant());store.watchCodeCommandRun("s","r");
 const a=await store.append("s",assistant()),m=command(a.seq),old=await store.append("s",draft(m));
 expect(store.readNewCodeCommandCommit("s",old,m)).toBeUndefined();
 store.watchCodeCommandRun("other","r");const legit=await store.append("other",assistant());
 const mismatched={...command(legit.seq),kind:"typecheck" as const},r=await store.append("other",draft(mismatched));
 expect(store.readNewCodeCommandCommit("other",r,mismatched)).toBeUndefined();
});
it("a synthetic pre-COMMIT failure cannot mint a witness or leave a result behind",async()=>{
 const {store}=await setup();store.watchCodeCommandRun("s","r");const a=await store.append("s",assistant());
 const m=command(a.seq),undo=store.observeMutations("s",async(kind,e)=>{if(kind==="append"&&e?.kind==="tool_result")throw Error("synthetic refusal")});
 try {await expect(store.append("s",draft(m))).rejects.toThrow("synthetic refusal");expect((await store.read("s")).entries.map(x=>x.kind)).toEqual(["assistant"])}
 finally {undo()}
});
