import {modelDiagnosticErrorType} from "../../model/providers/error-chain";
import {ContextError} from "../../model/context/context-contracts";
import { markSent, noteHttpStatus, wasSent, attachWireFailure, httpFailure } from "../../model/providers/wire-attempt";
import { stripLeakedChatTimeContext } from "../../model/text/chat-time-context";
import { ChatTimeStreamPrefixFilter } from "../../model/text/chat-time-stream-filter";
import { recordUsage, recordRequest, recordModelCall } from "../../base/storage/token-usage-store";
import { AgentRuntimeError } from "../../model/errors/agent-runtime-error";
import type { RunModelSettings, RunEvent, RunResult } from "./firefly-agent";
import type { ChatMessage, ChatRequest, ChatVendorAdapter, ChatResponse, VendorConfig } from "../../model/providers/types";
import { vendorConfigFromSettings } from "../../model/providers/vendor-config";
import { compactResponsesHistory, hasResponsesCompaction, supportsNativeResponsesCompaction } from "../../model/providers/responses-adapter";
import { createSecondaryModelTasks } from "../../model/providers/secondary-model-tasks";
import { loadModelSettings } from "../../model/config/model-settings";
import { streamChatWithSdk } from "../../model/providers/sdk-stream/runtime";
import type { UnifiedStreamDelta } from "../../model/providers/sdk-stream/types";
import { getTimeoutSettings } from "../../platform/settings/timeout-manager";
import { compressConversation } from "../loop/context-manager";
import { buildContextUsageSnapshot, contextUsageSignals, promptTokensOf } from "../loop/context-usage";
import { isExplicitStreamUnsupported } from "../../model/providers/stream-support";
import { composePromptLayers } from "../../model/prompt/prompt-layers";
import type { TranscriptSink } from "../loop/transcript-sink";
import type { MainMemoryRun } from "../memory-runtime/main-memory-runtime";
import { buildRunPromptLayers } from "./adapter/prompt-builder";
import { recordLlmSpan } from "../../base/telemetry";

export interface ChatLoopOptions {
  /** Private side conversations never retain vendor tool or hidden reasoning metadata. */
  strictTextOnly?: true;
  runId?: string;
  targetCompactWindowTokens?: number;
  lifecycleHooks?: import("../loop/lifecycle-hooks").RunLifecycleHooks;
  transcriptSink?: TranscriptSink;
  mode?: string;
  streamChat?: typeof streamChatWithSdk;
  fallbackRevealIntervalMs?: number;
  signal?: AbortSignal;
  recordUsage?: (input: number, output: number, calls: number, cachedInput?: number, cacheCreation?: number) => void;
  onEvent?: (event: RunEvent) => void;
  imageCaptionFallback?: () => Promise<ChatMessage[]>;
  timeoutMs: number;
  runtimeContext?: string;
  runtimeEnvironmentContext?: string;
  soulSystemBaseContent: string;
  messages: ChatMessage[];
  adapter: ChatVendorAdapter;
  settings: RunModelSettings;
  memoryRun?: MainMemoryRun;
}
class StreamUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "StreamUnavailableError"; }
}
function waitForReveal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new Error("E_SOUL_ONLY_CANCELLED"));
  return new Promise((complete, fail) => {
    const deadline = setTimeout(() => { signal?.removeEventListener("abort", cancel); complete(); }, ms);
    const cancel = () => { clearTimeout(deadline); fail(new Error("E_SOUL_ONLY_CANCELLED")); };
    signal?.addEventListener("abort", cancel, { once: true });
  });
}
async function emitFallbackText(onEvent: ChatLoopOptions["onEvent"], messageId: string, text: string, intervalMs: number, signal?: AbortSignal): Promise<void> {
  const characters = Array.from(text);
  const frames = Math.max(1, Math.min(60, Math.ceil(characters.length / 2)));
  const stride = Math.max(1, Math.ceil(characters.length / frames));
  for (let offset = 0; offset < characters.length; offset += stride) {
    onEvent?.({ type: "text_message_content", messageId, delta: characters.slice(offset, offset + stride).join("") });
    if (offset + stride < characters.length) await waitForReveal(intervalMs, signal);
  }
}
function stripToolProtocol(text: string): string {
  const withoutSentinel = text.split("]<]minimax[>[").join("");
  return withoutSentinel.replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi, "")
    .replace(/\[tool_call\][\s\S]*?\[\/tool_call\]/gi, "").replace(/<invoke\b[^>]*>[\s\S]*?<\/invoke>/gi, "").trim();
}

