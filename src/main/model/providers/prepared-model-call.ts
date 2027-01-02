import { authorizeDetachedContinuations, markCompletedHistory } from "./native-continuation";
import { markSent, noteHttpStatus, attachWireFailure, discardHttpFailureForRetry } from "./wire-attempt";
import {readProjectedEvidenceMetadata,type ProjectedEvidenceMetadata} from "../../../shared/evidence/untrusted-memory";
import { recordLlmSpan } from "../../base/telemetry";
import { createDynamicRequestTail } from "../prompt/dynamic-request-tail";
import { isLocalModelEndpoint } from "../../../shared/custom-endpoint-state";
import { resolveGoogleGenAiEndpoint, resolveOllamaNativeEndpoint } from "../../../shared/api-endpoint";
import {requestProviderIdentity} from "./request-provider-identity";
import { createHash } from "node:crypto";
import { Agent, type Dispatcher } from "undici";
import { contextFail, type JsonValue, type PreparedRequest, type RequestIdentity } from "../context/context-contracts";
import { AgentRuntimeError } from "../errors/agent-runtime-error";
import { connectionLost } from "./connection-lost";
import { copyResponseJson } from "./response-request-snapshot";
import { getVendorRuntimeSettings } from "./runtime-settings";
import { streamPreparedChatWithSdk, type SdkStreamRunInput } from "./sdk-stream/runtime";
import { assertLocalOllamaModel, getOllamaDirectDispatcher } from "./ollama-native-guard";
import { OllamaNativeAdapter } from "./ollama-adapter";
import { readManagedGoogleCache } from "./google-managed-cache";
import { capTaskModelOutput, reserveTaskWire, settleTaskWire } from "./task-budget-wire";
import { isTaskModelBudgetError } from "../context/task-model-budget";
import type { UnifiedStreamDelta } from "./sdk-stream/types";
import type { ChatMessage, ChatRequest, ChatResponse, ChatVendorAdapter, Transport, VendorConfig } from "./types";

/** Main-only counting view. Authentication headers and credentials never enter this object. */
export type PreparedModelCall = Readonly<{
  request: PreparedRequest;
  endpoint: string;
  serializedBody: string;
}>;
export interface PreparedModelCallInput {
  wireAttempt?: object;
  prepared: PreparedModelCall;
  config: VendorConfig;
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * Main final network gate, invoked only after actual SDK bytes are checked. It runs again before every
   * retry of a dropped connection (attempt > 0), so a retry is admitted under the same checks as the first send.
   */
  guardSend?: (send:()=>Promise<Response>, attempt:number)=>Promise<Response>;
  /** Secondary leased operations issue at most one wire request. */
  allowRetries?: boolean;
  /** Main-issued one-use observation batch: called only for an actual transport, after all prior checks. */
  beforeActualDelivery?:()=>void;
  onDelta?: (delta: UnifiedStreamDelta) => void;
  onDiagnostic?: SdkStreamRunInput["onDiagnostic"];
  onModelExecution?: (phase: "start" | "end", terminal?: "completed" | "failed" | "cancelled") => void;
  /** Silence limits; tests shorten them. Defaults are MODEL_IDLE_DEFAULTS. */
  idle?: Readonly<{ headersMs: number; bodyMs: number }>;
}
/**
 * How long a model request may stay silent. A provider that never answers, or a stream that stops sending
 * bytes, otherwise held the run until the total request limit (10 minutes). Reasoning models stream their
 * thinking or keep-alive bytes, and any byte resets the body limit.
 */
export const MODEL_IDLE_DEFAULTS = Object.freeze({ headersMs: 120_000, bodyMs: 300_000 });
/** Cold local model loads (Ollama / LM Studio / llama.cpp) can take >120s before sending headers. */
export const LOCAL_MODEL_IDLE_DEFAULTS = Object.freeze({ headersMs: 300_000, bodyMs: 300_000 });

