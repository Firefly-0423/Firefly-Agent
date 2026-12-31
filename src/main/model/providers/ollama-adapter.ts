import { nativeContinuationAuthorized } from "./native-continuation";
import { projectReceiptRequest } from "../prompt/tool-receipt-budget";
import { randomUUID } from "node:crypto";
import { normalizeOllamaNativeOptions, resolveOllamaNativeEndpoint } from "../../../shared/api-endpoint";
import { getCustomEndpointMode } from "../../../shared/custom-endpoint-state";
import { authHeaderFor } from "./auth";
import type { ChatMessage, ChatRequest, ChatResponse, ChatVendorAdapter, HttpRequest, ProviderCapability, StreamEvent, TestConnectionResult, ToolCall, ToolExecutionResult, VendorConfig } from "./types";

const MAX_FRAME_CHARS = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_TOOL_CALLS = 128;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const invalid = (code: string): never => { throw new Error(code); };

export async function* readOllamaNdjson(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<unknown> {
  signal?.throwIfAborted();
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", total = 0;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  const readLine = (line: string): unknown => {
    if (line.length > MAX_FRAME_CHARS) invalid("OLLAMA_STREAM_LIMIT");
    try { return JSON.parse(line); } catch { return invalid("OLLAMA_INVALID_NDJSON"); }
  };
  signal?.addEventListener("abort", cancel, { once:true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_TOTAL_BYTES) invalid("OLLAMA_STREAM_LIMIT");
      pending += decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0,newline);
        pending = pending.slice(newline+1);
        if (line.trim()) yield readLine(line);
      }
      if (pending.length > MAX_FRAME_CHARS) invalid("OLLAMA_STREAM_LIMIT");
    }
    pending += decoder.decode();
    if (pending.trim()) yield readLine(pending);
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
function frame(raw: unknown) {
  if (!obj(raw)) return invalid("OLLAMA_INVALID_FRAME");
  if ("error" in raw) return invalid("OLLAMA_PROVIDER_ERROR");
  if (typeof raw.done !== "boolean") return invalid("OLLAMA_INVALID_FRAME");
  const message = raw.message;
  if (message !== undefined && (!obj(message) || (message.role !== undefined && message.role !== "assistant"))) return invalid("OLLAMA_INVALID_FRAME");
  const text = message?.content, thought = message?.thinking, calls = message?.tool_calls;
  if ((text !== undefined && typeof text !== "string") || (thought !== undefined && typeof thought !== "string")
    || (calls !== undefined && (!Array.isArray(calls) || calls.length > MAX_TOOL_CALLS))) return invalid("OLLAMA_INVALID_FRAME");
  return { raw, done: raw.done, text: text ?? "", thought: thought ?? "", calls: calls ?? [] };
}
function addToolCalls(items: unknown[], calls: ToolCall[], indexes: Map<number, ToolCall>): void {
  for (const item of items) {
    const fn = obj(item) && obj(item.function) ? item.function : undefined;
    if (!fn || typeof fn.name !== "string" || !fn.name.trim() || !obj(fn.arguments)) invalid("OLLAMA_INVALID_TOOL");
    const valid = fn as {name:string;arguments:Record<string,unknown>;index?:unknown};
    const args = JSON.stringify(valid.arguments);
    const index = valid.index;
    if (index !== undefined && (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)) invalid("OLLAMA_INVALID_TOOL");
    const prior = typeof index === "number" ? indexes.get(index) : undefined;
    if (prior) {
      if (prior.name !== valid.name || prior.arguments !== args) invalid("OLLAMA_INVALID_TOOL");
      continue;
    }
    if (calls.length >= MAX_TOOL_CALLS) invalid("OLLAMA_STREAM_LIMIT");
    const call = { id:randomUUID(), name:valid.name, arguments:args };
    if (typeof index === "number") indexes.set(index,call);
    calls.push(call);
  }
}
function response(raw: Record<string,unknown>, text: string, thinking: string, calls: ToolCall[]): ChatResponse {
  if (calls.length && raw.done_reason !== "stop" && raw.done_reason !== "tool_calls") invalid("OLLAMA_INCOMPLETE_TOOL_RESPONSE");
  const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  return { raw, text, ...(thinking ? {thinking}:{}), toolCalls:calls,
    finishReason:raw.done_reason === "length" ? "length" : calls.length ? "tool_calls"
      : raw.done_reason === "stop" || raw.done_reason === undefined ? "stop" : "unknown",
    ...(count(raw.prompt_eval_count) && count(raw.eval_count) ? { usage: { input: raw.prompt_eval_count, output: raw.eval_count } } : {}),
    assistantMessage:{role:"assistant",content:text,...(thinking?{thinking}:{}),...(calls.length?{toolCalls:calls}:{})} };
}
export async function parseOllamaChatStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal,
  onText?: (delta:string)=>void, onThinking?: (delta:string)=>void): Promise<ChatResponse> {
  let text="", thinking="", terminal: Record<string,unknown> | undefined;
  const calls: ToolCall[]=[], indexes=new Map<number,ToolCall>();
  for await (const raw of readOllamaNdjson(body,signal)) {
    if (terminal) invalid("OLLAMA_AFTER_TERMINAL");
    const parsed=frame(raw);
    addToolCalls(parsed.calls,calls,indexes);
    if (parsed.thought) { thinking+=parsed.thought; onThinking?.(parsed.thought); }
    if (parsed.text) { text+=parsed.text; onText?.(parsed.text); }
    if (parsed.done) terminal=parsed.raw;
  }
  signal?.throwIfAborted();
  if (!terminal) return invalid("OLLAMA_STREAM_INCOMPLETE");
  return response(terminal,text,thinking,calls);
}

