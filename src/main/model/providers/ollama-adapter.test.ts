import { describe, expect, it } from "vitest";
import { OllamaNativeAdapter, parseOllamaChatStream } from "./ollama-adapter";
import type { ProviderCapability, VendorConfig } from "./types";
const capability = { id:"ollama", displayName:"Ollama", authStyle:"bearer" } as ProviderCapability;
const config = { provider:"自定义端点（本地）", explicitTransport:"ollama-native", model:"fixture", baseUrl:"http://127.0.0.1:11434", apiKey:"",
  ollamaNative:{numCtx:4096,keepAliveSeconds:0} } as VendorConfig;
function ndjson(...parts: string[]) {
  return new ReadableStream<Uint8Array>({start(c){ for(const part of parts)c.enqueue(new TextEncoder().encode(part)); c.close(); }});
}
const tool = {type:"function",function:{name:"look",arguments:{key:"value"},index:0}};
describe("native Ollama",()=>{
  it("serializes native options and exact named tool result",()=>{
    const adapter = new OllamaNativeAdapter("ollama",capability);
    const call = {id:"call-old",name:"look",arguments:'{"key":"value"}'};
    const messages = adapter.appendToolResults([{role:"assistant",toolCalls:[call]}],[{toolCall:call,output:"result"}]);
    expect(()=>adapter.buildRequest()).toThrow("OLLAMA_NATIVE_REQUIRES_PREPARED_CALL");
    const request = adapter.buildNativeRequest({model:config.model,messages,stream:true},config);
    expect(request.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(JSON.parse(request.body)).toMatchObject({stream:true,options:{num_ctx:4096},keep_alive:0,
      messages:[{role:"assistant",tool_calls:[tool]},{role:"tool",tool_name:"look",content:"result"}]});
  });
  it("streams thinking and text with one completed tool identity per response",async()=>{
    const frames = [{done:false,message:{role:"assistant",thinking:"thinking",tool_calls:[tool]}},
      {done:false,message:{role:"assistant",content:"ok"}},
      {done:true,done_reason:"stop",prompt_eval_count:10,eval_count:2,message:{role:"assistant",tool_calls:[tool]}}];
    const body=frames.map(f=>JSON.stringify(f)).join("\n");
    const text:string[]=[],thinking:string[]=[];
    const parsed=await parseOllamaChatStream(ndjson(body.slice(0,19),body.slice(19)),undefined,x=>text.push(x),x=>thinking.push(x));
    expect(text).toEqual(["ok"]);expect(thinking).toEqual(["thinking"]);
    expect(parsed.usage).toEqual({input:10,output:2});expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await parseOllamaChatStream(ndjson(body))).toolCalls[0].id).not.toBe(parsed.toolCalls[0].id);
  });
  it("cancels an idle NDJSON reader without waiting for another frame",async()=>{
    const controller=new AbortController();
    let cancelled=false;
    const stream=new ReadableStream<Uint8Array>({cancel(){cancelled=true;}});
    const pending=parseOllamaChatStream(stream,controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({name:"AbortError"});
    expect(cancelled).toBe(true);
  });
  it("rejects missing done, malformed args and provider errors without replay",async()=>{
    await expect(parseOllamaChatStream(ndjson('{"done":false}'))).rejects.toThrow("OLLAMA_STREAM_INCOMPLETE");
    await expect(parseOllamaChatStream(ndjson('{"error":"secret"}'))).rejects.toThrow("OLLAMA_PROVIDER_ERROR");
    await expect(parseOllamaChatStream(ndjson('{"done":true,"message":{"tool_calls":[{"function":{"name":"look","arguments":"stale"}}]}}'))).rejects.toThrow("OLLAMA_INVALID_TOOL");
  });
});
