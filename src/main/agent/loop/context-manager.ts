import { recordLlmSpan } from "../../base/telemetry";
import type { ChatVendorAdapter, ChatMessage, ChatRequest, OpenAIContentBlock } from "../../model/providers/types";
import type { RunModelSettings, RunEvent } from "./run-ports";
import { recordRequest, recordUsage } from "../../base/storage/token-usage-store";
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from "../../../shared/context-window";
import { resolveContextPolicy } from "../../../shared/context-policy";
import { retentionBoundary } from "../../model/context/compaction-strategy";
import { ContextError } from "../../model/context/context-contracts";
import { emitPreCompact, emitPostCompact, type RunLifecycleHooks } from "./lifecycle-hooks";

const summaryInstruction = [
  "你正在帮\"流萤\"整理对话记忆。请把下面这段较早的对话历史总结成一段简洁的摘要，供后续回复参考。",
  "",
  "要求：",
  "1. 保留用户的核心目标、当前任务、未完成的待办事项。",
  "2. 保留用户明确表达过的偏好、禁忌、格式要求。",
  "3. 保留已确认的事实和数据（如路径、文件名、参数值）。",
  "4. 删除具体的寒暄、重复确认、过渡性语句。",
  "5. 如果对话中包含代码/命令，只保留最终生效的版本和用途说明，不保留中间试错。",
  "6. 摘要控制在 400~600 字以内，用中文输出。",
  "",
  "对话历史：",
  "{history}",
  "",
  "请直接输出摘要内容，不要加任何前缀说明。",
].join("\n");
export const DEFAULT_IMAGE_TOKEN_ESTIMATE = 4096;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const counts = { wide: 0, narrow: 0 };
  for (const character of text) {
    if (character.charCodeAt(0) > 127) counts.wide += 1;
    else counts.narrow += 1;
  }
  return Math.ceil(counts.wide / 1.5 + counts.narrow / 4);
}

export function estimateMessageContentTokens(content: string | OpenAIContentBlock[]): number {
  if (typeof content === "string") return estimateTokens(content);
  let tokens = 0;
  for (const piece of content) tokens += piece.type === "text" ? estimateTokens(piece.text) : DEFAULT_IMAGE_TOKEN_ESTIMATE;
  return tokens;
}

export function estimateMessageTokens(messages: ChatMessage[]): number {
  return messages.reduce((tokens, message) => {
    const raw = message.rawAssistant;
    // Responses replays the entire native window in place of the empty assistant content.
    if (message.role === "assistant" && raw && typeof raw === "object" &&
        "kind" in raw && raw.kind === "responses-compaction-v1" && "items" in raw && Array.isArray(raw.items)) {
      return tokens + estimateTokens(JSON.stringify(raw.items)) + 4;
    }
    return tokens + estimateMessageContentTokens(message.content ?? "") + (message.toolCalls?.length ? estimateTokens(JSON.stringify(message.toolCalls)) : 0) + 4;
  }, 0);
}

function renderHistory(history: ChatMessage[]): string {
  return history.map((message) => {
    let speaker: string = message.role;
    if (message.role === "user") speaker = "用户";
    else if (message.role === "assistant") speaker = "流萤";
    const body = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    return `--- ${speaker} ---\n${body}`;
  }).join("\n\n");
}

export interface CompressOptions {
  summarize?: (earlier: ChatMessage[], onSend: () => void) => Promise<string>;
  compactNative?: (history: ChatMessage[], onSend: () => void) => Promise<ChatMessage[]>;
  targetCompactWindowTokens?: number;
  lifecycleHooks?: RunLifecycleHooks;
  runId?: string;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  mode?: string;
  systemContent: string;
  settings: RunModelSettings;
  adapter: ChatVendorAdapter;
  messages: ChatMessage[];
}

