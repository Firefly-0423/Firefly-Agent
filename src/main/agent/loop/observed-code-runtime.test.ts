import { expect,it } from "vitest";
import { activateObservedCodeRuntime, neutralCodePlan, openDesktopCodeReport } from "./observed-code-runtime";
import { createTranscriptSink } from "./transcript-sink";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type {AgentLoopInput} from "./types";
import {tmpdir} from "node:os";
it("selects only a true registered sink of the original desktop run, releases plan approval neutrally, and never publishes an unconfirmed live result",()=>{
 const store=new ConversationTranscriptStore(tmpdir()),target={runId:"r",conversationId:"s",assistantTurnId:"t"},sink=createTranscriptSink({store,...target});
 let live=true;const source={live:()=>live,visible:()=>live},scope={account:"a",actor:"u",session:"s",run:"r",binding:"b",rootKey:"d",grant:"g"};
 const report=openDesktopCodeReport(sink,store,target,scope,source);
 try {
   const signal=new AbortController().signal;
   const invocation={runId:"r",conversationMode:"code",toolContext:{userQuery:"",conversationId:"s",runId:"r"},transcriptSink:sink} as AgentLoopInput;
   expect(activateObservedCodeRuntime({...invocation,transcriptSink:{...sink}},signal,()=>true)).toBeUndefined();
   expect(neutralCodePlan(signal,"r","s")).toBe(false);
   const attached=activateObservedCodeRuntime(invocation,signal,()=>true)!;
   expect(neutralCodePlan(signal,"r","s")).toBe(true);expect(neutralCodePlan(signal,"r","other")).toBe(false);
   attached.end();expect(report.display()).toEqual({work:"analysis",verification:{}});
   live=false;expect(report.display()).toEqual({work:"unknown",verification:"unavailable"});
 } finally {report.close()}
});
