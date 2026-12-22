import { markSent, noteHttpStatus } from "../wire-attempt";
import Anthropic from "@anthropic-ai/sdk";
export { getOllamaDirectDispatcher } from "../ollama-native-guard";
import OpenAI from "openai";
import { createThinkFilter } from "../../text/think-filter";
import { AgentRuntimeError } from "../../errors/agent-runtime-error";
import { connectionLost } from "../connection-lost";
import { causeCodes } from "../error-chain";
import type { VendorConfig, ChatVendorAdapter, ChatResponse, ChatRequest } from "../types";
import { GoogleStreamState } from "../google-genai-adapter";
import { parseOllamaChatStream } from "../ollama-adapter";
import { resolveOllamaNativeEndpoint } from "../../../../shared/api-endpoint";
import { parseSseFrames } from "../sse-frames";
import { FireflyStreamAccumulator } from "./accumulator";
import { AnthropicEventNormalizer, reconcileAnthropicTerminal } from "./anthropic-normalizer";
import { dumpRequest, dumpResponse } from "../prompt-dump";
import { deriveAnthropicClientConfig, deriveOpenAIClientConfig, deriveResponsesClientConfig,
  type AnthropicClientConfig, type OpenAIClientConfig } from "./client-config";
import { normalizeOpenAIChunk } from "./openai-normalizer";
import { capTaskModelOutput, reserveTaskWire, serializedOutputCap, settleTaskWire } from "../task-budget-wire";
import { currentTaskModelBudget, isTaskModelBudgetError } from "../../context/task-model-budget";
import { normalizeResponsesEvent } from "./responses-normalizer";
import { ProviderProtocolError, type UnifiedStreamDelta, type StreamDiagnostic } from "./types";

export type OpenAIStreamFactoryInput = {
  signal: AbortSignal;
  body: Record<string, unknown>;
  client: OpenAIClientConfig & { fetch?: typeof fetch; logLevel?: "off" };
};
export type AnthropicStreamFactoryInput = {
  signal: AbortSignal;
  body: Record<string, unknown>;
  client: AnthropicClientConfig & { logLevel?: "off" };
  beta?: string;
};
export type SdkStreamRuntimeDeps = {
  anthropic: (input: AnthropicStreamFactoryInput) => Promise<{ events: AsyncIterable<unknown>; finalMessage: () => Promise<unknown> }>;
  responses: (input: OpenAIStreamFactoryInput) => Promise<AsyncIterable<unknown>>;
  openAI: (input: OpenAIStreamFactoryInput) => Promise<AsyncIterable<unknown>>;
};
export type SdkStreamRunInput = {
  wireAttempt?: object;
  onDiagnostic?: (diagnostic: StreamDiagnostic) => void;
  onDelta?: (delta: UnifiedStreamDelta) => void;
  persistDiagnostics?: boolean;
  signal?: AbortSignal;
  timeoutMs: number;
  config: VendorConfig;
  request: ChatRequest;
  adapter: ChatVendorAdapter;
};
export type SdkPreparedStreamRunInput = Omit<SdkStreamRunInput, "request"> & {
  fetch: typeof fetch;
  prepared: { endpoint: string; body: Record<string, unknown>; headers?: Record<string, string> };
  model: string;
};

