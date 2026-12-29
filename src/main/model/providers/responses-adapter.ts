import { authorizeDetachedContinuations, nativeContinuationAuthorized } from "./native-continuation";
import { canUseOpaqueReceiptCompaction,projectReceiptRequest,sealEmptyReceiptWindow,receiptWindowClass } from "../prompt/tool-receipt-budget";
import { isOfficialOpenAIEndpoint, isNativeResponsesCompactionEndpoint } from "../../../shared/responses-native-options";
import { createHash } from "node:crypto";
import type {
  VendorConfig, ToolExecutionResult, ToolCall, TestConnectionResult, StreamEvent, StreamChunk,
  ProviderCapability, HttpRequest, ChatVendorAdapter, ChatResponse, ChatRequest, ChatMessage,
} from "./types";
import { toResponseInputItems } from "openai/lib/responses/ResponseInputItems";
import { authHeaderFor } from "./auth";
import { resolveReasoningCapability } from "../../../shared/reasoning";
import { applyReasoningPreference } from "./reasoning";
import { resolveConnectionTestTimeoutMs, formatConnectionTestTimeoutError } from "./connection-test-timeout";
import { resolveAutomaticToolChoicePolicy, resolveToolChoicePolicy } from "./tool-choice-policy";
import { getVendorRuntimeSettings } from "./runtime-settings";
import { resolveApiEndpoint } from "../../../shared/api-endpoint";
import { contextFail } from "../context/context-contracts";
import { currentTaskModelBudget, TASK_TOKEN_OUTPUT_UNVERIFIED } from "../context/task-model-budget";

type MessageItem = { content: Array<{ type: "output_text"; text: string } | { type: "refusal"; refusal: string }>; role: "assistant"; id: string; status?: string; type: "message" };
type CallItem = { arguments: string; name: string; call_id: string; id: string; type: "function_call" };
type ReasonItem = { encrypted_content?: string | null; content?: Array<{ type: string; text?: string }>;
  summary?: Array<{ type: string; text?: string }>; id: string; type: "reasoning" };
type OutputItem = MessageItem | CallItem | ReasonItem | { type: string; [key: string]: unknown };
type WireResponse = {
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
  error?: { message?: string } | null;
  incomplete_details?: { reason?: string } | null;
  status?: string;
  output?: OutputItem[];
};
export { isOfficialOpenAIEndpoint };
export function shouldIncludeEncryptedReasoning(cfg: VendorConfig, cap: ProviderCapability): boolean {
  return cap.responsesEncryptedReasoning === true && isOfficialOpenAIEndpoint(cfg.baseUrl);
}
function toUserContentBlocks(content: NonNullable<ChatMessage["content"]>): Array<{ type: string; text?: string; image_url?: string }> {
  return typeof content === "string" ? [{ type: "input_text", text: content }]
    : content.map((entry) => entry.type === "text" ? { type: "input_text", text: entry.text } : { type: "input_image", image_url: entry.image_url.url });
}
function convertItems(items: OutputItem[]): Array<Record<string, unknown>> {
  return toResponseInputItems(items as unknown as Parameters<typeof toResponseInputItems>[0]) as unknown as Array<Record<string, unknown>>;
}
function replayRawAssistant(items: OutputItem[]): Array<Record<string, unknown>> {
  try { return convertItems(items); }
  catch {
    const partial: Array<Record<string, unknown>> = [];
    for (const entry of items) {
      try { partial.push(...convertItems([entry])); } catch { /* 单条损坏时继续回放其余内容。 */ }
    }
    return partial;
  }
}
/**
 * 原文回放只对 Responses 自己的 output item 成立。异构块（例如 Anthropic 的
 * thinking / text / tool_use）被忽略后，如果回放会丢掉声明文本或让工具结果
 * 失去对应的 function_call，就整体放弃回放，交给 content + toolCalls 重建。
 */
