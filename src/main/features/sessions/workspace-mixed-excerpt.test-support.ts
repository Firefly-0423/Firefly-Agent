/** SOURCE-ONLY test fixture draft. No production adapter changes and never use a real API key.
 * Integrate with exact W1 Owner/SQLite/AgentLoop fixture; do not execute standalone. */
import {createHash} from "node:crypto";
import type {ServerResponse} from "node:http";
export type Lane="openai"|"responses"|"anthropic"|"google-genai";
export type FixtureCall={id:string;name:"search_text"|"search_code"|"read_file";arguments:string};
export const neutral="[RETRIEVAL_RESULT_UNAVAILABLE: Re-run the source tool under current authorization.]";
export const wholePrefix="Observed during this search; not a live filesystem assertion. ";
export function laneConfig(lane:Lane,loopback:string){
  // Google is intentionally not redirected at the product endpoint declaration.
  return {provider:lane==="google-genai"?"Gemini（Google）":lane==="anthropic"?"Claude":lane==="responses"?"ChatGPT":"Offline W1 OpenAI-compatible",baseUrl:lane==="google-genai"?"https://generativelanguage.googleapis.com/v1beta":loopback,
    explicitTransport:lane,model:lane==="google-genai"?"gemini-fixture":"offline-fixture",apiKey:"synthetic-only",contextWindowTokens:128000};
}
export function respond(res:ServerResponse,lane:Lane,call:FixtureCall|undefined,status=200){
  if(status!==200){res.writeHead(status,{"content-type":"application/json","retry-after":"0"});res.end(JSON.stringify({error:{message:"synthetic reject"}}));return;}
  const final="synthetic W1 complete",usage={input_tokens:12,output_tokens:3};
  let frames:unknown[];
  if(lane==="openai"){
    const message=call?{role:"assistant",tool_calls:[{index:0,id:call.id,type:"function",function:{name:call.name,arguments:call.arguments}}]}:{role:"assistant",content:final};
    frames=[{choices:[{index:0,delta:message,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:call?"tool_calls":"stop"}]}];
  }else if(lane==="responses"){
    const item=call?{type:"function_call",id:"fc_"+call.id,call_id:call.id,name:call.name,arguments:call.arguments}:{type:"message",id:"m_fixture",role:"assistant",content:[{type:"output_text",text:final}]};
    frames=call?[{type:"response.output_item.added",output_index:0,item:{...item,arguments:""}},{type:"response.function_call_arguments.delta",output_index:0,delta:call.arguments},{type:"response.function_call_arguments.done",output_index:0,arguments:call.arguments},{type:"response.completed",response:{status:"completed",output:[item],usage}}]:[{type:"response.output_text.delta",delta:final},{type:"response.completed",response:{status:"completed",output:[item],usage}}];
  }else if(lane==="anthropic"){
    frames=[{type:"message_start",message:{id:"m_fixture",type:"message",role:"assistant",content:[],model:"offline-fixture",stop_reason:null,stop_sequence:null,usage:{input_tokens:12,output_tokens:0}}},
      {type:"content_block_start",index:0,content_block:call?{type:"tool_use",id:call.id,name:call.name,input:{}}:{type:"text",text:""}},
      {type:"content_block_delta",index:0,delta:call?{type:"input_json_delta",partial_json:call.arguments}:{type:"text_delta",text:final}},
      {type:"content_block_stop",index:0},{type:"message_delta",delta:{stop_reason:call?"tool_use":"end_turn",stop_sequence:null},usage:{output_tokens:3}},{type:"message_stop"}];
  }else{
    const parts=call?[{functionCall:{id:call.id,name:call.name,args:JSON.parse(call.arguments)},thoughtSignature:"synthetic-w1-native-envelope"}]:[{text:final}];
    frames=[{candidates:[{index:0,content:{role:"model",parts},finishReason:"STOP"}]},{usageMetadata:{promptTokenCount:12,candidatesTokenCount:3}}];
  }
  const body=frames.map(event=>`${lane==="anthropic"?`event: ${(event as {type:string}).type}\n`: ""}data: ${JSON.stringify(event)}\n\n`).join("")+(lane==="openai"?"data: [DONE]\n\n":"");
  res.writeHead(200,{"content-type":"text/event-stream"});res.end(body);
}
export type ToolRow={id:string|undefined;name?:string;text:string};
const array=(v:any):any[]=>Array.isArray(v)?v:[];
function content(v:any):string{
  if(typeof v==="string")return v;
  if(Array.isArray(v)&&v.length===1&&v[0]?.type==="text"&&typeof v[0].text==="string")return v[0].text;
  throw Error("unknown actual tool-result representation");
}
export function extractRows(lane:Lane,wire:string):ToolRow[]{
  const body=JSON.parse(wire);
  if(lane==="openai")return array(body.messages).filter(m=>m.role==="tool").map(m=>({id:m.tool_call_id,text:content(m.content)}));
  if(lane==="responses")return array(body.input).filter(m=>m.type==="function_call_output").map(m=>({id:m.call_id,text:content(m.output)}));
  if(lane==="anthropic")return array(body.messages).flatMap(m=>array(m.content)).filter(p=>p.type==="tool_result").map(p=>({id:p.tool_use_id,text:content(p.content)}));
  return array(body.contents).flatMap(m=>array(m.parts)).filter(p=>p.functionResponse).map(p=>{
    const result=p.functionResponse;
    if(typeof result.response?.output!=="string"||Object.keys(result.response).length!==1)throw Error("unclassified Google functionResponse output");
    return {id:result.id,name:result.name,text:result.response.output};
  });
}
export function digest(body:Uint8Array|string){return createHash("sha256").update(body).digest("hex");}
export function guardedFetch(real:typeof fetch,lane:Lane,loopback:string,record:(entry:{url:string;method:string;sha:string;bytes:number;relayed:boolean})=>void):typeof fetch{
  const local=new URL(loopback);if(local.protocol!=="http:"||local.hostname!=="127.0.0.1")throw Error("invalid synthetic server");
  return async(input,init)=>{
    const request=new Request(input,init),url=new URL(request.url);
    if(request.method!=="POST"&&!(lane!=="google-genai"&&request.method==="GET"&&url.origin===local.origin&&url.pathname==="/api/ps"&&url.search===""))throw Error("fixture denies unexpected method");
    if(lane==="google-genai"){
      if(url.origin!=="https://generativelanguage.googleapis.com"||url.pathname!=="/v1beta/models/gemini-fixture:streamGenerateContent"||url.search!=="?alt=sse"||request.redirect!=="error")throw Error("native Google pin/request changed");
      const data=new Uint8Array(await request.clone().arrayBuffer());record({url:request.url,method:request.method,sha:digest(data),bytes:data.byteLength,relayed:true});
      // Never invoke the official endpoint. Only forward identical body bytes to the
      // controlled local HTTP server. No real credentials, DNS or TLS changes.
      return real(new URL("/google-fixture",local),{method:"POST",headers:{"content-type":"application/json"},body:data,signal:request.signal,redirect:"error"});
    }
    if(url.origin!==local.origin)throw Error("fixture denies non-loopback transport");
    const expectedModelPath=lane==="responses"?"/v1/responses":lane==="anthropic"?"/v1/messages":"/v1/chat/completions";
    if(url.pathname!==expectedModelPath&&!(url.search===""&&((url.pathname==="/api/show"&&request.method==="POST")||(url.pathname==="/api/ps"&&request.method==="GET"))))throw Error("fixture denies unknown local route");
    const data=new Uint8Array(await request.clone().arrayBuffer());record({url:request.url,method:request.method,sha:digest(data),bytes:data.byteLength,relayed:false});
    return real(request);
  };
}