export { isLocalModelEndpoint };
export function resolveModelIdleDefaults(config: Pick<VendorConfig, "provider" | "baseUrl">): Readonly<{ headersMs: number; bodyMs: number }> {
  return isLocalModelEndpoint(config) ? LOCAL_MODEL_IDLE_DEFAULTS : MODEL_IDLE_DEFAULTS;
}
const IDLE_REASON = "Model stream idle";
export interface PreparedModelCallOptions {
  /** Index of the current canonical user turn, before evidence or runtime tails are inserted. */
  completedHistoryEnd?: number;
  authorizeContinuation?: (message: ChatMessage) => boolean;
  /** Only the composition owner can attach evidence. Not a ChatRequest or vendor parameter. */
  evidence?:readonly import("../../../shared/evidence/untrusted-memory").PreparedEvidenceV1[];
  /** The Main frame's established required permits and its guard without those
   * permit reads. Delegate them to the original byte-matched witnesses only
   * when every required permit is present in this actual request. */
  requiredEvidence?: Readonly<{
    permits:readonly import("../../../shared/evidence/untrusted-memory").PreparedEvidenceV1[];
    validateIndependentCurrent:()=>void;
  }>;
  /** Main-only ephemeral content, not a caller chat field. */
  dynamicTail?: string;
  /** Main supplies the live grant/profile revision check. Never serialized into the counting frame. */
  validateCurrent?: () => void;
  /** Trusted Main run policy; captured privately and never read from the dispatch DTO or prompt. */
  persistDiagnostics?: boolean;
  /** Effective Main-approved native context for this exact run, not a profile edit. */
  ollamaContextTokens?: number;
}
interface PrivateCall {
  adapter: ChatVendorAdapter;
  config: VendorConfig;
  sourceConfig: VendorConfig;
  headers: Record<string, string>;
  validateCache?: () => void;
  fingerprint: string;
  runtimeFingerprint: string;
  adapterFingerprint: string;
  buildRequest: ChatVendorAdapter["buildRequest"];
  buildStreamRequest: ChatVendorAdapter["buildStreamRequest"];
  buildNativeRequest?: OllamaNativeAdapter["buildNativeRequest"];
  parseResponse: ChatVendorAdapter["parseResponse"];
  validateCurrent?: () => void;
  persistDiagnostics: boolean;
  evidenceMetadata:readonly ProjectedEvidenceMetadata[];
  consumed: boolean;
}
const calls = new WeakMap<PreparedModelCall, PrivateCall>();
export function preparedEvidenceMetadata(prepared:PreparedModelCall):readonly ProjectedEvidenceMetadata[] {
  return calls.get(prepared)?.evidenceMetadata??[];
}
class RetrievalEvidenceRevoked extends Error {
  constructor(){super("RETRIEVAL_EVIDENCE_REVOKED");}
}
const changed = (): never => contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
const unsupported = (): never => contextFail("MEMORY_CONTEXT_COUNTER_UNSUPPORTED");
const copy = <T>(value: T): T => copyResponseJson(value, true, unsupported);
function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(copy(value))).digest("hex");
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function adapterFingerprint(adapter: ChatVendorAdapter): string {
  return fingerprint({ id: adapter.id, transport: adapter.transport, capability: adapter.capability });
}
function cancelled(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError");
}
function check(call: PrivateCall, config: VendorConfig, signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelled(signal);
  call.validateCurrent?.();
  call.validateCache?.();
  try {
    if (fingerprint(call.sourceConfig) !== call.fingerprint
      || fingerprint(config) !== call.fingerprint
      || fingerprint(getVendorRuntimeSettings()) !== call.runtimeFingerprint
      || adapterFingerprint(call.adapter) !== call.adapterFingerprint
      || call.adapter.buildRequest !== call.buildRequest
      || call.adapter.buildStreamRequest !== call.buildStreamRequest
      || (call.adapter instanceof OllamaNativeAdapter ? call.adapter.buildNativeRequest : undefined) !== call.buildNativeRequest
      || call.adapter.parseResponse !== call.parseResponse) changed();
  } catch { changed(); }
  if (signal?.aborted) throw cancelled(signal);
}