function replayableOutputItems(message: ChatMessage, includeEncryptedReasoning: boolean): OutputItem[] | undefined {
  const raw = message.rawAssistant;
  if (!nativeContinuationAuthorized(message) || !Array.isArray(raw)) return undefined;
  const replayable: OutputItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const item = entry as OutputItem;
    if (item.type === "message") {
      const text = item as MessageItem;
      if (text.role !== "assistant" || !Array.isArray(text.content)) return undefined;
      replayable.push(item);
    } else if (item.type === "function_call") {
      const call = item as CallItem;
      if (typeof call.call_id !== "string" || typeof call.name !== "string" || typeof call.arguments !== "string") return undefined;
      replayable.push(item);
    } else if (item.type === "reasoning") {
      // 没有加密内容时无法回放，但它是本接口格式，不能据此判定历史异构。
      if (includeEncryptedReasoning && typeof (item as ReasonItem).encrypted_content === "string") replayable.push(item);
    }
  }
  if (replayable.length === 0) return undefined;
  const replayedCalls = new Set(replayable.filter((item) => item.type === "function_call").map((item) => (item as CallItem).call_id));
  if ((message.toolCalls ?? []).some((call) => !replayedCalls.has(call.id))) return undefined;
  if (typeof message.content === "string" && message.content.length > 0 && !replayable.some((item) => item.type === "message"))
    return undefined;
  return replayable;
}
function toWireInput(messages: ChatMessage[], includeEncryptedReasoning: boolean, scope: string): {
  instructions: string | undefined; input: Array<Record<string, unknown>>;
} {
  const rules: string[] = [];
  const items: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    const plain = () => typeof message.content === "string" ? message.content : "";
    switch (message.role) {
      case "system": {
        const text = plain();
        if (text) rules.push(text);
        break;
      }
      case "user": items.push({ role: "user", content: toUserContentBlocks(message.content ?? "") }); break;
      case "tool": items.push({ type: "function_call_output", call_id: message.toolCallId, output: plain() }); break;
      default: {
        const raw = message.rawAssistant;
        if (record(raw) && raw.kind === "responses-compaction-v1") {
          if (!includeEncryptedReasoning || raw.scope !== scope || !validCompactionItems(raw.items))
            throw new Error("RESPONSES_COMPACTION_WINDOW_MISMATCH");
          items.push(...raw.items);
          break;
        }
        const replayable = replayableOutputItems(message, includeEncryptedReasoning);
        if (replayable) {
          items.push(...replayRawAssistant(replayable));
          break;
        }
        const text = plain();
        if (text) items.push({ role: "assistant", content: [{ type: "input_text", text }] });
        for (const call of message.toolCalls ?? []) items.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments });
      }
    }
  }
  return { instructions: rules.length > 0 ? rules.join("\n\n") : undefined, input: items };
}
function toWireTools(specs?: ChatRequest["tools"]): Array<Record<string, unknown>> | undefined {
  return !specs || specs.length === 0 ? undefined : specs.map((spec) => ({
    type: "function", name: spec.name, description: spec.description, parameters: spec.parameters, strict: false,
  }));
}
function wireUsageToUnified(counts: NonNullable<WireResponse["usage"]>): NonNullable<StreamChunk["usage"]> {
  return { input: counts.input_tokens ?? 0, output: counts.output_tokens ?? 0,
    ...(typeof counts.input_tokens_details?.cached_tokens === "number" ? { cachedInput: counts.input_tokens_details.cached_tokens } : {}) };
}