// Keep the existing telemetry abort classification when passing a finite errorType
// instead of a raw provider error to recordLlmSpan. This does not govern retries.
function isTelemetryAbort(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  try {
    const candidate = error as { name?: unknown; code?: unknown };
    return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
  } catch { return false; }
}

export async function runChatLoop(options: ChatLoopOptions): Promise<RunResult> {
  if (options.memoryRun && options.transcriptSink) options = { ...options, transcriptSink: options.memoryRun.bindSink(options.transcriptSink) };
  const layers = buildRunPromptLayers({
    soulSystemBaseContent: options.soulSystemBaseContent, toolSystemContent: "",
    soulRuntimeContext: options.runtimeContext, runtimeEnvironmentContext: options.runtimeEnvironmentContext,
    conversationMode: options.mode,
  }, "chat");
  const began = Date.now();
  const account = options.recordUsage ?? ((input, output, calls, cachedInput, cacheCreation) => recordUsage(input, output, calls, cachedInput, options.settings.model, cacheCreation));
  let captionAttempted = false;
  const vendor: VendorConfig = vendorConfigFromSettings(options.settings);
  if (hasResponsesCompaction(options.messages) && options.adapter.transport !== "responses")
    throw new Error("RESPONSES_COMPACTION_WINDOW_MISMATCH");
  const explicitSummary = options.settings.summarizerProfileId
    ? createSecondaryModelTasks(options.settings, loadModelSettings).summarize : undefined;
  const native = !options.memoryRun && !explicitSummary &&
    supportsNativeResponsesCompaction(options.adapter, vendor);
  const perRequest = getTimeoutSettings().chatRequestTimeout;
  const timeout = [options.timeoutMs, perRequest].filter(ms => ms > 0);
  const budget = timeout.length > 0 ? AbortSignal.timeout(Math.min(...timeout)) : undefined;
  const compactSignal = options.signal && budget ? AbortSignal.any([options.signal, budget]) : options.signal ?? budget;
  const measuredMessages = options.memoryRun || hasResponsesCompaction(options.messages) ? options.messages : await compressConversation({
    ...(explicitSummary ? { summarize: (history: ChatMessage[], onSend: () => void) => explicitSummary(history, compactSignal, async send => { compactSignal?.throwIfAborted(); onSend(); return send(); }) } : {}),
    ...(native ? { compactNative: async (history: ChatMessage[], onSend: () => void) => {
      let dispatched = false;
      let compactStartedAtMs = Date.now();
      let compactBegan = performance.now();
      let compactUsage: ChatResponse["usage"] | undefined;
      const providerName = options.settings.provider || options.adapter.id;
      try {
        const compacted = await compactResponsesHistory(options.adapter, vendor,
          { model: vendor.model, messages: [{role:"system", content:options.soulSystemBaseContent}, ...history] }, compactSignal, async send => {
            compactSignal?.throwIfAborted();
            onSend();
            const pending = send();
            dispatched = true;
            compactStartedAtMs = Date.now();
            compactBegan = performance.now();
            return pending;
          }, undefined, usage => { compactUsage = usage; });
        if (dispatched) {
          recordLlmSpan({
            kind: "compaction", operationName: "compaction", primitive: "compaction", name: "compaction.responses_native",
            providerName, model: vendor.model, cacheAccounting: "included",
            usage: compactUsage,
            ...(options.settings.meterRates ? { rates: options.settings.meterRates } : {}),
            startedAtMs: compactStartedAtMs, durationMs: Math.max(0, performance.now() - compactBegan),
            status: "ok", ...(options.runId ? { runId: options.runId } : {}),
          });
        }
        return compacted;
      } catch (error) {
        if (dispatched) {
          const aborted = compactSignal?.aborted === true || isTelemetryAbort(error);
          recordLlmSpan({
            kind: "compaction", operationName: "compaction", primitive: "compaction", name: "compaction.responses_native",
            providerName, model: vendor.model, cacheAccounting: "included",
            usage: compactUsage,
            ...(options.settings.meterRates ? { rates: options.settings.meterRates } : {}),
            startedAtMs: compactStartedAtMs, durationMs: Math.max(0, performance.now() - compactBegan),
            status: aborted ? "cancelled" : "error", errorType:aborted?"cancelled":modelDiagnosticErrorType(error), ...(options.runId ? { runId: options.runId } : {}),
          });
        }
        throw error;
      }
    } } : {}),
    messages: options.messages, adapter: options.adapter, settings: options.settings, systemContent: [layers.stablePrefix, layers.runtimeContext].filter(Boolean).join("\n\n"),
    runId: options.runId, lifecycleHooks: options.lifecycleHooks, targetCompactWindowTokens: options.targetCompactWindowTokens,
    mode: options.mode, onEvent: options.onEvent, signal: options.signal,
  });
  let terminalUsagePublished=false;
  const publishUsage = (phase: "preRequest" | "terminal", reply?: string, usage?: { input: number; output: number; cachedInput?: number; cacheCreation?: number },actualOnly=false): void => {
    const memoryUse = phase === "terminal" ? options.memoryRun?.getMemoryUse?.() : undefined;
    const signals = contextUsageSignals(options.memoryRun,phase);
    if(actualOnly&&!signals.evidenceDelivery)return;
    if(phase==="terminal")terminalUsagePublished=true;
    const snapshot = buildContextUsageSnapshot({
      phase, contextWindowTokens: signals.policy?.hardWindowTokens ?? options.settings.contextWindowTokens, personaContent: layers.stablePrefix,
      // The request also carried what the memory run added (facts, retrieved history): only the provider's count sees it.
      ...(usage ? { measured: { inputTokens: promptTokensOf(usage), outputTokens: usage.output, messageCount: measuredMessages.length } } : {}),
      ...(layers.runtimeContext ? { runtimeContext: layers.runtimeContext } : {}),
      ...(reply !== undefined ? { messages: [...measuredMessages, { role: "assistant" as const, content: reply }] } : { messages: measuredMessages }),
    });
    options.onEvent?.({ type: "context_usage", contextUsage: { ...snapshot, ...signals, ...(memoryUse ? { memoryUse } : {}) } });
  };
  publishUsage("preRequest");
  const remainingBudget = (): number => {
    if (options.signal?.aborted) throw new Error(options.memoryRun ? "MEMORY_CONTEXT_CANCELLED" : "E_SOUL_ONLY_CANCELLED");
    if (options.timeoutMs <= 0 || !Number.isFinite(options.timeoutMs)) return perRequest;
    const left = options.timeoutMs - (Date.now() - began);
    if (left <= 0) throw new Error("E_SOUL_ONLY_TIMEOUT");
    return Math.max(1, Math.min(perRequest, left));
  };
  const makeRequest = (history: ChatMessage[], stream: boolean): ChatRequest => {
    return {
      model: options.settings.model,
      ...composePromptLayers(layers, history),
      stream,
    };
  };
  let wireAttempt = {};
  const nonStreaming = async (history: ChatMessage[]): Promise<ChatResponse> => {
    const request: ChatRequest = { ...makeRequest(history, false) };
    const hinted = options.adapter.applyCacheHints?.(request, vendor) ?? request;
    if (options.memoryRun) return options.memoryRun.call({ adapter: options.adapter, request: hinted, config: vendor, wireAttempt, timeoutMs: remainingBudget(), signal: options.signal });
    const transport = options.adapter.buildRequest(hinted, vendor);
    const cancellation = new AbortController();
    const cancel = () => cancellation.abort();
    options.signal?.addEventListener("abort", cancel, { once: true });
    const deadline = setTimeout(cancel, remainingBudget());
    try {
      markSent(wireAttempt);
      const response = await fetch(transport.url, { method: "POST", headers: transport.headers, body: transport.body, signal: cancellation.signal, redirect: "error" });
      noteHttpStatus(wireAttempt, response.status);
      if (!response.ok) {
        if (hasResponsesCompaction(hinted.messages) || options.adapter.transport === "google-genai" || vendor.anthropicNative)
          throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "HTTP " + response.status);
        const detail = await response.text().catch(() => "");
        console.error(`[model-request] ChatLoop 请求被拒 HTTP ${response.status}`);
        throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", `模型请求失败：HTTP ${response.status}${detail ? ` - ${detail.slice(0, 200)}` : ""}`);
      }
      return options.adapter.parseResponse(await response.json(), vendor);
    } finally { clearTimeout(deadline); options.signal?.removeEventListener("abort", cancel); }
  };
  const textId = `msg-${Date.now()}`;
  const thoughtId = `${textId}-reasoning`;
  let partial = false;
  const display = { thoughtOpen: false, thoughtClosed: false, textOpen: false, textClosed: false };
  const beginThought = () => {
    if (display.thoughtOpen) return;
    display.thoughtOpen = true;
    options.onEvent?.({ type: "reasoning_message_start", messageId: thoughtId, role: "reasoning" });
  };
  const finishThought = () => {
    if (!display.thoughtOpen || display.thoughtClosed) return;
    display.thoughtClosed = true;
    options.onEvent?.({ type: "reasoning_message_end", messageId: thoughtId });
  };
  const beginText = () => {
    if (display.textOpen) return;
    finishThought();
    display.textOpen = true;
    options.onEvent?.({ type: "text_message_start", messageId: textId, role: "assistant" });
  };
  const finishText = () => {
    if (!display.textOpen || display.textClosed) return;
    display.textClosed = true;
    options.onEvent?.({ type: "text_message_end", messageId: textId });
  };
  let attemptStartedAtMs = Date.now();
  let attemptBegan = performance.now();
  let firstContentAt: number | undefined;
  const cacheAccounting: "separate" | "included" = options.adapter.transport === "anthropic" ? "separate" : "included";
  const llmProviderName = options.settings.provider || options.adapter.id;
  const recordChatLlmOutcome = (
    status: "ok" | "error" | "cancelled",
    detail?: { usage?: ChatResponse["usage"]; error?: unknown },
  ): void => {
    const ended = performance.now();
    if(status==="error"&&detail?.error!==undefined&&wasSent(wireAttempt)&&!(detail.error instanceof ContextError&&detail.error.code==="MEMORY_CONTEXT_SEND_UNKNOWN"))attachWireFailure(detail.error,wireAttempt);
    const cancelled = status === "cancelled" || (status === "error" && !httpFailure(wireAttempt) && isTelemetryAbort(detail?.error));
    recordLlmSpan({
      name: "gen_ai.chat",
      operationName: "chat",
      primitive: "orchestrator",
      providerName: llmProviderName,
      model: options.settings.model,
      cacheAccounting,
      usage: detail?.usage,
      ...(options.settings.meterRates ? { rates: options.settings.meterRates } : {}),
      startedAtMs: attemptStartedAtMs,
      durationMs: Math.max(0, ended - attemptBegan),
      ...(firstContentAt !== undefined ? { ttftMs: Math.max(0, firstContentAt - attemptBegan) } : {}),
      status: cancelled ? "cancelled" : status,
      ...(detail?.error !== undefined ? { errorType: cancelled ? "cancelled" : modelDiagnosticErrorType(detail.error,wireAttempt) } : {}),
      ...(options.runId ? { runId: options.runId } : {}),
      round: 1,
    });
  };
  let emptyResponseUsage: ChatResponse["usage"];
  const streaming = async (history: ChatMessage[]): Promise<{ response: ChatResponse; needsReveal: boolean }> => {
    const request = makeRequest(history, true);
    const hinted = options.adapter.applyCacheHints?.(request, vendor) ?? request;
    const timeFilter = new ChatTimeStreamPrefixFilter();
    let visible = "";
    const publishText = (delta: string) => {
      if (!delta) return;
      visible += delta;
      beginText();
      options.onEvent?.({ type: "text_message_content", messageId: textId, delta });
    };
    const handleDelta = (delta: UnifiedStreamDelta) => {
      if (delta.type !== "usage" && (!("delta" in delta) || delta.delta.length > 0)) { partial = true; firstContentAt ??= performance.now(); }
      if (delta.type === "reasoning_delta" && delta.delta) {
        beginThought();
      } else if (delta.type === "text_delta" && delta.delta) publishText(timeFilter.push(delta.delta));
    };
    try {
      const response = await (options.memoryRun
        ? (input: Parameters<MainMemoryRun["call"]>[0]) => options.memoryRun!.call(input)
        : options.streamChat ?? streamChatWithSdk)({
        adapter: options.adapter, request: hinted, config: vendor, wireAttempt, timeoutMs: remainingBudget(), signal: options.signal, onDelta: handleDelta,
        ...(hasResponsesCompaction(hinted.messages) ? { persistDiagnostics: false } : {}),
      });
      // Preserve the provider's usage for accounting, without publishing blocked text.
      if (response.safety?.blockReason) return { response, needsReveal: false };
      publishText(timeFilter.finish());
      if (!visible.trim()) {
        if (response.text.trim()) return { response, needsReveal: true };
        emptyResponseUsage = response.usage;
        throw new AgentRuntimeError("E_MODEL_RESPONSE_PARSE_FAILED", "模型流式响应没有返回可见文本");
      }
      return { response: { ...response, text: visible, assistantMessage: { ...response.assistantMessage, content: visible } }, needsReveal: false };
    } catch (failure) {
      if (!partial && (isExplicitStreamUnsupported(failure) || options.memoryRun && failure instanceof Error && failure.message === "MEMORY_CONTEXT_STREAM_UNSUPPORTED")) {
        throw new StreamUnavailableError("流式请求不受支持", { cause: failure });
      }
      throw failure;
    }
  };
  const shouldRecordFailure = (failure: unknown): boolean => {
    if (!wasSent(wireAttempt)) return false;
    return !(options.memoryRun && failure instanceof Error &&
      ["MEMORY_CONTEXT_STREAM_UNSUPPORTED", "MEMORY_CONTEXT_IMAGE_UNSUPPORTED"].includes(failure.message));
  };
  const requestWithFallback = async (history: ChatMessage[]) => {
    emptyResponseUsage = undefined;
    options.signal?.throwIfAborted();
    wireAttempt = {};
    attemptStartedAtMs = Date.now();
    attemptBegan = performance.now();
    firstContentAt = undefined;
    try {
      const completed = await streaming(history);
      if (completed.response.safety?.blockReason) {
        recordChatLlmOutcome("error", { usage: completed.response.usage, error: new AgentRuntimeError("E_MODEL_SAFETY_BLOCKED", "safety_blocked") });
      } else {
        recordChatLlmOutcome("ok", { usage: completed.response.usage });
      }
      return completed;
    } catch (failure) {
      if (!(failure instanceof StreamUnavailableError) || partial) {
        if (shouldRecordFailure(failure)) {
          recordChatLlmOutcome(options.signal?.aborted ? "cancelled" : "error", { error: failure, usage: emptyResponseUsage });
        }
        throw failure;
      }
      if (shouldRecordFailure(failure.cause)) {
        recordChatLlmOutcome(options.signal?.aborted ? "cancelled" : "error", { error: failure.cause });
      }
      remainingBudget();
      wireAttempt = {};
      attemptStartedAtMs = Date.now();
      attemptBegan = performance.now();
      firstContentAt = undefined;
      try {
        const response = await nonStreaming(history);
        if (response.safety?.blockReason) {
          recordChatLlmOutcome("error", { usage: response.usage, error: new AgentRuntimeError("E_MODEL_SAFETY_BLOCKED", "safety_blocked") });
        } else {
          recordChatLlmOutcome("ok", { usage: response.usage });
        }
        return { response, needsReveal: true };
      } catch (fallbackFailure) {
        if (shouldRecordFailure(fallbackFailure)) {
          recordChatLlmOutcome(options.signal?.aborted ? "cancelled" : "error", { error: fallbackFailure });
        }
        throw fallbackFailure;
      }
    }
  };
  options.onEvent?.({ type: "step_started", stepName: "chat" });
  try {
    let completed;
    try { completed = await requestWithFallback(measuredMessages); }
    catch (failure) {
      const memoryRefusal = options.memoryRun && !(failure instanceof Error && failure.message === "MEMORY_CONTEXT_IMAGE_UNSUPPORTED");
      if (hasResponsesCompaction(measuredMessages) || memoryRefusal || partial || options.signal?.aborted || !options.imageCaptionFallback || captionAttempted) throw failure;
      captionAttempted = true;
      completed = await requestWithFallback(await options.imageCaptionFallback());
    }
    const response = completed.response;
    if (response.safety?.blockReason) throw new AgentRuntimeError("E_MODEL_SAFETY_BLOCKED", "模型供应商安全策略已拦截本次请求");
    if (completed.needsReveal && response.thinking) {
      beginThought();
      finishThought();
    }
    const ended = performance.now();
    recordModelCall({ durationMs: ended - attemptBegan,
      ...(firstContentAt !== undefined ? { ttftMs: firstContentAt - attemptBegan, generationMs: ended - firstContentAt } : {}), outputTokens: response.usage?.output });
    recordRequest(options.settings.model);
    if (response.usage) account(response.usage.input, response.usage.output, 1, response.usage.cachedInput, response.usage.cacheCreation);
    if (options.strictTextOnly && (response.toolCalls.length || response.assistantMessage.toolCalls?.length || response.finishReason === "tool_calls"))
      throw new AgentRuntimeError("E_MODEL_RESPONSE_PARSE_FAILED", "SIDE_CHAT_TEXT_ONLY");
    const reply = stripLeakedChatTimeContext(stripToolProtocol(response.text)) || "刚才没有生成正常回复，请再试一次。";
    const canonical: ChatMessage = options.strictTextOnly ? { role: "assistant", content: reply }
      : { ...response.assistantMessage, role: "assistant", content: reply };
    await options.transcriptSink?.appendAssistant({ message: canonical });
    publishUsage("terminal", reply, response.usage);
    if (completed.needsReveal) { beginText(); await emitFallbackText(options.onEvent, textId, reply, options.fallbackRevealIntervalMs ?? 20, options.signal); }
    finishText();
    return { reply, toolResults: [], totalUsage: response.usage, completionReason: "no_tool" };
  } catch(failure) {
    // A still-visible ordinary Chat may report the actual failure's physical
    // sends (including a genuine zero). Private/revoked/cancelled runs expose none.
    if(!terminalUsagePublished&&!options.strictTextOnly&&!options.signal?.aborted&&options.memoryRun){
      try{publishUsage("terminal",undefined,undefined,true)}catch{/* Diagnostics cannot replace the original failure. */}
    }
    throw failure;
  } finally { finishThought(); finishText(); options.onEvent?.({ type: "step_finished", stepName: "chat" }); }
}
