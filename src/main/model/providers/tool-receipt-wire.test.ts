import {describe,it,expect} from "vitest";
import {CUSTOM_ENDPOINT_PROVIDERS} from "../../../shared/custom-endpoint-state";
import {getAdapterForConfig} from "./index";
import {prepareModelCall} from "./prepared-model-call";
import {composePromptLayers} from "../prompt/prompt-layers";
import {countLocalTokens} from "../prompt/local-token-count";
import type {ChatMessage,VendorConfig} from "./types";
const routes=[
 ["openrouter","openai","https://openrouter.ai/api/v1","fixture"],
 ["chatgpt","responses","https://api.openai.com/v1","gpt-5.4"],
 ["claude","anthropic","https://api.anthropic.com/v1","claude-sonnet-4-6"],
 ["gemini-native","google-genai","https://generativelanguage.googleapis.com/v1beta","gemini-2.5-flash"],
 [CUSTOM_ENDPOINT_PROVIDERS.local,"ollama-native","http://127.0.0.1:11434","fixture"]
] as const;
describe("P24 actual prepared transport body (no network)",()=>{
 for(const [provider,explicitTransport,baseUrl,model] of routes)it(explicitTransport+" freezes system, tool definitions and user text across real prepared requests",()=>{
  const cfg:VendorConfig={provider,explicitTransport,baseUrl,model,apiKey:"fixture"};const adapter=getAdapterForConfig(cfg);
  const prefix="FIXED_HOST_POLICY", initial:ChatMessage={role:"user",content:"fixture"};
  const pair=(id:string,name:string,content:string):ChatMessage[]=>[{role:"assistant",toolCalls:[{id,name,arguments:"{}"}]},{role:"tool",toolCallId:id,name,content}];
  const histories=[[initial],[initial,...pair("p","fixture_plugin","plugin-result")],[initial,...pair("p","fixture_plugin","plugin-result"),...pair("r","read_tool_result"," a".repeat(25100))]];
  const wire=(hist:ChatMessage[])=>JSON.parse(prepareModelCall(adapter,{model,...composePromptLayers({stablePrefix:prefix},hist),tools:[{name:"read_tool_result",description:"read",parameters:{type:"object"}}]},cfg,{providerId:adapter.id,model,transport:adapter.transport,framingVersion:"receipt-wire"},{persistDiagnostics:false}).serializedBody);
  const rows=histories.map(wire); const system=(w:any)=>explicitTransport==="responses"?w.instructions:explicitTransport==="anthropic"?w.system:explicitTransport==="google-genai"?w.systemInstruction:w.messages[0];
  for(const w of rows){expect(JSON.stringify(system(w))).toBe(JSON.stringify(system(rows[0])));expect(JSON.stringify(system(w))).toContain(prefix);expect(w.tools).toEqual(rows[0].tools);}
  const retired=wire([initial,...pair("o","invoke_skill","PRIVATE_RETIRED_MARKER")]);expect(JSON.stringify(retired)).not.toContain("PRIVATE_RETIRED_MARKER");expect(JSON.stringify(retired)).toContain("Historical output");
 });
 for(const [provider,explicitTransport,baseUrl,model] of routes)for(const n of [24999,25000,25001]){
  it(explicitTransport+" "+n,()=>{
   const cfg:VendorConfig={provider,explicitTransport,baseUrl,model,apiKey:"fixture",...(explicitTransport==="ollama-native"?{ollamaNative:{numCtx:4096}}:{})};
   const adapter=getAdapterForConfig(cfg);const google=explicitTransport==="google-genai";
   let reps=n;const visible=(s:string)=>google?JSON.stringify({output:s}):s;
   while(countLocalTokens(visible(" a".repeat(reps)))>n)reps--;
   const original=" a".repeat(reps);expect(countLocalTokens(visible(original))).toBe(n);
   const messages:ChatMessage[]=[{role:"system",content:"FIXED_HOST_RULE"},{role:"user",content:"fixture"},
    {role:"assistant",toolCalls:[{id:"call_p24",name:"read_tool_result",arguments:"{}"}]},{role:"tool",name:"read_tool_result",toolCallId:"call_p24",content:original}];
   const req={model,messages,tools:[{name:"read_tool_result",description:"local",parameters:{type:"object",properties:{}}}]};
   const prepared=prepareModelCall(adapter,req,cfg,{providerId:adapter.id,model,transport:adapter.transport,framingVersion:"p24-test"},{persistDiagnostics:false});
   const wire=JSON.parse(prepared.serializedBody);expect(prepared.serializedBody).toContain("FIXED_HOST_RULE");expect(wire.tools).toHaveLength(1);
   let result:string;
   if(google)result=JSON.stringify(wire.contents.flatMap((m:any)=>m.parts).find((p:any)=>p.functionResponse).functionResponse.response);
   else if(explicitTransport==="anthropic")result=wire.messages.flatMap((m:any)=>m.content).find((p:any)=>p.type==="tool_result").content;
   else if(explicitTransport==="responses")result=wire.input.find((i:any)=>i.type==="function_call_output").output;
   else result=wire.messages.find((m:any)=>m.role==="tool").content;
   expect(countLocalTokens(result)).toBeLessThanOrEqual(25000);expect(result===visible(original)).toBe(n<=25000);expect(messages[3].content).toBe(original);
  });
 }
});