type NativeCompactionWindow = { kind: "responses-compaction-v1"; scope: string; items: Record<string, unknown>[] };
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export function hasResponsesCompaction(messages: ChatMessage[]): boolean {
  return messages.some(({ rawAssistant }) => record(rawAssistant) && rawAssistant.kind === "responses-compaction-v1");
}
function validCompactionItems(items: unknown): items is NativeCompactionWindow["items"] {
  return Array.isArray(items) && items.every((item) => record(item) &&
    (typeof item.type === "string" || item.role === "user" || item.role === "assistant" || item.role === "developer" || item.role === "system") &&
    (item.type !== "compaction" || (typeof item.encrypted_content === "string" && item.encrypted_content.length > 0))) &&
    items.some((item) => item.type === "compaction");
}
function scopeFor(cfg: VendorConfig): string {
  return createHash("sha256").update(JSON.stringify([cfg.provider, cfg.profileId ?? null, resolveApiEndpoint(cfg.baseUrl, "responses").url, cfg.model])).digest("hex");
}
export function supportsNativeResponsesCompaction(adapter: ChatVendorAdapter, cfg: VendorConfig): boolean {
  return cfg.responsesNativeCompaction === true && adapter.capability.responsesEncryptedReasoning === true &&
    isNativeResponsesCompactionEndpoint(adapter.transport, cfg.baseUrl, cfg.model);
}
export async function compactResponsesHistory(adapter: ChatVendorAdapter, cfg: VendorConfig, request: ChatRequest,
  signal?: AbortSignal, guardSend?: (send: () => Promise<Response>, attempt: number) => Promise<Response>,
  admit?: (body: string) => void,
  onUsage?: (usage?: ChatResponse["usage"]) => void, verifyContinuation?: (message:ChatMessage)=>boolean): Promise<ChatMessage[]> {
  // /compact cannot enforce a provider output cap. Do not silently spend
  // from an admitted Work/Code task or use a different provider for it.
  if (currentTaskModelBudget()) contextFail(TASK_TOKEN_OUTPUT_UNVERIFIED);
  if (!supportsNativeResponsesCompaction(adapter, cfg) || request.model !== cfg.model)
    throw new Error("RESPONSES_COMPACTION_UNSUPPORTED");
  const endpoint = new URL(resolveApiEndpoint(cfg.baseUrl, "responses").url);
  endpoint.pathname += "/compact";
  if(!canUseOpaqueReceiptCompaction(request))throw Error("E_RECEIPT_BUDGET_UNPROVABLE");
  const receiptSource=receiptWindowClass(request);
  const history=structuredClone(request.messages);
  authorizeDetachedContinuations(history, verifyContinuation);
  const { input, instructions } = toWireInput(history, true, scopeFor(cfg));
  signal?.throwIfAborted();
  const url = endpoint.toString();
  const body = JSON.stringify({ model: request.model, input, instructions });
  admit?.(body);
  const outgoing: RequestInit = { method: "POST", redirect: "error", signal,
    headers: { "Content-Type": "application/json", ...authHeaderFor(adapter.capability, cfg.apiKey, "responses") }, body };
  let sent = false;
  const send = () => {
    signal?.throwIfAborted();
    if (sent) throw new Error("RESPONSES_COMPACTION_ALREADY_SENT");
    sent = true;
    return fetch(url, outgoing);
  };
  const response = await (guardSend ? guardSend(send, 0) : send());
  if (!sent) throw new Error("RESPONSES_COMPACTION_NOT_SENT");
  if (!response.ok) throw new Error("RESPONSES_COMPACTION_HTTP_" + response.status);
  const decoded: unknown = await response.json().catch(() => undefined);
  signal?.throwIfAborted();
  if (!record(decoded) || !validCompactionItems(decoded.output)) throw new Error("RESPONSES_COMPACTION_INVALID_WINDOW");
  const rawUsage = record(decoded.usage) ? decoded.usage : undefined;
  const inputTokens = rawUsage && typeof rawUsage.input_tokens === "number" && Number.isSafeInteger(rawUsage.input_tokens) && rawUsage.input_tokens >= 0 ? rawUsage.input_tokens : undefined;
  const outputTokens = rawUsage && typeof rawUsage.output_tokens === "number" && Number.isSafeInteger(rawUsage.output_tokens) && rawUsage.output_tokens >= 0 ? rawUsage.output_tokens : undefined;
  if (inputTokens !== undefined && outputTokens !== undefined) {
    const details = rawUsage && record(rawUsage.input_tokens_details) ? rawUsage.input_tokens_details : undefined;
    const cachedInput = details && typeof details.cached_tokens === "number" && Number.isSafeInteger(details.cached_tokens) && details.cached_tokens >= 0 ? details.cached_tokens : undefined;
    onUsage?.({ input: inputTokens, output: outputTokens, ...(cachedInput !== undefined ? { cachedInput } : {}) });
  } else {
    onUsage?.(undefined);
  }
  const window: NativeCompactionWindow = { kind: "responses-compaction-v1", scope: scopeFor(cfg), items: decoded.output };
  return [{ role: "assistant", content: "", rawAssistant: receiptSource==="proved-empty"?sealEmptyReceiptWindow(window):window }];
}

