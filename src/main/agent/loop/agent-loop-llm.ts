import {modelDiagnosticErrorType} from "../../model/providers/error-chain";
import {ContextError} from "../../model/context/context-contracts";
import { markSent, wasSent, attachWireFailure } from "../../model/providers/wire-attempt";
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
import type { SearchSendFrame } from "./search-observation";
import { isExplicitStreamUnsupported } from "../../model/providers/stream-support";
import { composePromptLayers, normalizeToolSpecsForCache, type PromptLayers } from "../../model/prompt/prompt-layers";
import type { TurnMeterRates } from "../../../shared/harness-tier";
import { recordLlmSpan } from "../../base/telemetry";

export interface CallLLMTelemetryContext {
  sessionId?: string | null;
  runId?: string | null;
  round?: number | null;
  rates?: TurnMeterRates;
}

function cacheAccountingFor(transport: string | undefined): "separate" | "included" {
  return transport === "anthropic" ? "separate" : "included";
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

function resolveRequestMaxTokens(vendorConfig: VendorConfig): number | undefined {
  if (resolveTransport(vendorConfig) === "anthropic") return 32_768;
  return undefined;
}
export async function callLLM(vendorConfig: VendorConfig, promptLayers: PromptLayers,
  messages: ChatMessage[], tools: ToolSpec[], config: AgentLoopConfig, signal?: AbortSignal,
  onReasoningDelta?: (delta: string) => void, onTextDelta?: (delta: string) => void,
  memoryRun?: MainMemoryRun, transientArtifact = false, validateRetrieval?: () => void, telemetry?: CallLLMTelemetryContext, searchFrame?: SearchSendFrame, validatePlanSend?:()=>void): Promise<ChatResponse> {
  validatePlanSend?.();
  const adapter = getAdapterForConfig(vendorConfig);
  const cacheAccounting = cacheAccountingFor(adapter?.transport);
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
  let startedAtMs = Date.now();
  let began = performance.now();
  let firstToken: number | undefined;
  const account = (response: ChatResponse): ChatResponse => {
    const ended = performance.now();
    const durationMs = ended - began;
    const ttftMs = firstToken !== undefined ? firstToken - began : undefined;
    recordModelCall({ durationMs,
      ...(ttftMs !== undefined ? { ttftMs, generationMs: ended - firstToken! } : {}),
      outputTokens: response.usage?.output });
    recordRequest(vendorConfig.model);
    if (response.usage) recordUsage(response.usage.input, response.usage.output, 1,
      response.usage.cachedInput, vendorConfig.model, response.usage.cacheCreation);
    recordLlmSpan({
      providerName: vendorConfig.provider,
      model: vendorConfig.model,
      cacheAccounting,
      usage: response.usage,
      rates: telemetry?.rates,
      startedAtMs,
      durationMs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      status: response.safety?.blockReason ? "error" : "ok",
      ...(response.safety?.blockReason ? { errorType: "E_MODEL_SAFETY_BLOCKED" } : {}),
      sessionId: telemetry?.sessionId,
      runId: telemetry?.runId,
      round: telemetry?.round,
    });
    return response;
  };
  let wireAttempt = {}, observedDelivery=false;
  const guardedCall: typeof streamChatWithSdk = input => {
    const identity={providerId:requestProviderIdentity(vendorConfig.baseUrl),model:vendorConfig.model,transport:adapter.transport,framingVersion:"scoped-retrieval-v1"};
    const prepared=prepareModelCall(adapter,input.request,vendorConfig,identity,{validateCurrent:()=>{validatePlanSend?.();validateRetrieval?.();},persistDiagnostics:false});
    const release=searchFrame?.release(input.request.messages);
    return dispatchPreparedModelCall({
      prepared,
      config:vendorConfig,
      timeoutMs:input.timeoutMs,
      signal:input.signal,
      onDelta:input.onDelta, wireAttempt,
      ...(release?{allowRetries:false,beforeActualDelivery:()=>{release();observedDelivery=true;}}:{}),
      guardSend: (send) => {
        startedAtMs = Date.now();
        began = performance.now();
        return release && searchFrame ? searchFrame.atFinal(send) : send();
      },
    });
  };
  const recordFailure = (cause: unknown, activeSignal?: AbortSignal): void => {
    if (!wasSent(wireAttempt)) return;
    if(!isAbortLike(cause,activeSignal)&&!(cause instanceof ContextError&&cause.code==="MEMORY_CONTEXT_SEND_UNKNOWN"))attachWireFailure(cause,wireAttempt);
    if (memoryRun && cause instanceof Error &&
      ["MEMORY_CONTEXT_STREAM_UNSUPPORTED", "MEMORY_CONTEXT_IMAGE_UNSUPPORTED"].includes(cause.message)) return;
    recordLlmSpan({
      providerName: vendorConfig.provider,
      model: vendorConfig.model,
      cacheAccounting,
      rates: telemetry?.rates,
      startedAtMs,
      durationMs: Math.max(0, performance.now() - began),
      ...(firstToken !== undefined ? { ttftMs: firstToken - began } : {}),
      status: isAbortLike(cause, activeSignal) ? "cancelled" : "error",
      errorType: isAbortLike(cause, activeSignal) ? "cancelled" : modelDiagnosticErrorType(cause,wireAttempt),
      sessionId: telemetry?.sessionId,
      runId: telemetry?.runId,
      round: telemetry?.round,
    });
  };
  try {
    const dispatch = memoryRun ? (input: Parameters<MainMemoryRun["call"]>[0]) => memoryRun.call(validatePlanSend?{...input,validatePlanSend}:input) : (validateRetrieval||validatePlanSend)?guardedCall:streamChatWithSdk;
    return account(await dispatch({ ...(observation || hasNativeWindow || transientArtifact ? { persistDiagnostics: false } : {}), adapter, request: outgoing, wireAttempt, config: vendorConfig, timeoutMs: config.modelRequestTimeoutMs, signal,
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
    if (streamed || observedDelivery || !unsupported()) {
      recordFailure(cause, signal);
      throw cause;
    }
    recordFailure(cause, signal);
    wireAttempt = {};
  }
  began = performance.now();
  startedAtMs = Date.now();
  firstToken = undefined;
  const retry: ChatRequest = { ...outgoing, stream: false };
  if (memoryRun) {
    try {
      return account(await memoryRun.call({ adapter, request: retry, wireAttempt, config: vendorConfig, timeoutMs: config.modelRequestTimeoutMs, signal,...(validatePlanSend?{validatePlanSend}:{}) }));
    } catch (cause) {
      recordFailure(cause, signal);
      throw cause;
    }
  }
  if (validateRetrieval||validatePlanSend) {
    try {
      return account(await guardedCall({ adapter, request: retry, wireAttempt, config: vendorConfig, timeoutMs: config.modelRequestTimeoutMs, signal }));
    } catch (cause) {
      recordFailure(cause, signal);
      throw cause;
    }
  }
  observation?.assertCurrent();
  const serialized = adapter.buildRequest(capTaskModelOutput(retry, adapter.transport), vendorConfig);
  const pending = config.modelRequestTimeoutMs > 0
    ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(config.modelRequestTimeoutMs)]) : signal;
  pending?.throwIfAborted();
  const lease = reserveTaskSerializedBody(serialized.body, adapter.transport, pending);
  let response: Response;
  try {
    markSent(wireAttempt);
    response = await fetch(serialized.url, { method: "POST", headers: serialized.headers, body: serialized.body, redirect: "error", signal: pending });
  } catch (cause) {
    recordFailure(cause, pending);
    throw cause;
  }
  if (response.ok) {
    try {
      const result = adapter.parseResponse(await response.json(), vendorConfig);
      if (!pending?.aborted) settleTaskWire(lease, result.usage, adapter.transport);
      return account(result);
    } catch (cause) {
      recordFailure(cause, pending);
      throw cause;
    }
  }
  recordLlmSpan({
    providerName: vendorConfig.provider,
    model: vendorConfig.model,
    cacheAccounting,
    rates: telemetry?.rates,
    durationMs: Math.max(0, performance.now() - began),
    status: pending?.aborted ? "cancelled" : "error",
    errorType: `HTTP_${response.status}`,
    sessionId: telemetry?.sessionId,
    runId: telemetry?.runId,
    round: telemetry?.round,
  });
  if (hasNativeWindow || transientArtifact || adapter.transport === "google-genai" || vendorConfig.anthropicNative) throw new Error(`模型请求失败：HTTP ${response.status}`);
  if (hasNativeWindow) throw new Error("RESPONSES_COMPACTED_REQUEST_HTTP_" + response.status);
  const detail = await response.text().catch(() => "");
  console.error(`[model-request] LLM 请求被拒 HTTP ${response.status}`);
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
  tools: ToolSpec[], signal?: AbortSignal, onSend?: () => void, telemetry?: CallLLMTelemetryContext): Promise<string> {
  const adapter = getAdapterForConfig(vendorConfig);
  const cacheAccounting = cacheAccountingFor(adapter?.transport);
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
  signal?.throwIfAborted();
  const startedAtMs = Date.now();
  const began = performance.now();
  let response: Response;
  try {
    response = await fetch(serialized.url, { method: "POST", headers: serialized.headers, body: serialized.body, signal, redirect: "error" });
  } catch (cause) {
    recordLlmSpan({
      kind: "compaction",
      operationName: "compaction",
      primitive: "compaction",
      name: "compaction.summarize_history",
      providerName: vendorConfig.provider,
      model: vendorConfig.model,
      cacheAccounting,
      rates: telemetry?.rates,
      startedAtMs,
      durationMs: Math.max(0, performance.now() - began),
      status: isAbortLike(cause, signal) ? "cancelled" : "error",
      errorType: isAbortLike(cause,signal)?"cancelled":modelDiagnosticErrorType(cause),
      sessionId: telemetry?.sessionId,
      runId: telemetry?.runId,
      round: telemetry?.round,
    });
    throw cause;
  }
  if (!response.ok) {
    recordLlmSpan({
      kind: "compaction",
      operationName: "compaction",
      primitive: "compaction",
      name: "compaction.summarize_history",
      providerName: vendorConfig.provider,
      model: vendorConfig.model,
      cacheAccounting,
      rates: telemetry?.rates,
      startedAtMs,
      durationMs: Math.max(0, performance.now() - began),
      status: signal?.aborted ? "cancelled" : "error",
      errorType: `HTTP_${response.status}`,
      sessionId: telemetry?.sessionId,
      runId: telemetry?.runId,
      round: telemetry?.round,
    });
    if (hasNativeWindow || adapter.transport === "google-genai" || vendorConfig.anthropicNative) throw new Error(`摘要请求失败：HTTP ${response.status}`);
    await response.text().catch(() => "");
    console.error(`[model-request] 摘要请求被拒 HTTP ${response.status}`);
    throw new Error(`摘要请求失败：HTTP ${response.status}`);
  }
  let summaryUsage: ChatResponse["usage"];
  try {
    const parsed = adapter.parseResponse(await response.json(), vendorConfig);
    summaryUsage = parsed.usage;
    if (!signal?.aborted) settleTaskWire(lease, parsed.usage, adapter.transport);
    if (parsed.safety?.blockReason) throw new Error("E_MODEL_SAFETY_BLOCKED");
    recordLlmSpan({
      kind: "compaction",
      operationName: "compaction",
      primitive: "compaction",
      name: "compaction.summarize_history",
      providerName: vendorConfig.provider,
      model: vendorConfig.model,
      cacheAccounting,
      usage: parsed.usage,
      rates: telemetry?.rates,
      startedAtMs,
      durationMs: Math.max(0, performance.now() - began),
      status: "ok",
      sessionId: telemetry?.sessionId,
      runId: telemetry?.runId,
      round: telemetry?.round,
    });
    return parsed.text;
  } catch (cause) {
    recordLlmSpan({
      usage: summaryUsage,
      kind: "compaction",
      operationName: "compaction",
      primitive: "compaction",
      name: "compaction.summarize_history",
      providerName: vendorConfig.provider,
      model: vendorConfig.model,
      cacheAccounting,
      rates: telemetry?.rates,
      startedAtMs,
      durationMs: Math.max(0, performance.now() - began),
      status: isAbortLike(cause, signal) ? "cancelled" : "error",
      errorType: isAbortLike(cause,signal)?"cancelled":modelDiagnosticErrorType(cause),
      sessionId: telemetry?.sessionId,
      runId: telemetry?.runId,
      round: telemetry?.round,
    });
    throw cause;
  }
}
