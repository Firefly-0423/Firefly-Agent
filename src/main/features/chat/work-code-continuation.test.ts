import {expect,it} from "vitest";
import {recoveryEvidenceFromCanonicalRows} from "./work-code-continuation";
import type {AgentRunSession} from "../../agent/loop/run-store";
import type {TranscriptEntry} from "../../conversation/transcript/conversation-transcript-types";

it("matches only the exact real run declaration and paired result; model JSON cannot mint effect identities",()=>{
 const checkpoint={conversationId:"session-a",runId:"run-a",toolCalls:[
  {toolCallId:"call-a",toolName:"run_shell",status:"committed",completedEffectKey:"sha256:"+"a".repeat(64),backgroundJobId:"actual-job"},
 ]} as AgentRunSession;
 const assistant={seq:1,id:"assistant-a",runId:"run-a",kind:"assistant",payload:{role:"assistant",toolCalls:[{id:"call-a",name:"run_shell",arguments:"{}"}]}} as TranscriptEntry;
 const receipt={seq:2,id:"result-a",runId:"run-a",kind:"tool_result",payload:{assistantEntryId:"assistant-a",toolCallId:"call-a",outcome:"success",
   message:{role:"tool",toolCallId:"call-a",content:'{"effectKey":"bogus","jobId":"bogus"}'}}} as TranscriptEntry;
 const evidence=()=>recoveryEvidenceFromCanonicalRows(checkpoint,[assistant,receipt],[]);
 expect(evidence().toolResults).toEqual([{conversationId:"session-a",runId:"run-a",assistantEntryId:"assistant-a",toolName:"run_shell",
 toolCallId:"call-a",outcome:"success",effectKey:"sha256:"+"a".repeat(64),backgroundJobId:"actual-job"}]);
 delete checkpoint.toolCalls[0].completedEffectKey; delete checkpoint.toolCalls[0].backgroundJobId;
 expect(evidence().toolResults[0]).not.toHaveProperty("effectKey");
 expect(evidence().toolResults[0]).not.toHaveProperty("backgroundJobId");
 expect(recoveryEvidenceFromCanonicalRows(checkpoint,[assistant,{...receipt,runId:"wrong"}],[]).toolResults).toEqual([]);
 expect(recoveryEvidenceFromCanonicalRows(checkpoint,[assistant,receipt,receipt],[]).toolResults).toEqual([]);
});
