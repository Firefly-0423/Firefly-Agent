import { dispatchPreparedModelCall, prepareModelCall } from "../../model/providers/prepared-model-call";
import { requestProviderIdentity } from "../../model/providers/request-provider-identity";
import { liveDesktopObservation } from "../../model/prompt/desktop-observation";
import { getAdapterForConfig, streamChatWithSdk, resolveTransport } from "../../model/providers";
import { recordUsage, recordRequest, recordModelCall } from "../../base/storage/token-usage-store";
import type { VendorConfig, ToolSpec, ChatResponse, ChatRequest, ChatMessage } from "../../model/providers/types";
import { hasResponsesCompaction } from "../../model/providers/responses-adapter";
import { capTaskModelOutput, reserveTaskSerializedBody, settleTaskWire } from "../../model/providers/task-budget-wire";
import type { AgentLoopConfig } from "./types";
import type { MainMemoryRun } from "./run-ports";
import { AGENT_COMPACTION_PROMPT } from "./compaction";
import { isExplicitStreamUnsupported } from "../../model/providers/stream-support";
import { composePromptLayers, normalizeToolSpecsForCache, type PromptLayers } from "../../model/prompt/prompt-layers";

function resolveRequestMaxTokens(vendorConfig: VendorConfig): number | undefined {
  if (resolveTransport(vendorConfig) === "anthropic") return 32_768;
  return undefined;
}
export async function callLLM(vendorConfig: VendorConfig, promptLayers: PromptLayers,
  messages: ChatMessage[], tools: ToolSpec[], config: AgentLoopConfig, signal?: AbortSignal,
  onReasoningDelta?: (delta: string) => void, onTextDelta?: (delta: string) => void,
  memoryRun?: MainMemoryRun, transientArtifact = false, validateRetrieval?:()=>void): Promise<ChatResponse> {
  const adapter = getAdapterForConfig(vendorConfig);
  const hasNativeWindow = hasResponsesCompaction(messages);
  if (hasNativeWindow && adapter.transport !== "responses") throw new Error("RESPONSES_COMPACTION_WINDOW_MISMATCH");
  const composed = composePromptLayers(promptLayers, messages);
  const observation = liveDesktopObservation(composed.messages);
  const maximum = resolveRequestMaxTokens(vendorConfig);
  const initial: ChatRequest = { model: vendorConfig.model, messages: composed.messages,
    tools: normalizeToolSpecsForCache(tools), stream: true,
    ...(maximum !== undefined ? { maxTokens: maximum } : {}), promptLayers: composed.metadata };
  const outgoing = adapter.applyCacheHints?.(initial, vendorConfig) ?? initial;
  let streamed = false;
  let began = performance.now();
  let firstToken: number | undefined;
  const account = (response: ChatResponse): ChatResponse => {
    const ended = performance.now();
    recordModelCall({ durationMs: ended - began,
      ...(firstToken !== undefined ? { ttftMs: firstToken - began, generationMs: ended - firstToken } : {}),
      outputTokens: response.usage?.output });
    recordRequest(vendorConfig.model);
    if (response.usage) recordUsage(response.usage.input, response.usage.output, 1,
      response.usage.cachedInput, vendorConfig.model, response.usage.cacheCreation);
    return response;
  };
  const guardedCall: typeof streamChatWithSdk = input => {
    const identity={providerId:requestProviderIdentity(vendorConfig.baseUrl),model:vendorConfig.model,transport:adapter.transport,framingVersion:"scoped-retrieval-v1"};
    const prepared=prepareModelCall(adapter,input.request,vendorConfig,identity,{validateCurrent:validateRetrieval,persistDiagnostics:false});
    return dispatchPreparedModelCall({prepared,config:vendorConfig,timeoutMs:input.timeoutMs,signal:input.signal,onDelta:input.onDelta});
  };
  try {
    const dispatch = memoryRun ? (input: Parameters<MainMemoryRun["call"]>[0]) => memoryRun.call(input) : validateRetrieval?guardedCall:streamChatWithSdk;
    return account(await dispatch({ ...(observation || hasNativeWindow || transientArtifact ? { persistDiagnostics: false } : {}), adapter, request: outgoing, config: vendorConfig, timeoutMs: config.modelRequestTimeoutMs, signal,
      onDelta: (patch) => {
        if (patch.type !== "usage" && (!("delta" in patch) || patch.delta.length > 0)) {
          streamed = true;
          firstToken ??= performance.now();
        }
        if (patch.type === "reasoning_delta" && patch.delta) onReasoningDelta?.(patch.delta);
        if (patch.type === "text_delta" && patch.delta) onTextDelta?.(patch.delta);
      },
    }));
  } catch (cause) {
    const unsupported = () => isExplicitStreamUnsupported(cause)
      || memoryRun && cause instanceof Error && cause.message === "MEMORY_CONTEXT_STREAM_UNSUPPORTED";
    if (streamed || !unsupported()) throw cause;
  }
  began = performance.now();
  firstToken = undefined;
  const retry: ChatRequest = { ...outgoing, stream: false };
  if (memoryRun) return account(await memoryRun.call({ adapter, request: retry, config: vendorConfig, timeoutMs: config.modelRequestTimeoutMs, signal }));
  if(validateRetrieval)return account(await guardedCall({adapter,request:retry,config:vendorConfig,timeoutMs:config.modelRequestTimeoutMs,signal}));
  observation?.assertCurrent();
  const serialized = adapter.buildRequest(capTaskModelOutput(retry, adapter.transport), vendorConfig);
  const pending = config.modelRequestTimeoutMs > 0
    ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(config.modelRequestTimeoutMs)]) : signal;
  const lease = reserveTaskSerializedBody(serialized.body, adapter.transport, pending);
  const response = await fetch(serialized.url, { method: "POST", headers: serialized.headers, body: serialized.body, redirect: "error", signal: pending });
  if (response.ok) {
    const result = adapter.parseResponse(await response.json(), vendorConfig);
    if (!pending?.aborted) settleTaskWire(lease, result.usage, adapter.transport);
    return account(result);
  }
  if (hasNativeWindow || transientArtifact || adapter.transport === "google-genai" || vendorConfig.anthropicNative) throw new Error(`模型请求失败：HTTP ${response.status}`);
  if (hasNativeWindow) throw new Error("RESPONSES_COMPACTED_REQUEST_HTTP_" + response.status);
  const detail = await response.text().catch(() => "");
  console.error("[image-send] LLM 请求被拒:", `\n  model id: ${vendorConfig.model}`, `\n  baseUrl: ${serialized.url}`,
    `\n  error: HTTP ${response.status} ${detail.slice(0, 500) || "(无响应体)"}`);
  let failure = `模型请求失败：HTTP ${response.status}`;
  try {
    const decoded = JSON.parse(detail || "{}") as { error?: { message?: unknown } } | null;
    if (typeof decoded?.error?.message === "string" && decoded.error.message.trim()) failure = decoded.error.message;
  } catch {
    // 网关可能返回 HTML 或残缺 JSON，此时保留 HTTP 状态说明。
  }
  throw new Error(failure);
}
export async function summarizeHistory(vendorConfig: VendorConfig, systemPrompt: string, history: ChatMessage[],
  tools: ToolSpec[], signal?: AbortSignal, onSend?: () => void): Promise<string> {
  const adapter = getAdapterForConfig(vendorConfig);
  const hasNativeWindow = hasResponsesCompaction(history);
  if (hasNativeWindow && adapter.transport !== "responses") throw new Error("RESPONSES_COMPACTION_WINDOW_MISMATCH");
  const request: ChatRequest = { model: vendorConfig.model,
    messages: [{ role: "system", content: systemPrompt }, ...history, { role: "user", content: AGENT_COMPACTION_PROMPT }],
    tools: normalizeToolSpecsForCache(tools), stream: false,
    ...(resolveRequestMaxTokens(vendorConfig) !== undefined ? { maxTokens: resolveRequestMaxTokens(vendorConfig) } : {}) };
  const serialized = adapter.buildRequest(capTaskModelOutput(request, adapter.transport), vendorConfig);
  signal?.throwIfAborted();
  const lease = reserveTaskSerializedBody(serialized.body, adapter.transport, signal);
  onSend?.();
  const response = await fetch(serialized.url, { method: "POST", headers: serialized.headers, body: serialized.body, signal, redirect: "error" });
  if (!response.ok) {
    if (hasNativeWindow || adapter.transport === "google-genai" || vendorConfig.anthropicNative) throw new Error(`摘要请求失败：HTTP ${response.status}`);
    const detail = await response.text().catch(() => "");
    console.error("[image-send] 摘要请求被拒:", `\n  model id: ${vendorConfig.model}`, `\n  baseUrl: ${serialized.url}`,
      `\n  error: HTTP ${response.status} ${detail.slice(0, 500) || "(无响应体)"}`);
    throw new Error(`摘要请求失败：HTTP ${response.status}`);
  }
  const parsed = adapter.parseResponse(await response.json(), vendorConfig);
  if (!signal?.aborted) settleTaskWire(lease, parsed.usage, adapter.transport);
  if (parsed.safety?.blockReason) throw new Error("E_MODEL_SAFETY_BLOCKED");
  return parsed.text;
}