export function responsesPromptCacheKey(cfg: VendorConfig, cap: ProviderCapability): string | undefined {
  if (!shouldIncludeEncryptedReasoning(cfg, cap) || !/^gpt-[456](?:[.\-]|$)/i.test(cfg.model)) return undefined;
  return "firefly-v1-" + createHash("sha256").update(cfg.model).digest("hex").slice(0, 32);
}
export class ResponsesAdapter implements ChatVendorAdapter {
  readonly transport = "responses" as const;
  constructor(public readonly id: string, public capability: ProviderCapability) {}
  buildRequest(req: ChatRequest, cfg: VendorConfig): HttpRequest {
    req=projectReceiptRequest(req,"responses");
    const encrypted = shouldIncludeEncryptedReasoning(cfg, this.capability);
    const converted = toWireInput(req.messages, encrypted, scopeFor(cfg));
    const payload: Record<string, unknown> = { model: req.model, input: converted.input, store: false, stream: req.stream ?? false };
    if (converted.instructions !== undefined) payload.instructions = converted.instructions;
    if (req.temperature !== undefined) payload.temperature = req.temperature;
    if (req.topP !== undefined) payload.top_p = req.topP;
    if (req.maxTokens !== undefined) payload.max_output_tokens = req.maxTokens;
    if (getVendorRuntimeSettings().disableMaxToken) payload.max_output_tokens = undefined;
    if (encrypted) payload.include = ["reasoning.encrypted_content"];
    const functions = toWireTools(req.tools);
    if (functions) {
      payload.tools = functions;
      if (req.toolChoiceIntent) {
        const selection = resolveToolChoicePolicy({
          providerId: this.capability.id, model: cfg.model, transport: this.transport,
          reasoning: cfg.reasoning ?? { mode: "auto" }, reasoningLevels: cfg.reasoningLevels,
          requestedToolName: req.toolChoiceIntent.toolName, supportedModes: this.capability.toolChoiceModes,
        });
        switch (selection.kind) {
          case "named": payload.tool_choice = { type: "function", name: selection.name }; break;
          case "required": payload.tool_choice = "required"; break;
          case "auto": payload.tool_choice = "auto"; break;
        }
      } else if (resolveAutomaticToolChoicePolicy({
        providerId: this.capability.id, model: cfg.model, transport: this.transport,
        reasoning: cfg.reasoning ?? { mode: "auto" }, reasoningLevels: cfg.reasoningLevels, supportedModes: this.capability.toolChoiceModes,
      }) === "auto") payload.tool_choice = "auto";
    }
    const rules = resolveReasoningCapability(this.capability.id, cfg.model, cfg.reasoningLevels, "openai-effort");
    // Adaptive-only models must normalize legacy extraBody thinking before Responses serialization.
    const adjusted = applyReasoningPreference({ ...payload, ...(rules.rejectsThinkingBudget ? req.extraBody : {}) }, cfg.reasoning ?? { mode: "auto" }, rules,
      { hasTools: Boolean(req.tools?.length), providerId: this.capability.id, model: cfg.model });
    const effort = adjusted.reasoning_effort;
    const thinking = adjusted.thinking as { type?: unknown } | undefined;
    const enabled = thinking?.type === "adaptive" || thinking?.type === "enabled";
    delete adjusted.reasoning_effort;
    delete adjusted.thinking;
    delete adjusted.enable_thinking;
    delete adjusted.output_config;
    const level = typeof effort === "string" ? effort : enabled ? "minimal" : undefined;
    if (level !== undefined) adjusted.reasoning = { effort: level };
    Object.assign(payload, adjusted);
    const format = req.structuredOutput;
    if (format?.mode === "json_schema") payload.text = {
      format: { type: "json_schema", name: format.name, strict: format.strict, schema: format.schema },
    };
    else if (format?.mode === "json_object" || format?.mode === "prompt_json" && format.sendJsonObjectHint) payload.text = { format: { type: "json_object" } };
    if (req.extraBody && !rules.rejectsThinkingBudget) Object.assign(payload, req.extraBody);
    const cacheKey = responsesPromptCacheKey(cfg, this.capability);
    if (cacheKey !== undefined) payload.prompt_cache_key = cacheKey;
    return { url: resolveApiEndpoint(cfg.baseUrl, "responses").url, method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaderFor(this.capability, cfg.apiKey, "responses") }, body: JSON.stringify(payload) };
  }
  buildStreamRequest(req: ChatRequest, cfg: VendorConfig): HttpRequest {
    return this.buildRequest({ ...req, stream: true }, cfg);
  }
  parseResponse(raw: unknown): ChatResponse {
    const response = (raw ?? {}) as WireResponse;
    const outputs = Array.isArray(response.output) ? response.output : [];
    let visible = "";
    let refused: string | undefined;
    const thoughts: string[] = [];
    const calls: ToolCall[] = [];
    for (const entry of outputs) {
      if (entry.type === "message") {
        for (const fragment of (entry as MessageItem).content ?? []) {
          if (fragment.type === "output_text") visible += fragment.text;
          else if (fragment.type === "refusal") refused = (refused ?? "") + fragment.refusal;
        }
      } else if (entry.type === "function_call") {
        const call = entry as CallItem;
        calls.push({ id: call.call_id, name: call.name, arguments: call.arguments });
      } else if (entry.type === "reasoning") {
        const thought = entry as ReasonItem;
        for (const fragment of thought.summary ?? []) if (typeof fragment.text === "string") thoughts.push(fragment.text);
        for (const fragment of thought.content ?? []) if (typeof fragment.text === "string") thoughts.push(fragment.text);
      }
    }
    const reasoning = thoughts.length > 0 ? thoughts.join("\n") : undefined;
    const assistant: ChatMessage = { role: "assistant", content: visible, ...(calls.length > 0 ? { toolCalls: calls } : {}),
      ...(reasoning ? { thinking: reasoning } : {}), rawAssistant: outputs };
    const ending = response.status === "incomplete" ? (response.incomplete_details?.reason === "max_output_tokens" ? "length" : "stop") : "stop";
    const counts = response.usage?.input_tokens !== undefined && response.usage.output_tokens !== undefined ? wireUsageToUnified(response.usage) : undefined;
    return { assistantMessage: assistant, text: visible, thinking: reasoning, refusal: refused, toolCalls: calls, finishReason: ending, raw, usage: counts };
  }
  parseStreamEvent(event: StreamEvent): StreamChunk | null {
    const source = event.data.trim();
    if (!source) return null;
    let decoded: { type?: string; delta?: string; response?: WireResponse; error?: { message?: string } };
    try { decoded = JSON.parse(source); } catch { return null; }
    const kind = decoded.type ?? event.eventType;
    if (kind === "response.output_text.delta") return typeof decoded.delta === "string" ? { deltaText: decoded.delta } : null;
    if (kind === "response.reasoning_summary_text.delta" || kind === "response.reasoning_text.delta") return typeof decoded.delta === "string" ? { deltaThinking: decoded.delta } : null;
    if (kind === "response.completed" || kind === "response.incomplete") return {
      done: true, finishReason: kind === "response.completed" ? "stop" : decoded.response?.incomplete_details?.reason === "max_output_tokens" ? "length" : "stop",
      ...(decoded.response?.usage ? { usage: wireUsageToUnified(decoded.response.usage) } : {}),
    };
    if (kind === "response.failed") return { error: decoded.response?.error?.message ?? "模型流式响应失败" };
    return kind === "error" ? { error: decoded.error?.message ?? "模型流式响应返回错误" } : null;
  }
  appendToolResults(messages: ChatMessage[], results: ToolExecutionResult[]): ChatMessage[] {
    const transcript = messages.slice();
    for (const completed of results) transcript.push({ role: "tool", toolCallId: completed.toolCall.id, name: completed.toolCall.name, content: completed.output });
    return transcript;
  }
  async testConnection(cfg: VendorConfig): Promise<TestConnectionResult> {
    const began = Date.now();
    const timeoutMs = resolveConnectionTestTimeoutMs(cfg);
    const cancellation = new AbortController();
    const alarm = setTimeout(() => cancellation.abort(), timeoutMs);
    try {
      const probe: ChatRequest = { model: cfg.model, messages: [{ role: "user", content: "ping，请只回复两个字符：ok" }], stream: false };
      const outgoing = this.buildRequest(probe, cfg);
      const response = await fetch(outgoing.url, { method: "POST", signal: cancellation.signal, headers: outgoing.headers, body: outgoing.body });
      const elapsed = Date.now() - began;
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        return { ok: false, latency: elapsed, error: `HTTP ${response.status} ${detail.slice(0, 200)}` };
      }
      const decoded = await response.json();
      const parsed = this.parseResponse(decoded);
      return { ok: true, latency: elapsed, sample: parsed.text.slice(0, 80) || "(空回复)" };
    } catch (failure) {
      const elapsed = Date.now() - began;
      if (cancellation.signal.aborted) {
        return { ok: false, latency: elapsed, error: formatConnectionTestTimeoutError(timeoutMs, cfg) };
      }
      return { ok: false, latency: elapsed, error: failure instanceof Error ? failure.message : String(failure) };
    } finally { clearTimeout(alarm); }
  }
}