/** Inspect only protocol input positions: a schema property named `type` is not a content block. */
function inputTypes(body: Record<string, unknown>, transport: Transport, cachedTools = false): string[] {
  const found = new Set<string>(["text"]);
  if (Array.isArray(body.tools) && body.tools.length) found.add("function-tools");
  if (transport === "ollama-native") {
    if (!Array.isArray(body.messages)) unsupported();
    for (const message of body.messages as unknown[]) {
      if (!message || typeof message !== "object" || Array.isArray(message)) unsupported();
      const entry = message as Record<string, unknown>;
      if (typeof entry.content !== "string" || !["system", "user", "assistant", "tool"].includes(String(entry.role))) unsupported();
      if (entry.images !== undefined) {
        if (!Array.isArray(entry.images) || entry.images.some(image => typeof image !== "string" || !image)) unsupported();
        if ((entry.images as unknown[]).length) found.add("image");
      }
      if (entry.tool_calls !== undefined) {
        if (!Array.isArray(entry.tool_calls)) unsupported();
        if ((entry.tool_calls as unknown[]).length) found.add("function-tools");
      }
      if (entry.role === "tool") found.add("function-tools");
    }
    return ["text", "function-tools", "image"].filter(type => found.has(type));
  }
  if (transport === "google-genai") {
    if (!Array.isArray(body.contents)) unsupported();
    if (cachedTools) found.add("function-tools");
    const inspectParts = (content: unknown): void => {
      const parts = (content as { parts?: unknown } | null)?.parts;
      if (!Array.isArray(parts)) return unsupported();
      for (const part of parts) {
        if (!part || typeof part !== "object" || Array.isArray(part)) unsupported();
        if (part.inlineData) found.add("image");
        else if (part.functionCall || part.functionResponse) found.add("function-tools");
        else if (typeof part.text !== "string") unsupported();
      }
    };
    if (body.systemInstruction) inspectParts(body.systemInstruction);
    for (const content of body.contents as unknown[]) inspectParts(content);
    return ["text", "function-tools", "image"].filter(type => found.has(type));
  }
  const blocks = (value: unknown): void => {
    if (value === undefined || value === null || typeof value === "string") return;
    if (!Array.isArray(value)) unsupported();
    for (const item of value as unknown[]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) unsupported();
      const block = item as Record<string, unknown>;
      switch (block.type) {
        case "text": case "input_text": case "output_text": case "refusal":
        case "thinking": case "redacted_thinking": case "reasoning": case "reasoning_details": break;
        case "compaction":
          if (transport !== "anthropic" || (block.content !== null && typeof block.content !== "string")) unsupported();
          break;
        case "image": case "image_url": case "input_image": found.add("image"); break;
        case "tool_use": found.add("function-tools"); break;
        case "tool_result": found.add("function-tools"); blocks(block.content); break;
        default: unsupported();
      }
    }
  };
  if (transport === "responses") {
    if (typeof body.input === "string") return [...found];
    if (!Array.isArray(body.input)) unsupported();
    for (const item of body.input as Record<string, unknown>[]) {
      if (item.type === "function_call") found.add("function-tools");
      else if (item.type === "function_call_output") { found.add("function-tools"); blocks(item.output); }
      else if (item.type === "reasoning") continue;
      else if (item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content) continue;
      else if (item.type === "message" || item.type === undefined && typeof item.role === "string") blocks(item.content);
      else unsupported();
    }
  } else {
    if (!Array.isArray(body.messages)) unsupported();
    for (const message of body.messages as Record<string, unknown>[]) {
      blocks(message.content);
      if (message.role === "tool" || Array.isArray(message.tool_calls) && message.tool_calls.length) found.add("function-tools");
    }
  }
  return ["text", "function-tools", "image"].filter(type => found.has(type));
}

