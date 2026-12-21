import {describe,it,expect} from "vitest";
import {CUSTOM_ENDPOINT_PROVIDERS} from "../../../shared/custom-endpoint-state";
import {getAdapterForConfig} from "./index";
import {prepareModelCall} from "./prepared-model-call";
import {bindSkillHintReceipt} from "../prompt/skill-result-hints";
import {composePromptLayers} from "../prompt/prompt-layers";
import {skillTokens,frameSkillText} from "../prompt/skill-budget";
import type {ChatMessage,VendorConfig} from "./types";
const routes=[
 ["openrouter","openai","https://openrouter.ai/api/v1","fixture"],
 ["chatgpt","responses","https://api.openai.com/v1","gpt-5.4"],
 ["claude","anthropic","https://api.anthropic.com/v1","claude-sonnet-4-6"],
 ["gemini-native","google-genai","https://generativelanguage.googleapis.com/v1beta","gemini-2.5-flash"],
 [CUSTOM_ENDPOINT_PROVIDERS.local,"ollama-native","http://127.0.0.1:11434","fixture"]
] as const;
describe("P24 actual prepared transport body (no network)",()=>{
 for(const [provider,explicitTransport,baseUrl,model] of routes)it(explicitTransport+" freezes near-full system and tool bytes across three real preparations as hint/receipt grows",()=>{
   const cfg:VendorConfig={provider,explicitTransport,baseUrl,model,apiKey:"fixture",...(explicitTransport==="ollama-native"?{ollamaNative:{numCtx:4096}}:{})};
   const adapter=getAdapterForConfig(cfg),cat=" c".repeat(24720),body=" b".repeat(140),base="FIXED_POLICY\n"+frameSkillText("catalog",cat)+"\n"+frameSkillText("body",body);
   const user:ChatMessage={role:"user",content:"fixture"};
   const toolCall=(id:string,name:string,output:string):ChatMessage[]=>[{role:"assistant",toolCalls:[{id,name,arguments:"{}"}]},{role:"tool",toolCallId:id,name,content:output}];
   const plugin=toolCall("p","plugin_fixture__show",'{"outcome":"success","output":"ok"}');
   bindSkillHintReceipt(plugin[1],()=>Array.from({length:32},(_,i)=>"long-synthetic-skill-identifier-"+i));
   const page=()=>JSON.stringify({tool:"load_artifact",outcome:"success",sourceBudgetClass:"skill",contentTrust:"untrusted_tool_result",artifactRef:"artifact://v1/"+"a".repeat(64),content:"猫💡".repeat(300),byteOffset:0,nextByteOffset:null,totalBytes:2100});
   const wire=(hist:ChatMessage[])=>JSON.parse(prepareModelCall(adapter,{model,...composePromptLayers({stablePrefix:base},[user,...hist]),tools:[{name:"load_artifact",description:"page",parameters:{type:"object"}}]},cfg,{providerId:adapter.id,model,transport:adapter.transport,framingVersion:"p24-epoch"},{persistDiagnostics:false}).serializedBody);
   const rows=[wire([]),wire(plugin),wire([...toolCall("a","load_artifact",page()),...plugin])];
   const system=(w:any)=>explicitTransport==="responses"?w.instructions:explicitTransport==="anthropic"?w.system:explicitTransport==="google-genai"?w.systemInstruction:w.messages[0];
   for(const w of rows){expect(JSON.stringify(system(w))).toBe(JSON.stringify(system(rows[0])));expect(w.tools).toEqual(rows[0].tools);}
   const all=(v:unknown):string[]=>typeof v==="string"?[v]:!v||typeof v!=="object"?[]:Object.values(v).flatMap(all);
   for(const w of rows){
    const texts=all(w);const dynamic=texts.find(t=>t.startsWith("<runtime_context>"));const hint=dynamic?.slice("<runtime_context>\n".length,-"\n</runtime_context>".length)??"";
    const pageText=explicitTransport==="google-genai"?w.contents.flatMap((m:any)=>m.parts).map((p:any)=>p.functionResponse).filter(Boolean).find((resp:any)=>resp.name==="load_artifact")?.response:texts.find(v=>v.startsWith('{"tool":"load_artifact"'));
    const actual=skillTokens(cat)+skillTokens(body)+skillTokens(hint)+(pageText?skillTokens(typeof pageText==="string"?pageText:JSON.stringify(pageText)):0);
    expect(actual).toBeLessThanOrEqual(25000);
   }
   expect(()=>wire(Array.from({length:7},(_,i)=>toolCall("page"+i,"load_artifact",page())).flat())).toThrow();
 });

 for(const [provider,explicitTransport,baseUrl,model] of routes)it(explicitTransport+" charges the final three-tier projection with retained duplicate bodies and an unchanged tool epoch",()=>{
   const cfg:VendorConfig={provider,explicitTransport,baseUrl,model,apiKey:"fixture",...(explicitTransport==="ollama-native"?{ollamaNative:{numCtx:4096}}:{})};
   const adapter=getAdapterForConfig(cfg),core="FIXED_HOST_RED_POLICY",catalog="CAT:"+(" c".repeat(1000)),body="BODY:"+(" b".repeat(6500)),ref="REF:"+(" r".repeat(24500));
   const call={id:"call_p24",name:"read_skill_reference",arguments:'{"skill_id":"fixture","ref":"a.md"}'};
   const history:ChatMessage[]=[{role:"user",content:"owner"},{role:"assistant",toolCalls:[call]},{role:"tool",name:call.name,toolCallId:call.id,content:ref}];
   const stable=core+"\n"+frameSkillText("catalog",catalog), dyn=[frameSkillText("body",body),frameSkillText("body",body)].join("\n\n");
   const req={model,...composePromptLayers({stablePrefix:stable,runtimeContext:dyn},history),tools:[{name:call.name,description:"x",parameters:{type:"object",properties:{}}}]};
   const prepare=()=>prepareModelCall(adapter,req,cfg,{providerId:adapter.id,model,transport:adapter.transport,framingVersion:"p24-test"},{persistDiagnostics:false}).serializedBody;
   const serialized=prepare();expect(serialized).toBe(prepare());expect(serialized).not.toContain("[firefly.skill.v1:");
   const wire=JSON.parse(serialized);expect(wire.tools).toHaveLength(1);expect(serialized).toContain(core);
   const strings=(x:unknown):string[]=>typeof x==="string"?[x]:!x||typeof x!=="object"?[]:Object.values(x).flatMap(strings);
   const all=strings(wire);const catalogRows=all.filter(v=>v.includes("CAT:")).flatMap(v=>v.split("\n").filter(line=>line.startsWith("CAT:")));
   const bodyRows=all.filter(v=>v.includes("BODY:")).flatMap(v=>v.split("\n").filter(line=>line.startsWith("BODY:")));
   expect(catalogRows).toEqual([catalog]);expect(bodyRows).toEqual([body,body]);
   const result=all.find(v=>v.startsWith("REF:"))!;expect(result).toContain("[skill tail omitted]");
   const refTokens=skillTokens(explicitTransport==="google-genai"?JSON.stringify({output:result}):result);
   expect(catalogRows.reduce((n,t)=>n+skillTokens(t),0)+bodyRows.reduce((n,t)=>n+skillTokens(t),0)+refTokens).toBeLessThanOrEqual(25000);
   expect(history[2].content).toBe(ref);
 });

 for(const [provider,explicitTransport,baseUrl,model] of routes)for(const n of [24999,25000,25001]){
  it(explicitTransport+" "+n,()=>{
   const cfg:VendorConfig={provider,explicitTransport,baseUrl,model,apiKey:"fixture",...(explicitTransport==="ollama-native"?{ollamaNative:{numCtx:4096}}:{})};
   const adapter=getAdapterForConfig(cfg);const google=explicitTransport==="google-genai";
   let reps=n;const visible=(s:string)=>google?JSON.stringify({output:s}):s;
   while(skillTokens(visible(" a".repeat(reps)))>n)reps--;
   const original=" a".repeat(reps);expect(skillTokens(visible(original))).toBe(n);
   const messages:ChatMessage[]=[{role:"system",content:"FIXED_HOST_RULE"},{role:"user",content:"fixture"},
    {role:"assistant",toolCalls:[{id:"call_p24",name:"invoke_skill",arguments:"{}"}]},{role:"tool",name:"invoke_skill",toolCallId:"call_p24",content:original}];
   const req={model,messages,tools:[{name:"invoke_skill",description:"local",parameters:{type:"object",properties:{}}}]};
   const prepared=prepareModelCall(adapter,req,cfg,{providerId:adapter.id,model,transport:adapter.transport,framingVersion:"p24-test"},{persistDiagnostics:false});
   const wire=JSON.parse(prepared.serializedBody);expect(prepared.serializedBody).toContain("FIXED_HOST_RULE");expect(wire.tools).toHaveLength(1);
   let result:string;
   if(google)result=JSON.stringify(wire.contents.flatMap((m:any)=>m.parts).find((p:any)=>p.functionResponse).functionResponse.response);
   else if(explicitTransport==="anthropic")result=wire.messages.flatMap((m:any)=>m.content).find((p:any)=>p.type==="tool_result").content;
   else if(explicitTransport==="responses")result=wire.input.find((i:any)=>i.type==="function_call_output").output;
   else result=wire.messages.find((m:any)=>m.role==="tool").content;
   expect(skillTokens(result)).toBeLessThanOrEqual(25000);expect(result===visible(original)).toBe(n<=25000);expect(messages[3].content).toBe(original);
  });
 }
});