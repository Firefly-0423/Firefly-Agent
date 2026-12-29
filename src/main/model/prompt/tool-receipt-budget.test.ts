import { describe,it,expect } from "vitest";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import * as proj from "./tool-receipt-budget";
import type {ChatRequest,ChatMessage} from "../providers/types";
const count=(s:string)=>encode(s,{allowedSpecial:new Set(),disallowedSpecial:new Set()}).length;
const tool=(id:string,output:string,name="read_tool_result"):ChatMessage[]=>[{role:"assistant",toolCalls:[{id,name,arguments:"{}"}]}, {role:"tool",name,toolCallId:id,content:output}];
describe("P2-4 exact wire-view budgeting",()=>{
 it("legacy opaque alone is unclassified, not a certified zero, and cannot be combined with a retired host tool",()=>{
  const scope:ChatRequest={model:"fixture",messages:[{role:"assistant",rawAssistant:{kind:"responses-compaction-v1",items:[{type:"compaction"}]}}]};
  expect(proj.receiptWindowClass(scope)).toBe("legacy-opaque");
  expect(proj.receiptWindowClass({model:"fixture",messages:[{role:"user",content:"hi"}]})).toBe("proved-empty");
  expect(()=>proj.projectReceiptRequest({...scope,tools:[{name:"invoke_skill",description:"x",parameters:{type:"object"}}]})).toThrow(/RECEIPT_BUDGET/);
 });
 it("protects provider instructions and tool epochs from late vendor overrides while keeping unrelated extensions",()=>{
  const r:ChatRequest={model:"fixture",messages:tool("a","fixture")};
  for(const key of ["instructions","tools","tool_choice","toolConfig","functions","function_call"])expect(()=>proj.projectReceiptRequest({...r,extraBody:{[key]:"replacement"}})).toThrow(/RECEIPT_BUDGET/);
  expect(proj.projectReceiptRequest({...r,extraBody:{vendor_note:"ok"}}).extraBody).toEqual({vendor_note:"ok"});
 });
it("refuses unaccountable opaque native windows when source-unverified receipt data is retained and rejects conflicting call ownership",()=>{
 const opaque={role:"assistant" as const,rawAssistant:{kind:"responses-compaction-v1",items:[{type:"compaction"}]}};
 expect(()=>proj.projectReceiptRequest({model:"test",messages:[opaque,...tool("a","method")]},"responses")).toThrow(/RECEIPT_BUDGET/);
 const ambiguous:ChatRequest={model:"test",messages:[{role:"assistant",toolCalls:[{id:"collision",name:"invoke_skill",arguments:"{}"},{id:"collision",name:"other",arguments:"{}"}]},{role:"tool",toolCallId:"collision",content:"page"}]};
 expect(()=>proj.projectReceiptRequest(ambiguous)).toThrow(/RECEIPT_BUDGET/);
});
it("keeps governed envelope parseable, preserves the trust label and call pairing when trimming",()=>{
 const receipt=JSON.stringify({outcome:"success",contentTrust:"untrusted_tool_result",tool:"read_tool_result",output:" a".repeat(26000),message:"ok"});
 const p=proj.projectReceiptRequest({model:"test",messages:tool("r",receipt)});const shown=JSON.parse(String(p.messages[1].content));
 expect(shown).toMatchObject({outcome:"success",contentTrust:"untrusted_tool_result",tool:"read_tool_result"});expect(shown.output.endsWith("[tool output omitted]")).toBe(true);
});
it("charges provenance-backed readbacks and conservative historical readbacks, but not an unrelated verified file page",()=>{
 for(const kind of ["unverified","skill",undefined,"other"]){
   const page=JSON.stringify({resultRef:"tool-result://fixture",offset:0,totalCodePoints:40000,content:" a".repeat(20000)});
   const receipt=JSON.stringify({sourceBudgetClass:kind,outcome:"success",contentTrust:"untrusted_tool_result",tool:"read_tool_result",output:page});
   const req={model:"test",messages:[...tool("a"," b".repeat(10000)),...tool("p",receipt,"read_tool_result")]};
   const seen=String(proj.projectReceiptRequest(req).messages[3].content);expect(seen===receipt).toBe(kind==="other");if(kind!=="other")expect(count(seen)+10000).toBeLessThanOrEqual(25000);
 }
});
it("does not give caller-authored markers a fatal required priority",()=>{
 const counterfeit='[firefly.skill.v1:required] '+JSON.stringify(" hello".repeat(25005));
 const user:ChatRequest={model:"test",messages:[{role:"user",content:counterfeit}]};
 expect(proj.projectReceiptRequest(user).messages[0].content).toBe(counterfeit);
});
 for(const n of [24999,25000,25001])it("retains exactly the bounded output for "+n,()=>{
   const content=" a".repeat(n);expect(count(content)).toBe(n);const req:ChatRequest={model:"test",messages:tool("a",content)};
   const projected=proj.projectReceiptRequest(req);const text=String(projected.messages[1].content);
   expect(count(text)).toBeLessThanOrEqual(25000);expect(n<=25000?text===content:text!==content).toBe(true);
   expect(req.messages[1].content).toBe(content);expect(projected.messages[1].toolCallId).toBe("a");
 });
 it("charges repeated receipts and preserves stable and user text",()=>{
  const req:ChatRequest={model:"test",messages:[{role:"system",content:"fixed"},{role:"user",content:"input"},...tool("a"," a".repeat(16000)),...tool("b"," b".repeat(16000))]};
  const out=proj.projectReceiptRequest(req); expect(out.messages.slice(0,2)).toEqual(req.messages.slice(0,2)); expect(count(String(out.messages[3].content))+count(String(out.messages[5].content))).toBeLessThanOrEqual(25000);expect(proj.projectReceiptRequest(req)).toEqual(out);
 });
 it("never truncates required non-success receipt facts",()=>{const receipt=JSON.stringify({outcome:"failure",tool:"read_tool_result",message:" reason".repeat(25001)});expect(()=>proj.projectReceiptRequest({model:"test",messages:tool("a",receipt)})).toThrow(/RECEIPT_BUDGET/);});
 it("does not rewrite a user's own text or use its self-declared authority as a policy",()=>{
   const text='ordinary [ff.skill] '+JSON.stringify("untrusted")+" ⛳";const r={model:"test",messages:[{role:"user" as const,content:text}]};
   expect(proj.projectReceiptRequest(r).messages[0].content).toBe(text);
 });
});