const sdkFactories: SdkStreamRuntimeDeps = {
  openAI: async ({ client, body, signal }) => {
    const api = new OpenAI(client);
    const source = await api.chat.completions.create(body as never, { signal });
    return source as unknown as AsyncIterable<unknown>;
  },
  responses: async ({ client, body, signal }) => {
    const api = new OpenAI(client);
    const source = await api.responses.create({ ...body, stream: true } as never, { signal });
    return source as unknown as AsyncIterable<unknown>;
  },
  anthropic: async ({ client, body, signal, beta }) => {
    const api = new Anthropic(client);
    const source = beta
      ? api.beta.messages.stream(body as never, { signal, headers: { "anthropic-beta": beta } })
      : api.messages.stream(body as never, { signal });
    return { events: source as unknown as AsyncIterable<unknown>, finalMessage: () => source.finalMessage() };
  },
};
function serialize(adapter: ChatVendorAdapter, request: ChatRequest, config: VendorConfig): {
  endpoint: string; body: Record<string, unknown>; headers: Record<string, string>;
} {
  const outgoing = adapter.buildStreamRequest({ ...capTaskModelOutput(request, adapter.transport), stream: true }, config);
  const decoded = JSON.parse(outgoing.body) as unknown;
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new AgentRuntimeError("E_MODEL_RESPONSE_PARSE_FAILED", "模型请求体不是 JSON 对象");
  }
  return { endpoint: outgoing.url, body: decoded as Record<string, unknown>, headers: outgoing.headers };
}
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError");
}
function describeModelError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const metadata = error as Error & { status?: unknown; code?: unknown; type?: unknown };
  const attributes: string[] = [];
  if (metadata.status !== undefined && metadata.status !== null) attributes.push(`status=${String(metadata.status)}`);
  if (metadata.code) attributes.push(`code=${String(metadata.code)}`);
  if (metadata.type) attributes.push(`type=${String(metadata.type)}`);
  return `${error.name}: ${error.message}${attributes.length > 0 ? ` (${attributes.join(", ")})` : ""}`;
}
function containsOpaqueCompaction(body: Record<string, unknown>): boolean {
  const hasCompaction = (value: unknown): boolean => Array.isArray(value) &&
    value.some(item => item && typeof item === "object" && (item.type === "compaction" || hasCompaction(item.content)));
  return hasCompaction(body.input) || hasCompaction(body.messages);
}
function responsesTerminalResponse(event: unknown): Record<string, unknown> | undefined {
  if (typeof event !== "object" || event === null || Array.isArray(event)) return undefined;
  const frame = event as Record<string, unknown>;
  if (frame.type !== "response.completed" && frame.type !== "response.incomplete") return undefined;
  const payload = frame.response;
  return typeof payload !== "object" || payload === null || Array.isArray(payload) ? undefined : payload as Record<string, unknown>;
}
export function streamChatWithSdk(input: SdkStreamRunInput, deps: SdkStreamRuntimeDeps = sdkFactories): Promise<ChatResponse> {
  return runSdkStream({ ...input, model: input.request.model }, () => serialize(input.adapter, input.request, input.config), deps);
}
export function streamPreparedChatWithSdk(input: SdkPreparedStreamRunInput, deps: SdkStreamRuntimeDeps = sdkFactories): Promise<ChatResponse> {
  return runSdkStream(input, () => input.prepared, deps, input.fetch);
}
async function runSdkStream(input: Omit<SdkStreamRunInput, "request"> & { model: string },
  prepare: () => { endpoint: string; body: Record<string, unknown>; headers?: Record<string, string> },
  deps: SdkStreamRuntimeDeps, preparedFetch?: typeof fetch): Promise<ChatResponse> {
  const attempt = input.wireAttempt;
  const transportFetch = preparedFetch ?? (attempt ? ((url, init) => {
    markSent(attempt);
    return globalThis.fetch(url, init).then(response => {
      noteHttpStatus(attempt, response.status);
      return response;
    });
  }) as typeof fetch : undefined);
  const cancellation = new AbortController();
  let deadlineExpired = false;
  const relay = () => cancellation.abort(input.signal?.reason);
  if (input.signal?.aborted) relay();
  else input.signal?.addEventListener("abort", relay, { once: true });
  const alarm = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? setTimeout(() => {
    deadlineExpired = true;
    cancellation.abort(new DOMException("Model request timed out", "TimeoutError"));
  }, input.timeoutMs) : undefined;
  const collected = new FireflyStreamAccumulator();
  const tags = createThinkFilter("leading-only");
  let trace: string | null = null;
  let directLease: ReturnType<typeof reserveTaskWire>;
  let endpoint = "";
  let sensitiveNative = input.adapter.transport === "google-genai" || input.adapter.transport === "ollama-native" || Boolean(input.config.anthropicNative);
  const active = () => { if (cancellation.signal.aborted) throw abortReason(cancellation.signal); };
  const publish = (patch: UnifiedStreamDelta) => {
    active();
    if (patch.type === "finish" && (input.adapter.transport === "openai" || input.adapter.transport === "responses")) {
      for (const call of collected.snapshot().toolCalls) {
        active();
        if (call.ended) continue;
        const closure: UnifiedStreamDelta = { type: "tool_call_end", index: call.index, ...(call.id ? { id: call.id } : {}) };
        collected.apply(closure);
        input.onDelta?.(closure);
      }
    }
    active();
    collected.apply(patch);
    input.onDelta?.(patch);
  };
  const flush = () => {
    const visible = tags.flush();
    const thought = tags.takeThinking();
    if (thought) publish({ type: "reasoning_delta", delta: thought });
    if (visible) publish({ type: "text_delta", delta: visible });
  };
  const dispatch = (patch: UnifiedStreamDelta) => {
    if (patch.type !== "text_delta") {
      if (patch.type !== "reasoning_delta") flush();
      publish(patch);
      return;
    }
    const visible = tags.push(patch.delta);
    const thought = tags.takeThinking();
    if (thought) publish({ type: "reasoning_delta", delta: thought });
    if (visible) publish({ type: "text_delta", delta: visible });
  };
  const success = (protocol: ChatVendorAdapter["transport"], response: ChatResponse): ChatResponse => {
    settleTaskWire(directLease, response.usage, protocol);
    dumpResponse(trace, { transport: protocol, ok: true, text: response.text, thinking: response.thinking,
      toolCalls: response.toolCalls, usage: response.usage, raw: response.raw });
    return response;
  };
  try {
    if (cancellation.signal.aborted) throw abortReason(cancellation.signal);
    const payload = prepare();
    endpoint = payload.endpoint;
    sensitiveNative ||= containsOpaqueCompaction(payload.body);
    trace = dumpRequest({ transport: input.adapter.transport, endpoint: payload.endpoint, body: payload.body },
      input.persistDiagnostics !== false && !sensitiveNative);
    // Prepared execution owns its own, per-attempt wire reservation in guardedFetch.
    if (!preparedFetch && currentTaskModelBudget() && input.adapter.transport !== "ollama-native") {
      const bound = payload.body.cachedContent === undefined ? serializedOutputCap(payload.body, input.adapter.transport) : undefined;
      directLease = reserveTaskWire(JSON.stringify(payload.body), bound, cancellation.signal);
    }
    if (input.adapter.transport === "ollama-native") {
      if (!preparedFetch || payload.endpoint !== resolveOllamaNativeEndpoint(input.config.baseUrl).url) {
        throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Ollama 本地请求地址不匹配");
      }
      const headers = new Headers(payload.headers);
      for (const name of [...headers.keys()]) if (!["content-type", "accept"].includes(name)) headers.delete(name);
      const response = await preparedFetch(payload.endpoint, {
        method: "POST", body: JSON.stringify(payload.body), headers,
        signal: cancellation.signal, redirect: "error", credentials: "omit",

      });
      if (!response.ok || !response.body || !/^application\/(?:x-)?ndjson(?:[;\s]|$)/i.test(response.headers.get("content-type") ?? "")) {
        await response.body?.cancel();
        throw Object.assign(new Error("Ollama 流式响应无效"), { status: response.status });
      }
      const result = await parseOllamaChatStream(response.body, cancellation.signal,
        delta => dispatch({ type: "text_delta", delta }), delta => dispatch({ type: "reasoning_delta", delta }));
      active();
      flush();
      // Only terminal, fully decoded calls may be emitted. Cancellation or
      // truncated/malformed data before the terminal frame has no tool authority.
      for (const [index, call] of result.toolCalls.entries()) {
        dispatch({ type: "tool_call_start", index, id: call.id, nameDelta: call.name });
        dispatch({ type: "tool_call_arguments_delta", index, id: call.id, delta: call.arguments });
        dispatch({ type: "tool_call_end", index, id: call.id });
      }
      if (result.usage) dispatch({ type: "usage", inputTokens: result.usage.input, outputTokens: result.usage.output });
      dispatch({ type: "finish", reason: result.finishReason });
      return success("ollama-native", result);
    }
    if (input.adapter.transport === "google-genai") {
      const response = await (transportFetch ?? globalThis.fetch)(payload.endpoint, {
        method: "POST", body: JSON.stringify(payload.body), headers: payload.headers,
        signal: cancellation.signal, redirect: "error",
      });
      if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
        await response.body?.cancel();
        throw Object.assign(new Error("Gemini 流式响应无效"), { status: response.status });
      }
      const state = new GoogleStreamState();
      const unverified: Array<{ visible: string; thought: string }> = [];
      let bufferedBytes = 0;
      for await (const frame of parseSseFrames(response.body)) {
        active();
        bufferedBytes += Buffer.byteLength(frame.data, "utf8");
        if (bufferedBytes > 8 * 1024 * 1024)
          throw new AgentRuntimeError("E_MODEL_RESPONSE_PARSE_FAILED", "Gemini 流式响应超出待校验上限");
        const delta = state.consume(JSON.parse(frame.data));
        if (delta.visible || delta.thought) unverified.push(delta);
      }
      active();
      const result = state.finish(input.config);
      // Google may report SAFETY after sending earlier text, thoughts or calls.
      // A blocked/error stream must not expose any speculative data to Renderer or tools.
      if (result.refusal) dispatch({ type: "refusal", reason: result.refusal });
      else {
        for (const delta of unverified) {
          if (delta.thought) dispatch({ type: "reasoning_delta", delta: delta.thought });
          if (delta.visible) dispatch({ type: "text_delta", delta: delta.visible });
        }
        flush();
      }
      for (const [index, call] of result.toolCalls.entries()) {
        dispatch({ type: "tool_call_start", index, id: call.id, nameDelta: call.name });
        dispatch({ type: "tool_call_arguments_delta", index, id: call.id, delta: call.arguments });
        dispatch({ type: "tool_call_end", index, id: call.id });
      }
      if (result.usage) dispatch({ type: "usage", inputTokens: result.usage.input, outputTokens: result.usage.output,
        cachedInputTokens: result.usage.cachedInput });
      dispatch({ type: "finish", reason: result.finishReason });
      return success("google-genai", result);
    }
    if (input.adapter.transport === "openai" || input.adapter.transport === "responses") {
      const isResponses = input.adapter.transport === "responses";
      const factory = isResponses ? deps.responses : deps.openAI;
      const events = await factory.call(deps, {
        client: { ...(isResponses ? deriveResponsesClientConfig : deriveOpenAIClientConfig)(payload.endpoint, input.config.apiKey),
          ...(transportFetch ? { fetch: transportFetch, logLevel: "off" as const } : {}) },
        body: payload.body, signal: cancellation.signal,
      });
      let lastChunk: unknown = null;
      let terminal: Record<string, unknown> | undefined;
      for await (const frame of events) {
        if (isResponses) {
          const completed = responsesTerminalResponse(frame);
          if (completed) terminal = completed;
        } else lastChunk = frame;
        for (const patch of (isResponses ? normalizeResponsesEvent : normalizeOpenAIChunk)(frame)) dispatch(patch);
      }
      active();
      flush();
      const response = collected.finalize(isResponses ? terminal : lastChunk);
      if (!isResponses) return success("openai", response);
      const outputs = terminal !== undefined && Array.isArray(terminal.output) ? terminal.output : undefined;
      const replayable = outputs !== undefined ? {
        ...response, assistantMessage: { ...response.assistantMessage, rawAssistant: outputs },
      } : response;
      return success("responses", replayable);
    }
    const style = (input.adapter.capability.anthropicAuthStyle ?? input.adapter.capability.authStyle) === "bearer" ? "bearer" : "x-api-key";
    const beta = payload.headers?.["anthropic-beta"];
    if (beta && !beta.split(",").every(value => ["context-management-2025-06-27", "compact-2026-01-12", "extended-cache-ttl-2025-04-11"].includes(value.trim()))) {
      throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "无法验证 Anthropic beta 请求配置");
    }
    const options = deriveAnthropicClientConfig(payload.endpoint, input.config.apiKey, style, transportFetch);
    const source = await deps.anthropic({
      client: { ...options, ...(transportFetch ? { fetch: options.fetch ?? transportFetch, logLevel: "off" as const } : {}) },
      body: payload.body, signal: cancellation.signal, ...(beta ? { beta } : {}),
    });
    const parser = new AnthropicEventNormalizer();
    try {
      for await (const frame of source.events) {
        for (const patch of parser.normalize(frame)) dispatch(patch);
      }
      flush();
    } catch (cause) {
      // 等待 SDK 后台读取收尾，再交还本次执行的资源。
      try { await source.finalMessage(); } catch { /* 继续抛出最初的异常。 */ }
      throw cause;
    }
    const terminal = await source.finalMessage();
    active();
    const response = reconcileAnthropicTerminal(collected.snapshot(), terminal, input.adapter, input.onDiagnostic);
    return success("anthropic", response);
  } catch (cause) {
    const code = deadlineExpired ? "E_MODEL_REQUEST_TIMEOUT" : input.signal?.aborted ? "MEMORY_CONTEXT_CANCELLED"
      : cause instanceof ProviderProtocolError || cause instanceof AgentRuntimeError ? cause.code
      : connectionLost(cause) ? "E_MODEL_CONNECTION_LOST" : "E_MODEL_REQUEST_FAILED";
    const description = preparedFetch || sensitiveNative ? code : describeModelError(cause);
    // Only error names and codes along the cause chain (e.g. APIConnectionError <- TypeError <- ECONNRESET), never messages.
    if (preparedFetch || sensitiveNative) console.error("[model-request] 流式请求失败:", code, causeCodes(cause));
    else console.error("[image-send] 流式请求失败:", `\n  model id: ${input.model}`,
      `\n  baseUrl: ${endpoint || "请求未发出"}`, `\n  error: ${description}`);
    if (trace) dumpResponse(trace, { transport: input.adapter.transport, ok: false, raw: null, error: description });
    if (deadlineExpired) throw new AgentRuntimeError("E_MODEL_REQUEST_TIMEOUT", "模型响应超时，请稍后重试。", { cause });
    if (input.signal?.aborted) throw abortReason(input.signal);
    if (cause instanceof ProviderProtocolError || cause instanceof AgentRuntimeError || isTaskModelBudgetError(cause)) throw cause;
    if (code === "E_MODEL_CONNECTION_LOST") throw new AgentRuntimeError(code, "模型服务连接中断。", { cause });
    throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "模型服务请求失败。", { cause });
  } finally {
    directLease?.settle();
    if (alarm !== undefined) clearTimeout(alarm);
    input.signal?.removeEventListener("abort", relay);
  }
}

export { causeCodes };