export async function compressConversation(options: CompressOptions): Promise<ChatMessage[]> {
  const { messages: history, adapter: vendor, settings: config, systemContent: prefix, mode = "work", onEvent: notify, signal: cancellation } = options;
  const policy=resolveContextPolicy({modelPhysicalWindow:config.contextWindowTokens??DEFAULT_CONTEXT_WINDOW_TOKENS,
    reservedOutputTokens:config.explicitTransport==="anthropic"?32768:8192,runOverrideTokens:options.targetCompactWindowTokens,
    profileTargetCompactTokens:config.profileTargetCompactTokens,globalTargetCompactTokens:config.globalTargetCompactTokens});
  const count = (messages: ChatMessage[]) => estimateTokens(prefix) + estimateMessageTokens(messages);
  const requireFits=(messages:ChatMessage[])=>{
    if(count(messages)>policy.hardUsableInputTokens)throw new ContextError("MEMORY_CONTEXT_BUDGET_EXCEEDED");
    return messages;
  };
  const before=count(history);
  if(before<policy.softCompactTriggerTokens)return requireFits(history);
  const systemMessages=history.filter(message=>message.role==="system");
  const turns=history.filter(message=>message.role!=="system");
  const boundary=retentionBoundary(turns,mode);
  if(boundary===0)return requireFits(history);
  const earlier=turns.slice(0,boundary),tail=turns.slice(boundary);
  const event={runId:options.runId??"chat",reason:"auto" as const,beforeTokens:before,
    softCompactTriggerTokens:policy.softCompactTriggerTokens,hardUsableInputTokens:policy.hardUsableInputTokens};
  let started=false;
  const onSend=()=>{if(!started){started=true;emitPreCompact(options.lifecycleHooks,event);notify?.({type:"compressing_context"});}};
  let candidate=history,outcome:"success"|"no-benefit"|"failed"|"cancelled"="no-benefit",after=before;
  try{
    cancellation?.throwIfAborted();
    if(options.compactNative){
      candidate=[...systemMessages,...await options.compactNative(turns,onSend)];
    }else{
      const digest=await (options.summarize?options.summarize(earlier,onSend):callSummarizeModel(earlier,vendor,config,cancellation,onSend));
      if(digest.trim())candidate=[...systemMessages,{role:"assistant",content:"[earlier dialogue summary] "+digest},...tail];
    }
    cancellation?.throwIfAborted();
    after=count(candidate);
    if(after<before&&(after<policy.softCompactTriggerTokens||before-after>=Math.max(1024,Math.floor(before*.05))))outcome="success";
    else candidate=history;
  }catch(error){
    outcome=cancellation?.aborted?"cancelled":"failed";
    if(cancellation?.aborted)throw error;
    candidate=history;
  }finally{
    if(started)emitPostCompact(options.lifecycleHooks,{...event,afterTokens:after,outcome,
      misses:outcome==="failed"||outcome==="no-benefit"?1:0,tripped:false});
  }
  return requireFits(candidate);
}

export async function callSummarizeModel(messages: ChatMessage[], adapter: ChatVendorAdapter, settings: RunModelSettings, signal?: AbortSignal, onSend?: () => void): Promise<string> {
  const instruction = summaryInstruction.replace("{history}", renderHistory(messages));
  const envelope: ChatRequest = {
    model: settings.model,
    messages: [{ role: "system", content: instruction }, { role: "user", content: "请总结上面的对话历史。" }],
    stream: false,
  };
  const vendor = {
    provider: settings.provider, baseUrl: settings.baseUrl, model: settings.model, apiKey: settings.apiKey,
    explicitTransport: settings.explicitTransport, reasoning: settings.reasoning,
  };
  const hinted = adapter.applyCacheHints?.(envelope, vendor) ?? envelope;
  const transport = adapter.buildRequest(hinted, settings);
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  let startedAtMs: number | undefined;
  let usage: ReturnType<ChatVendorAdapter["parseResponse"]>["usage"];
  let status: "error" | "ok" | "cancelled" = "error";
  try {
    signal?.throwIfAborted();
    onSend?.();
    signal?.throwIfAborted();
    startedAtMs = Date.now();
    const reply = await fetch(transport.url, { method: "POST", headers: transport.headers, body: transport.body, signal: cancellation.signal, redirect: "error" });
    if (!reply.ok) {
      const detail = await reply.text().catch(() => "");
      throw new Error(`压缩请求失败：HTTP ${reply.status}${detail ? ` - ${detail.slice(0, 200)}` : ""}`);
    }
    const completion = adapter.parseResponse(await reply.json(), vendor);
    usage = completion.usage;
    if (completion.safety?.blockReason) throw new Error("E_MODEL_SAFETY_BLOCKED");
    recordRequest(settings.model);
    if (completion.usage) {
      const usage = completion.usage;
      recordUsage(usage.input, usage.output, 1, usage.cachedInput, settings.model, usage.cacheCreation);
    }
    const text = completion.text.trim();
    if (text) status = "ok";
    return text;
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (startedAtMs !== undefined) recordLlmSpan({
      kind: "compaction", operationName: "compaction", primitive: "compaction", name: "compaction.summarizer",
      model: settings.model, providerName: settings.provider, rates: settings.meterRates, usage,
      cacheAccounting: adapter.transport === "anthropic" ? "separate" : "included",
      startedAtMs, durationMs: Math.max(0, Date.now() - startedAtMs),
      status: cancellation.signal.aborted ? "cancelled" : status,
    });
  }
}