/** Prepare exactly once, after prompt layers/cache hints. No credential lookup or model call occurs here. */
export function prepareModelCall(
  adapter: ChatVendorAdapter,
  request: ChatRequest,
  config: VendorConfig,
  identity: RequestIdentity,
  options: PreparedModelCallOptions = {},
): PreparedModelCall {
  options.validateCurrent?.();
  const detached = capTaskModelOutput(copy(request), adapter.transport), detachedConfig = copy(config), detachedIdentity = copy(identity);
  authorizeDetachedContinuations(detached.messages, options.authorizeContinuation);
  if (options.completedHistoryEnd !== undefined) markCompletedHistory(detached.messages, options.completedHistoryEnd);
  if (detached.model !== detachedConfig.model || detachedIdentity.model !== detached.model
    || (detachedIdentity.providerId !== adapter.id && detachedIdentity.providerId !== requestProviderIdentity(detachedConfig.baseUrl)) || detachedIdentity.transport !== adapter.transport
    || Object.keys(detachedIdentity).some(key => !["providerId", "model", "transport", "framingVersion"].includes(key))
    || Object.values(detachedIdentity).some(value => typeof value !== "string" || !value || value.length > 1024)
    || !detachedIdentity.framingVersion) unsupported();
  // Exact bytes are admitted and counted once. Recheck every original witness (including SDK
  // retries) and refuse stale bytes rather than editing a counted/native request in place.
  const witnesses=(options.evidence??[]).map(permit=>({permit,message:permit.atSend()})).filter(row=>row.message!==null);
  const required = new Set(options.requiredEvidence?.permits ?? []);
  if ([...required].some(permit=>!witnesses.some(row=>row.permit===permit))) contextFail("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");
  // Never substitute a lookalike or drop a missing permit. If a malformed list
  // repeats one identity, retain the original full guard.
  const independentGuard = options.requiredEvidence && [...required].every(permit=>witnesses.filter(row=>row.permit===permit).length===1)
    ? options.requiredEvidence.validateIndependentCurrent : undefined;
  if(witnesses.length){
    let offset=detached.messages.map(m=>m.role).lastIndexOf("user");if(offset<0)offset=detached.messages.length;
    detached.messages.splice(offset,0,...witnesses.map(row=>({...row.message!})));
  }
  const privateCall: PrivateCall = {
    adapter, config: freeze(detachedConfig), sourceConfig: config, headers: {}, fingerprint: fingerprint(config),
    runtimeFingerprint: fingerprint(getVendorRuntimeSettings()), adapterFingerprint: adapterFingerprint(adapter),
    buildRequest: adapter.buildRequest, buildStreamRequest: adapter.buildStreamRequest, parseResponse: adapter.parseResponse,
    validateCurrent: ()=>{
      (independentGuard ?? options.validateCurrent)?.();
      for(const row of witnesses){
        const now=row.permit.atSend();
        if(!now&&independentGuard&&required.has(row.permit))contextFail("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");
        if(!now||now.role!=="user"||now.content!==row.message!.content)throw new RetrievalEvidenceRevoked();
      }
    },
    // Request and response share this gate. A response may repeat transient telemetry.
    persistDiagnostics: options.persistDiagnostics !== false && !options.dynamicTail && !witnesses.length,
    evidenceMetadata:Object.freeze(witnesses.flatMap(row=>{const metadata=readProjectedEvidenceMetadata(row.message);return metadata?[metadata]:[]})),
    consumed: false,
  };
  if (options.dynamicTail) detached.messages.push(createDynamicRequestTail(options.dynamicTail));
  let http: ReturnType<ChatVendorAdapter["buildRequest"]>;
  const pinnedContext = options.ollamaContextTokens;
  if (pinnedContext !== undefined && adapter.transport !== "ollama-native") return unsupported();
  if (adapter.transport === "ollama-native") {
    if (!(adapter instanceof OllamaNativeAdapter)) return unsupported();
    privateCall.buildNativeRequest = adapter.buildNativeRequest;
    const wireConfig = pinnedContext === undefined ? detachedConfig : { ...detachedConfig,
      ollamaNative: { ...detachedConfig.ollamaNative, numCtx: pinnedContext } };
    if (pinnedContext !== undefined && detachedConfig.ollamaNative?.numCtx !== undefined
      && pinnedContext > detachedConfig.ollamaNative.numCtx) return unsupported();
    http = adapter.buildNativeRequest({ ...detached, stream: detached.stream !== false }, wireConfig);
  } else {
    http = detached.stream === false ? adapter.buildRequest(detached, detachedConfig)
      : adapter.buildStreamRequest({ ...detached, stream: true }, detachedConfig);
  }
  const endpoint = new URL(http.url);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) unsupported();
  const body: unknown = JSON.parse(http.body);
  if (!body || typeof body !== "object" || Array.isArray(body)) unsupported();
  // Snapshot validation must not reorder the actual serializer bytes.
  copy(body);
  const wire = body as Record<string, JsonValue>;
  if (adapter.transport === "google-genai") {
    if (endpoint.href !== resolveGoogleGenAiEndpoint(detachedConfig.baseUrl, detached.model, detached.stream !== false).url
      || "model" in wire || "stream" in wire) unsupported();
  } else if (wire.model !== detached.model || wire.stream !== (detached.stream !== false)) unsupported();
  if (adapter.transport === "ollama-native") {
    if (endpoint.href !== resolveOllamaNativeEndpoint(detachedConfig.baseUrl).url) unsupported();
    if (Object.keys(http.headers).some(name => !["content-type", "accept"].includes(name.toLowerCase()))) unsupported();
  }
  if (JSON.stringify(wire) !== http.body) unsupported();
  const outputBounds = ["max_tokens", "max_output_tokens", "max_completion_tokens"]
    .flatMap(key => wire[key] === undefined ? [] : [wire[key]]);
  if (adapter.transport === "google-genai") {
    const googleBound = (wire.generationConfig as { maxOutputTokens?: JsonValue } | undefined)?.maxOutputTokens;
    if (googleBound !== undefined) outputBounds.push(googleBound);
  }
  if (adapter.transport === "ollama-native") {
    const options = wire.options;
    if (!options || typeof options !== "object" || Array.isArray(options)) return unsupported();
    const bound = options.num_predict;
    if (!Number.isSafeInteger(bound) || (bound as number) < 1 || (pinnedContext !== undefined
      && (options.num_ctx !== pinnedContext || (bound as number) >= pinnedContext))) unsupported();
    outputBounds.push(bound);
  }
  if (outputBounds.some(value => !Number.isSafeInteger(value) || (value as number) < 0)) unsupported();
  let cache: ReturnType<typeof readManagedGoogleCache>;
  if (adapter.transport === "google-genai" && wire.cachedContent !== undefined) {
    try { cache = readManagedGoogleCache(wire, detachedConfig); } catch { unsupported(); }
    if (!cache) unsupported();
    privateCall.validateCache = () => {
      try {
        const live = readManagedGoogleCache(wire, detachedConfig);
        if (!live || live.tokenCount !== cache?.tokenCount || live.hasTools !== cache?.hasTools) changed();
      } catch { changed(); }
    };
  }
  const prepared: PreparedModelCall = freeze({
    request: { ...detachedIdentity, body: wire, inputTypes: inputTypes(wire, adapter.transport, cache?.hasTools),
      ...(cache ? { cachedInputTokens: cache.tokenCount } : {}),
      ...(outputBounds.length ? { maxOutputTokens: Math.max(...outputBounds as number[]) } : {}) },
    endpoint: endpoint.href, serializedBody: http.body,
  });
  privateCall.headers = freeze(copy(http.headers));
  check(privateCall, config);
  calls.set(prepared, privateCall);
  return prepared;
}

