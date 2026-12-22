import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {it,expect} from "vitest";
import {createTranscriptSink,openCodeReceiptChannel,wrapTranscriptSink} from "./transcript-sink";
import {ConversationTranscriptStore} from "../../conversation/transcript/conversation-transcript-store";
import type {CodeCommandMark} from "../../conversation/transcript/observed-command-commit";

it("pairs only the exact real sink closure (or its registered facade), assistant, call and real new row",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"ff-sink-real-")),store=new ConversationTranscriptStore(dir);
 const owner=store.startSqliteOwner({legacyDataRoot:dir,assertPrimary:()=>true});
 try {
   const target={conversationId:"s",runId:"r",assistantTurnId:"turn"},sink=createTranscriptSink({store,...target}),facade=wrapTranscriptSink(sink,{});
   const port=openCodeReceiptChannel(sink,store,target);
   expect(()=>openCodeReceiptChannel({...sink},store,target)).toThrow();
   const args='{"verificationType":"test"}',assistant=await facade.appendAssistant({message:{role:"assistant",content:"",toolCalls:[{id:"c",name:"run_verification",arguments:args}]},roundId:"round-1"});
   expect(port.assistantSeq({...facade},assistant)).toBeUndefined();expect(port.assistantSeq(facade,"old")).toBeUndefined();
   const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
   const codeCommand:CodeCommandMark={v:1,id:randomUUID(),kind:"test",attempt:1,scope:digest("s"),recipe:digest("cmd"),
     declaration:digest(args),assistantSeq:port.assistantSeq(facade,assistant)!,writeGeneration:0,executed:true,exitCode:0,cancelled:false,timedOut:false,signalExit:false,spawnFailed:false};
   const message={role:"tool" as const,toolCallId:"c",name:"run_verification",content:"model-visible payload unchanged"};
   const tuple={assistantEntryId:assistant,message,outcome:"success" as const,codeCommand,roundId:"round-1"};
   expect(port.stage(facade,assistant,"c",codeCommand)).toBe(true);
   await facade.appendToolResult(tuple);
   expect(port.take({...facade},codeCommand)).toBeUndefined();
   const witness=port.take(facade,codeCommand);expect(witness?.sequence).toBe(2);expect(witness?.current()).toBe(true);
   expect(port.take(sink,codeCommand)).toBeUndefined();
   expect(port.stage(facade,assistant,"c",codeCommand)).toBe(true);
   await facade.appendToolResult(tuple);expect(port.take(facade,codeCommand)).toBeUndefined();
   const entries=(await store.read("s")).entries;
   expect(entries[1].payload).toMatchObject({message,codeCommand});
   expect(message).not.toHaveProperty("codeCommand");
   for(const [ix,channelSink] of [facade,sink].entries()){
     const other="c"+ix,a=await facade.appendAssistant({message:{role:"assistant",content:"",toolCalls:[{id:other,name:"run_verification",arguments:args}]},roundId:"r"+ix});
     const mark={...codeCommand,id:randomUUID(),assistantSeq:port.assistantSeq(facade,a)!};
     expect(port.stage(channelSink,a,other,mark)).toBe(true);
     const tainted={...tuple,assistantEntryId:a,message:{...message,toolCallId:other},codeCommand:{...mark}};
     await channelSink.appendToolResult(tainted);
     const saved=(await store.read("s")).entries.at(-1)!;
     expect(saved.payload).not.toHaveProperty("codeCommand");expect(port.take(channelSink,mark)).toBeUndefined();
   }
   port.close();expect(witness?.current()).toBe(false);
 } finally {owner.close();rmSync(dir,{recursive:true,force:true})}
});