function messageFor(message: ChatMessage): Record<string,unknown> {
  const content = typeof message.content === "string" ? message.content : (message.content ?? [])
    .flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
  const wire: Record<string,unknown> = { role:message.role,content };
  const images = typeof message.content === "string" ? [] : (message.content ?? []).flatMap(block => {
    if (block.type === "text") return [];
    const matched=/^data:image\/(?:jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(block.image_url.url);
    if (!matched) return invalid("OLLAMA_UNSUPPORTED_IMAGE");
    return [matched[1]];
  });
  if (images.length) wire.images=images;
  if (message.role === "tool") {
    if (!message.name?.trim()) invalid("OLLAMA_INVALID_TOOL");
    wire.tool_name=message.name;
  }
  if (message.role === "assistant" && nativeContinuationAuthorized(message) && message.thinking) wire.thinking=message.thinking;
  if (message.role === "assistant" && message.toolCalls?.length) wire.tool_calls=message.toolCalls.map((call,index) => {
    let args: unknown; try { args=JSON.parse(call.arguments); } catch { invalid("OLLAMA_INVALID_TOOL"); }
    if (!obj(args) || !call.name.trim()) invalid("OLLAMA_INVALID_TOOL");
    return { type:"function",function:{index,name:call.name,arguments:args} };
  });
  return wire;
}
export class OllamaNativeAdapter implements ChatVendorAdapter {
  readonly transport = "ollama-native" as const;
  constructor(readonly id:string, readonly capability:ProviderCapability) {}
  buildNativeRequest(req:ChatRequest,cfg:VendorConfig):HttpRequest {
    req=projectReceiptRequest(req,"ollama-native");
    if (cfg.explicitTransport!=="ollama-native" || getCustomEndpointMode(cfg.provider)!=="local" || req.model!==cfg.model)
      invalid("OLLAMA_NATIVE_REQUIRES_SAVED_LOCAL_PROFILE");
    const nativeOptions=normalizeOllamaNativeOptions(cfg.ollamaNative);
    if (req.extraBody && Object.keys(req.extraBody).length || req.toolChoiceIntent) invalid("OLLAMA_UNSUPPORTED_REQUEST");
    const endpoint=resolveOllamaNativeEndpoint(cfg.baseUrl);
    const body: Record<string,unknown> = { model:req.model,messages:req.messages.map(messageFor),stream:req.stream ?? false };
    const options:Record<string,number>={};
    const add = (name:string,value:unknown,min:number,integer=false) => {
      if(value===undefined)return;
      if(typeof value!=="number" || !Number.isFinite(value) || value<min || integer&&!Number.isSafeInteger(value)) invalid("OLLAMA_INVALID_OPTIONS");
      options[name]=value as number;
    };
    add("num_ctx",nativeOptions?.numCtx,1,true); add("num_predict",req.maxTokens ?? 4096,1,true);
    add("temperature",req.temperature,0); add("top_p",req.topP,0);
    add("repeat_penalty",req.repetitionPenalty,0); add("frequency_penalty",req.frequencyPenalty,-2);
    if(Object.keys(options).length)body.options=options;
    if(nativeOptions?.keepAliveSeconds!==undefined) body.keep_alive=nativeOptions.keepAliveSeconds;
    if(req.tools?.length)body.tools=req.tools.map(tool=>({type:"function",function:tool}));
    const format=req.structuredOutput;
    if (format?.mode === "json_schema") {
      if (!obj(format.schema) || !Object.keys(format.schema).length) invalid("OLLAMA_UNSUPPORTED_REQUEST");
      body.format=format.schema;
    } else if(format?.mode==="json_object" || (format?.mode==="prompt_json"&&format.sendJsonObjectHint)) body.format="json";
    return {url:endpoint.url,method:"POST",headers:{"Content-Type":"application/json",...authHeaderFor(this.capability,cfg.apiKey,this.transport)},body:JSON.stringify(body)};
  }
  // The generic adapter interface still powers a handful of legacy raw-fetch paths.
  // Native local data may never enter those paths without the prepared Main boundary.
  buildRequest():never { return invalid("OLLAMA_NATIVE_REQUIRES_PREPARED_CALL"); }
  buildStreamRequest():never { return invalid("OLLAMA_NATIVE_REQUIRES_PREPARED_CALL"); }
  parseResponse(raw:unknown):ChatResponse {
    const parsed=frame(raw);
    if (!parsed.done) return invalid("OLLAMA_STREAM_INCOMPLETE");
    const calls:ToolCall[]=[];
    addToolCalls(parsed.calls,calls,new Map());
    return response(parsed.raw,parsed.text,parsed.thought,calls);
  }
  parseStreamEvent(event:StreamEvent):never {
    // Host runtime must use the stateful NDJSON decoder, never the generic SSE path.
    void event;
    return invalid("OLLAMA_NDJSON_REQUIRED");
  }
  appendToolResults(messages:ChatMessage[],results:ToolExecutionResult[]):ChatMessage[] {
    return [...messages,...results.map(({toolCall,output}):ChatMessage=>({ role:"tool",toolCallId:toolCall.id,name:toolCall.name,content:output }))];
  }
  async testConnection():Promise<TestConnectionResult>{
    return {ok:false,latency:0,error:"OLLAMA_NATIVE_REQUIRES_PREPARED_CALL"};
  }
}
