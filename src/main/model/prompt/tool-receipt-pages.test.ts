import {expect,it} from "vitest";
import {ArtifactTurnWindow,executeLoadArtifact} from "../../agent/loop/tool-output/load-artifact";
import {readArtifactTextRange} from "../../agent/loop/tool-output/artifact-range";
import {projectReceiptRequest} from "./tool-receipt-budget";
import {countLocalTokens} from "./local-token-count";
const occupied=(n:number):ChatMessage=>({role:"tool",name:"read_tool_result",toolCallId:"occupied",content:" a".repeat(n)});
import type {ChatMessage} from "../providers/types";
it("retains an entire tiny final page if it fits even though an explicit empty-page notice would cost more",()=>{
 const raw=JSON.stringify({tool:"load_artifact",outcome:"success",sourceBudgetClass:"unverified",artifactRef:"artifact://v1/"+"a".repeat(64),content:"x",byteOffset:0,nextByteOffset:null,totalBytes:1});
 const r=projectReceiptRequest({model:"fixture",messages:[occupied(25000-countLocalTokens(raw)),{role:"tool",toolCallId:"a",name:"load_artifact",content:raw}]});
 expect(r.messages[1].content).toBe(raw);
});
const ref="artifact://v1/"+"a".repeat(64);
async function artifactFinal(){
 const root=Buffer.from("xyz"+"猫💡".repeat(115),"utf8"), byteOffset=3;
 const page=await readArtifactTextRange({read:async(target,off,len,at)=>({bytesRead:root.copy(target,off,at,at+len)})},root.byteLength,byteOffset,4096);
 const window=new ArtifactTurnWindow(),call={id:"a",name:"load_artifact",arguments:JSON.stringify({artifact_ref:ref,byte_offset:byteOffset})};
 const res=await executeLoadArtifact(call,{readArtifact:async()=>({...page,sourceBudgetClass:"unverified",artifactRef:ref})},{conversationId:"c",userQuery:""},window);
 expect(res.artifactPage).toBeDefined();const stored:ChatMessage={role:"tool",name:call.name,toolCallId:call.id,content:res.output};
 window.attach(stored,res.artifactPage!);const emitted=window.take([stored],{runId:"r",sessionId:"c"})[0];
 return {emitted,stored,root};
}
it("actual UTF-8 final artifact page: truncated model view reports the first unread byte; stored EOF stays intact",async()=>{
 const {emitted,stored,root}=await artifactFinal();const full=String(emitted.content);const s=JSON.parse(full);expect(s.nextByteOffset).toBeNull();
 const project=(n:number)=>projectReceiptRequest({model:"fixture",messages:[occupied(n),emitted]});
 const cut=JSON.parse(String(project(25000-Math.floor(countLocalTokens(full)/2)).messages[1].content));
 expect(cut.receiptBudgetTruncated).toBe(true);expect(cut.content.length).toBeGreaterThan(0);
 expect(cut.nextByteOffset).toBe(s.byteOffset+Buffer.byteLength(cut.content));expect(Buffer.from(cut.content)).toEqual(root.subarray(s.byteOffset,cut.nextByteOffset));
 const zeroView={...s,content:"",nextByteOffset:s.byteOffset,receiptBudgetTruncated:true};const zero=JSON.parse(String(project(25000-countLocalTokens(JSON.stringify(zeroView))).messages[1].content));
 expect(zero).toMatchObject({content:"",receiptBudgetTruncated:true,nextByteOffset:s.byteOffset});expect(emitted.content).toBe(full);expect(JSON.parse(String(stored.content)).nextByteOffset).toBeNull();
});
it("code-point result_ref pages keep their own coordinate system including a zero-character truncation",()=>{
 const original={resultRef:"tool-result://v1/"+"b".repeat(64),content:"猫💡".repeat(180),offset:7,totalCodePoints:367};
 const receipt={outcome:"success",tool:"read_tool_result",sourceBudgetClass:"unverified",contentTrust:"untrusted_tool_result",output:JSON.stringify(original)};
 const project=(n:number)=>JSON.parse(String(projectReceiptRequest({model:"fixture",messages:[occupied(n),{role:"tool",name:"read_tool_result",toolCallId:"p",content:JSON.stringify(receipt)}]}).messages[1].content));
 const seen=JSON.parse(project(25000-Math.floor(countLocalTokens(JSON.stringify(receipt))/2)).output);
 expect(seen.receiptBudgetTruncated).toBe(true);expect(seen.nextOffset).toBe(original.offset+Array.from(seen.content).length);expect(original.content.startsWith(seen.content)).toBe(true);
 const zero={...original,content:"",nextOffset:original.offset,receiptBudgetTruncated:true};
 const cost=countLocalTokens(JSON.stringify({...receipt,output:JSON.stringify(zero)}));
 expect(JSON.parse(project(25000-cost).output)).toMatchObject({content:"",nextOffset:7,receiptBudgetTruncated:true});
});