/** Delays before each retry of a model request whose connection was lost before any response arrived. */
const CONNECTION_RETRY_DELAYS_MS = [1_000, 3_000];
/**
 * Provider answers that only say "not now": rate limited (429), a gateway or upstream that is briefly unavailable
 * (502/503/504), and Anthropic's overloaded (529). Nothing was generated, so the same request is sent again, at most
 * twice like a dropped connection. 500 and every 4xx other than 429 are real failures and are reported at once.
 */
const TEMPORARY_PROVIDER_STATUSES = new Set([429, 502, 503, 504, 529]);
const PROVIDER_RETRY_DELAYS_MS = [2_000, 6_000];
const PROVIDER_RETRY_MAX_WAIT_MS = 20_000;

/** How long to wait before retry `attempt` (0-based): the provider's Retry-After (seconds or a date) when given, capped. */
export function providerRetryDelayMs(attempt: number, retryAfter: string | null, now = Date.now()): number {
  const fallback = PROVIDER_RETRY_DELAYS_MS[Math.min(attempt, PROVIDER_RETRY_DELAYS_MS.length - 1)]!;
  const text = retryAfter?.trim();
  if (!text) return fallback;
  const asked = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  if (!Number.isFinite(asked)) return fallback;
  return Math.min(Math.max(0, Math.round(asked)), PROVIDER_RETRY_MAX_WAIT_MS);
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
let modelPool: Agent | undefined;
/** Where Node's fetch and the undici package keep a dispatcher installed with setGlobalDispatcher. */
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
/**
 * One pool for model requests that keeps an idle connection for 20 s (providers close idle ones at about
 * 30 s). Node's default of 4 s closed it during every tool round, so each round paid a new TLS handshake,
 * which on an unstable network or behind a proxy is where requests failed. Node fills the slot itself with
 * a plain Agent the first time anything builds a Request, so a plain Agent there is that default and is
 * replaced; any other dispatcher (a proxy, a test mock) was installed on purpose and still wins.
 * Reading the slot never installs one.
 */
function modelConnectionPool(): Dispatcher {
  const installed = (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER] as Dispatcher | undefined;
  if (installed && installed.constructor.name !== "Agent") return installed;
  return modelPool ??= new Agent({ keepAliveTimeout: 20_000, keepAliveMaxTimeout: 20_000 });
}
/** Must be called by Main's context.dispatch single-use permit callback; it grants no memory authority itself. */
export async function dispatchPreparedModelCall(input: PreparedModelCallInput): Promise<ChatResponse> {
  input = { ...input };
  const call = calls.get(input.prepared) ?? changed();
  if (call.consumed) changed();
  check(call, input.config, input.signal);
  call.consumed = true;
  let started = false;
  let dispatched = false;
  let previousAttempt: { startedAtMs: number; durationMs: number; errorType?: string } | undefined;
  let terminal: "completed" | "failed" | "cancelled" = "failed";
  let boundaryError: unknown;
  let wireLease: ReturnType<typeof reserveTaskWire>;
  let idleExpired = false;
  const limits = input.idle ?? resolveModelIdleDefaults(input.config);
  const wireAttempt = input.wireAttempt;
  const delegate = globalThis.fetch;
  const observe = (phase: "start" | "end", result?: typeof terminal): void => {
    try {
      // TypeScript permits async callbacks where a void callback is expected.
      void Promise.resolve(input.onModelExecution?.(phase, result)).catch(() => {});
    } catch { /* Observability cannot alter dispatch/settlement. */ }
  };
  const guardedFetch: typeof fetch = async (source, init) => {
    try {
      // A redirect must not forward the prompt outside the authenticated endpoint.
      const outgoing = new Request(source, { ...init, redirect: "error", ...(call.adapter.transport === "ollama-native" ? { credentials: "omit" } : {}) });
      // SDK defaults assume protocol-specific auth. The existing adapter owns the
      // actual endpoint auth policy (including x-api-key on OpenAI-compatible APIs).
      outgoing.headers.delete("authorization");
      outgoing.headers.delete("x-api-key");
      outgoing.headers.delete("x-goog-api-key");
      if (call.adapter.transport === "ollama-native") {
        // This driver is explicitly unauthenticated local egress. Do not carry
        // unknown proxy or session headers, even when introduced by an SDK.
        for (const name of [...outgoing.headers.keys()]) outgoing.headers.delete(name);
      }
      for (const [name, value] of Object.entries(call.headers)) outgoing.headers.set(name, value);
      if (started || outgoing.method !== "POST" || outgoing.url !== input.prepared.endpoint
        || await outgoing.clone().text() !== input.prepared.serializedBody) changed();
      check(call, input.config, input.signal);
      if (outgoing.signal.aborted) throw cancelled(outgoing.signal);
      if (call.adapter.transport === "ollama-native") {
        // Model-name-only proof is not a chat send. Complete it before obtaining the
        // fresh Main content claim so it cannot insert an await between claim and egress.
        const wireContext = (input.prepared.request.body.options as { num_ctx?: number }).num_ctx;
        const savedContext = call.config.ollamaNative?.numCtx;
        const requestedContext = wireContext === undefined || savedContext === undefined ? wireContext ?? savedContext : Math.max(wireContext, savedContext);
        await assertLocalOllamaModel(call.config.baseUrl, call.config.model, outgoing.signal, delegate, requestedContext);
        check(call, input.config, input.signal);
        if (outgoing.signal.aborted) throw cancelled(outgoing.signal);
      }
      const invoke=()=>{
        if(started)changed();
        check(call,input.config,input.signal);
        if(outgoing.signal.aborted)throw cancelled(outgoing.signal);
        if(outgoing.signal.aborted)throw cancelled(outgoing.signal);
        return attemptOnce(outgoing);
      };
      // Node's RequestInit types lag the undici package; the dispatcher option is the same at runtime.
      // Each attempt has its own silence watchdog: headers must arrive within headersMs, and once the body
      // streams, every chunk restarts bodyMs. Silence aborts only this attempt's connection.
      const attemptOnce=async(request:Request)=>{
        const watchdog=new AbortController();
        let timer:ReturnType<typeof setTimeout>|undefined;
        const arm=(ms:number)=>{ clearTimeout(timer); timer=setTimeout(()=>{ idleExpired=true; watchdog.abort(new DOMException(IDLE_REASON,"TimeoutError")); },ms); };
        const watched=new Request(request,{signal:AbortSignal.any([request.signal,watchdog.signal])});
        arm(limits.headersMs);
        let response:Response;
        try {
          // Guarded context/permission claims surround this call. Reserve only at the actual
          // wire attempt; a retry never reuses the prior possibly-billed debit.
          wireLease?.settle();
          wireLease = reserveTaskWire(input.prepared.serializedBody, input.prepared.request.maxOutputTokens,
            request.signal, input.prepared.request.cachedInputTokens);
          if(!started){
            started=true; observe("start");
            check(call,input.config,input.signal);
            if(outgoing.signal.aborted)throw cancelled(outgoing.signal);
          }
          // The caller records the terminal attempt. Only close a prior attempt
          // when a new send actually passes all permission and budget checks.
          if (previousAttempt) recordLlmSpan({
            ...previousAttempt, providerName: input.config.provider, model: input.prepared.request.model,
            status: "error",
          });
          previousAttempt = { startedAtMs: Date.now(), durationMs: 0 };
          input.beforeActualDelivery?.();
          markSent(wireAttempt);
          dispatched=true;
          response = await delegate(watched, { dispatcher: call.adapter.transport === "ollama-native"
          ? getOllamaDirectDispatcher() : modelConnectionPool() } as unknown as RequestInit);
          previousAttempt.errorType = noteHttpStatus(wireAttempt, response.status);
        }
        catch(error){ clearTimeout(timer); throw error; }
        finally {
          if (previousAttempt) previousAttempt.durationMs = Math.max(0, Date.now() - previousAttempt.startedAtMs);
        }
        idleExpired=false;
        if(!response.body){ clearTimeout(timer); return response; }
        arm(limits.bodyMs);
        const reader=response.body.getReader();
        // One rejection per response, not one abort listener per chunk (long replies piled them up).
        const silenced=new Promise<never>((_resolve,reject)=>{
          if(watchdog.signal.aborted)reject(watchdog.signal.reason);
          else watchdog.signal.addEventListener("abort",()=>reject(watchdog.signal.reason),{once:true});
        });
        silenced.catch(()=>{});
        const body=new ReadableStream<Uint8Array>({
          async pull(controller){
            try{
              const next=await Promise.race([reader.read(),silenced]);
              if(next.done){ clearTimeout(timer); controller.close(); return; }
              arm(limits.bodyMs);
              controller.enqueue(next.value);
            }catch(error){ clearTimeout(timer); void reader.cancel(error).catch(()=>{}); controller.error(error); }
          },
          cancel(reason){ clearTimeout(timer); return reader.cancel(reason); },
        });
        return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
      };
      // A model call has no side effect outside the provider, so a request whose connection dropped before
      // any response is sent again (twice at most); once a response has started it is never replayed.
      // Each retry passes the send gate again, so memory forgotten during the wait is never sent.
      const spares=input.allowRetries === false || call.adapter.transport === "ollama-native"
        ? [] : CONNECTION_RETRY_DELAYS_MS.map(()=>outgoing.clone());
      const gate=(run:()=>Promise<Response>,attempt:number)=>input.guardSend?input.guardSend(run,attempt):run();
      for(let attempt=0;;attempt++){
        try{
          const answered=await gate(attempt===0?invoke:()=>{
            check(call,input.config,input.signal);
            if(outgoing.signal.aborted)throw cancelled(outgoing.signal);
            return attemptOnce(spares[attempt-1]);
          },attempt);
          if(!TEMPORARY_PROVIDER_STATUSES.has(answered.status)||attempt>=spares.length||outgoing.signal.aborted)return answered;
          // The original retry policy has elected to discard this answer. A
          // subsequent denied retry is not a terminal HTTP response.
          discardHttpFailureForRetry(wireAttempt);
          const wait=providerRetryDelayMs(attempt,answered.headers.get("retry-after"));
          await answered.body?.cancel().catch(()=>undefined);
          await pause(wait,outgoing.signal);
          check(call,input.config,input.signal);
          if(outgoing.signal.aborted)throw cancelled(outgoing.signal);
          continue;
        }catch(error){
          // A provider that never started answering is treated like a dropped connection: nothing was shown yet.
          if(attempt>=spares.length||!(connectionLost(error)||idleExpired)||outgoing.signal.aborted)throw error;
          idleExpired=false;
          await new Promise(resolve=>setTimeout(resolve,CONNECTION_RETRY_DELAYS_MS[attempt]));
          check(call,input.config,input.signal);
          if(outgoing.signal.aborted)throw cancelled(outgoing.signal);
        }
      }
    } catch (error) {
      boundaryError = error;
      throw error;
    }
  };
  try {
    const streaming = call.adapter.transport === "google-genai"
      ? new URL(input.prepared.endpoint).searchParams.get("alt") === "sse"
      : input.prepared.request.body.stream === true;
    const response = streaming
      ? await streamPreparedChatWithSdk({
        adapter: call.adapter, config: call.config, model: input.prepared.request.model,
        prepared: { endpoint: input.prepared.endpoint, body: input.prepared.request.body, headers: call.headers },
        fetch: guardedFetch, timeoutMs: input.timeoutMs, signal: input.signal, onDelta: input.onDelta, onDiagnostic: input.onDiagnostic,
        persistDiagnostics: call.persistDiagnostics,
      })
      : await nonStreaming(input, call, guardedFetch);
    if (input.signal?.aborted) throw cancelled(input.signal);
    settleTaskWire(wireLease, response.usage, call.adapter.transport);
    terminal = "completed";
    return response;
  } catch (error) {
    if (input.signal?.aborted) { terminal = "cancelled"; throw cancelled(input.signal); }
    // SDKs wrap custom-fetch errors. Restore a boundary rejection without changing provider errors.
    if (error instanceof AgentRuntimeError && error.code === "E_MODEL_REQUEST_TIMEOUT") throw error;
    if (idleExpired) {
      const seconds = Math.round(Math.max(limits.headersMs, limits.bodyMs) / 1000);
      throw new AgentRuntimeError("E_MODEL_REQUEST_TIMEOUT", `模型服务长时间没有任何响应（超过 ${seconds} 秒），已停止等待。可以稍后重试，或换一个模型。`, { cause: error });
    }
    if (boundaryError instanceof RetrievalEvidenceRevoked || isTaskModelBudgetError(boundaryError) || !dispatched && boundaryError !== undefined) throw boundaryError;
    attachWireFailure(error,input.wireAttempt);
    throw error;
  } finally {
    wireLease?.settle();
    if (started) observe("end", terminal);
  }
}

async function nonStreaming(input: PreparedModelCallInput, call: PrivateCall, fetch: typeof globalThis.fetch): Promise<ChatResponse> {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) abort();
  else input.signal?.addEventListener("abort", abort, { once: true });
  const timer = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Model request timed out", "TimeoutError"));
  }, input.timeoutMs) : undefined;
  try {
    const response = await fetch(input.prepared.endpoint, {
      method: "POST", headers: call.headers, body: input.prepared.serializedBody, signal: controller.signal, redirect: "error",
    });
    if (!response.ok) {
      // The established direct-image fallback recognizes specific provider replies privately.
      // Keep their diagnostic cause internal; do not expose novel native-provider errors.
      const protectedPath = call.adapter.transport === "google-genai" || call.adapter.transport === "ollama-native" || Boolean(call.config.anthropicNative);
      const body = protectedPath ? "" : (await response.text()).slice(0, 200);
      if (protectedPath) await response.body?.cancel().catch(() => undefined);
      const cause = Object.assign(new Error(`HTTP ${response.status}${body ? ": " + body : ""}`), { status: response.status });
      throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", `模型请求失败：HTTP ${response.status}`, { cause });
    }
    const raw = await response.json();
    if (controller.signal.aborted) throw cancelled(controller.signal);
    return call.parseResponse.call(call.adapter, raw, call.config);
  } catch (error) {
    if (timedOut) throw new AgentRuntimeError("E_MODEL_REQUEST_TIMEOUT", "模型响应超时，请稍后重试。", { cause: error });
    if (input.signal?.aborted) throw cancelled(input.signal);
    if (error instanceof AgentRuntimeError) throw error;
    if (connectionLost(error)) throw new AgentRuntimeError("E_MODEL_CONNECTION_LOST", "模型服务连接中断。", { cause: error });
    throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "模型服务请求失败。", { cause: error });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    input.signal?.removeEventListener("abort", abort);
  }
}
