import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {ConversationTranscriptStore} from "../../conversation/transcript/conversation-transcript-store";
import {AgentRunStore} from "../../agent/loop/run-store";
import {expect,it} from "vitest";
import {activeRecoveryUser,recoveryEvidenceFromCanonicalRows} from "./work-code-continuation";
import {materializeTranscript} from "../../agent/loop/conversation-transcript-context";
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

it("matches SQLite-owned pairs after closing and reopening the synthetic transcript owner",async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"ff-239-recovery-pair-"));
 let owner:ReturnType<ConversationTranscriptStore["startSqliteOwner"]>|undefined;
 try{
  const runStore=new AgentRunStore(root);
  runStore.create({conversationId:"session-a",runId:"run-a",messages:[{role:"user",content:"synthetic"}],
    request:{mode:"work",provider:"fixture",model:"fixture",contextWindowTokens:1024,promptFingerprint:"p",toolSchemaFingerprint:"t",
    workCodeRecoveryEligible:true,workspaceBindingId:"bound",canonicalIncarnation:"fixture-incarnation",canonicalUserEntryId:"user-a",canonicalUserTurnId:"user",canonicalUserRevision:1,workspaceRoot:root}});
  let store=new ConversationTranscriptStore(root);
  owner=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:root});
  const call={id:"call-a",name:"write_file",arguments:'{"path":"synthetic","content":"old"}'};
  await store.append("session-a",{id:"user-a",kind:"user",turnId:"user",revision:1,payload:{text:"synthetic"}});
  await store.append("session-a",{id:"assistant-a",kind:"assistant",runId:"run-a",turnId:"answer",payload:{role:"assistant",toolCalls:[call]}});
  const key="sha256:"+"f".repeat(64);
  await store.append("session-a",{id:"result-a",kind:"tool_result",runId:"run-a",payload:{assistantEntryId:"assistant-a",toolCallId:call.id,
    outcome:"success",message:{role:"tool",toolCallId:call.id,content:'{"outcome":"failure","effectKey":"model says"}'}}});
  runStore.recordTool("run-a",{toolCallId:call.id,toolName:call.name,sideEffect:"idempotent_mutation",status:"committed",completedEffectKey:key});
  runStore.markTerminal("run-a","interrupted","timeout");
  owner.close();owner=undefined;
  store=new ConversationTranscriptStore(root);owner=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:root});
  const checkpoint=new AgentRunStore(root).getLatestWorkCodeRecovery("session-a","work")!;
  expect(store.workspaceSessionIncarnation("session-a",false)).toBeTruthy();
  const snapshot=await store.read("session-a");
  const projected=materializeTranscript(snapshot.entries,{get:()=>null});
  expect(activeRecoveryUser(checkpoint,projected.messageSources??[])).toBe(true);
  expect(activeRecoveryUser({...checkpoint,request:{...checkpoint.request,canonicalUserEntryId:"another-session-user"}},projected.messageSources??[])).toBe(false);
  expect(activeRecoveryUser(checkpoint,projected.messageSources?.filter(e=>e.kind!=="user")??[])).toBe(false);
  const evidence=recoveryEvidenceFromCanonicalRows(checkpoint,snapshot.entries,[]);
  expect(evidence.toolResults).toMatchObject([{runId:"run-a",assistantEntryId:"assistant-a",toolCallId:"call-a",toolName:"write_file",outcome:"success",effectKey:key}]);
 }finally{owner?.close();fs.rmSync(root,{recursive:true,force:true});}
});
