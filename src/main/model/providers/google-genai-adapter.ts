import { nativeContinuationAuthorized } from "./native-continuation";
import { projectSkillRequest } from "../prompt/skill-budget";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { resolveGoogleGenAiEndpoint } from "../../../shared/api-endpoint";
import { authHeaderFor } from "./auth";
import { applyManagedGoogleCache } from "./google-managed-cache";
import { AgentRuntimeError } from "../errors/agent-runtime-error";
import type { ChatMessage, ChatRequest, ChatResponse, ChatVendorAdapter, HttpRequest, ProviderCapability,
  StreamChunk, StreamEvent, TestConnectionResult, ToolCall, ToolExecutionResult, VendorConfig } from "./types";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
function matchesToolArguments(native: unknown, serialized: string): boolean {
  try {
    const args = record(JSON.parse(serialized));
    return args !== undefined && isDeepStrictEqual(native ?? {}, args);
  } catch {
    return false;
  }
}

const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === "string" ? value : "";
const REPLAY_TYPE = "google_genai_part";

function replayOwner(cfg: VendorConfig): string {
  return createHash("sha256").update(JSON.stringify([
    resolveGoogleGenAiEndpoint(cfg.baseUrl, cfg.model, false).url, cfg.provider, cfg.profileId ?? null,
  ])).digest("hex");
}
function outputObject(output: string): RecordValue {
  try { return record(JSON.parse(output)) ?? { output }; }
  catch { return { output }; }
}
function inputParts(content: ChatMessage["content"]): RecordValue[] {
  if (typeof content === "string") return content ? [{ text: content }] : [];
  return (content ?? []).map(part => {
    if (part.type === "text") return { text: part.text };
    const image = /^data:(image\/(?:png|jpeg|webp|heic|heif));base64,([\w+/=]+)$/i.exec(part.image_url.url);
    if (!image) throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Gemini 原生请求只支持本地内联图片");
    return { inlineData: { mimeType: image[1], data: image[2] } };
  });
}
function messagesFor(messages: ChatMessage[], cfg: VendorConfig): { system: RecordValue[]; contents: RecordValue[] } {
  const owner = replayOwner(cfg);
  const system: RecordValue[] = [], contents: Array<{ role: "user" | "model"; parts: RecordValue[] }> = [];
  const outstanding = new Map<string, { name: string; nativeId?: string }>();
  for (const message of messages) {
    if (message.role === "system") { system.push(...inputParts(message.content)); continue; }
    if (message.role === "tool") {
      const id = message.toolCallId ?? "";
      const previous = outstanding.get(id);
      if (!previous) throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Gemini 工具结果缺少对应调用");
      outstanding.delete(id);
      const part = { functionResponse: { name: previous.name, ...(previous.nativeId ? { id: previous.nativeId } : {}),
        response: outputObject(typeof message.content === "string" ? message.content : "") } };
      const last = contents.at(-1);
      if (last?.role === "user" && last.parts.every(item => item.functionResponse !== undefined)) last.parts.push(part);
      else contents.push({ role: "user", parts: [part] });
      continue;
    }
    if (outstanding.size) throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Gemini 工具调用尚未收到完整结果");
    const parts = inputParts(message.content);
    if (message.role === "assistant") {
      const saved = array(message.rawAssistant).map(record);
      const current = saved.length > 0 && saved.every(item =>
        item?.type === REPLAY_TYPE && item.owner === owner && record(item.part) !== undefined);
      if (current) {
        const hydrated = saved.map(item => item!.part as RecordValue);
        const calls = hydrated.map(part => record(part.functionCall)).filter((value): value is RecordValue => value !== undefined);
        if (calls.length !== (message.toolCalls?.length ?? 0)) throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Gemini 续轮工具记录不一致");
        for (const [index, call] of (message.toolCalls ?? []).entries()) {
          const native = calls[index];
          if (native.name !== call.name || !matchesToolArguments(native.args, call.arguments) || (native.id && native.id !== call.id)) {
            throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Gemini 续轮工具记录不一致");
          }
          outstanding.set(call.id, { name: call.name, ...(typeof native.id === "string" ? { nativeId: native.id } : {}) });
        }
        if (nativeContinuationAuthorized(message)) {
          contents.push({ role: "model", parts: hydrated });
          continue;
        }
      }
      for (const call of message.toolCalls ?? []) {
        const args = record(JSON.parse(call.arguments));
        if (!args) throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Gemini 工具参数不是对象");
        parts.push({ functionCall: { name: call.name, args } });
        outstanding.set(call.id, { name: call.name });
      }
    }
    if (parts.length) contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
  }
  if (outstanding.size) throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Gemini 工具调用尚未收到完整结果");
  return { system, contents };
}

const deniedFinish = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII",
  "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "MODEL_ARMOR", "LANGUAGE"]);
function failure(): never {
  throw new AgentRuntimeError("E_MODEL_RESPONSE_PARSE_FAILED", "Gemini 返回了无效或未结束的响应");
}
export class GoogleStreamState {
  private readonly parts: RecordValue[] = [];
  private readonly ratings = new Map<string, NonNullable<ChatResponse["safety"]>["ratings"][number]>();
  private reason = "";
  private blocked = "";
  private responseId = "";
  private readonly localResponseId = randomUUID();
  private usage?: ChatResponse["usage"];

  consume(raw: unknown): { visible: string; thought: string } {
    const value = record(raw);
    if (!value || value.error) failure();
    this.responseId ||= text(value.responseId);
    const feedback = record(value.promptFeedback);
    const candidates = array(value.candidates).map(record);
    const candidate = candidates.find(item => item?.index === 0) ?? candidates[0];
    this.blocked ||= text(feedback?.blockReason);
    const finish = text(candidate?.finishReason);
    if (finish) this.reason = finish;
    if (deniedFinish.has(finish)) this.blocked ||= finish;
    for (const rating of [...array(feedback?.safetyRatings), ...array(candidate?.safetyRatings)]) {
      const entry = record(rating), category = text(entry?.category);
      if (!entry || !category) continue;
      const probability = text(entry.probability), blocked = entry.blocked === true;
      const prior = this.ratings.get(category);
      this.ratings.set(category, { category, ...(probability ? { probability } : {}), ...(blocked || prior?.blocked ? { blocked: true } : {}) });
      if (blocked) this.blocked ||= "SAFETY";
    }
    const usage = record(value.usageMetadata);
    if (typeof usage?.promptTokenCount === "number" && typeof usage.candidatesTokenCount === "number") {
      const count = (key: string): number => typeof usage[key] === "number" ? usage[key] as number : 0;
      this.usage = { input: count("promptTokenCount"), output: count("candidatesTokenCount") + count("thoughtsTokenCount"),
        ...(typeof usage.cachedContentTokenCount === "number" ? { cachedInput: count("cachedContentTokenCount") } : {}) };
    }
    let visible = "", thought = "";
    if (!this.blocked) for (const item of array(record(candidate?.content)?.parts)) {
      const part = record(item);
      if (!part) failure();
      this.parts.push(part);
      if (part.thought === true) thought += text(part.text);
      else visible += text(part.text);
    }
    return { visible, thought };
  }

  finish(cfg?: VendorConfig): ChatResponse {
    const safety: ChatResponse["safety"] = this.ratings.size || this.blocked ? {
      ...(this.blocked ? { blockReason: this.blocked } : {}),
      ratings: [...this.ratings.values()],
    } : undefined;
    const common = { ...(this.usage ? { usage: this.usage } : {}), ...(safety ? { safety } : {}) };
    if (this.blocked) return { ...common, text: "", raw: { safety }, toolCalls: [],
      refusal: this.blocked, finishReason: "content_filter", assistantMessage: { role: "assistant", content: "" } };
    if (!this.reason || this.reason === "FINISH_REASON_UNSPECIFIED") failure();
    const visible = this.parts.filter(part => part.thought !== true).map(part => text(part.text)).join("");
    const thought = this.parts.filter(part => part.thought === true).map(part => text(part.text)).join("");
    const calls: ToolCall[] = [];
    for (const part of this.parts) {
      const call = record(part.functionCall);
      if (!call) continue;
      // Do not run malformed or incompletely streamed calls (argument streaming is not requested).
      const args = record(call.args ?? {});
      const name = text(call.name);
      if (this.reason !== "STOP" || !name || !args || call.willContinue || call.partialArgs) failure();
      const suffix = createHash("sha256").update(JSON.stringify([this.responseId || this.localResponseId, name, calls.length, args])).digest("hex").slice(0, 24);
      const id = text(call.id) || `google_${suffix}`;
      if (calls.some(item => item.id === id)) failure();
      calls.push({ id, name, arguments: JSON.stringify(args) });
    }
    return { ...common, text: visible, thinking: thought || undefined, raw: { safety, finishReason: this.reason }, toolCalls: calls,
      finishReason: calls.length ? "tool_calls" : this.reason === "STOP" ? "stop" : this.reason === "MAX_TOKENS" ? "length" : "unknown",
      assistantMessage: { role: "assistant", content: visible,
        ...(thought ? { thinking: thought } : {}), ...(calls.length ? { toolCalls: calls } : {}),
        ...(cfg && this.parts.length ? { rawAssistant: this.parts.map(part => ({ type: REPLAY_TYPE, owner: replayOwner(cfg), part })) } : {}) } };
  }
}
export class GoogleGenAiAdapter implements ChatVendorAdapter {
  readonly transport = "google-genai" as const;
  constructor(readonly id: string, readonly capability: ProviderCapability) {}
  buildRequest(req: ChatRequest, cfg: VendorConfig): HttpRequest { return this.build(req, cfg, false); }
  buildStreamRequest(req: ChatRequest, cfg: VendorConfig): HttpRequest { return this.build(req, cfg, true); }

  private build(req: ChatRequest, cfg: VendorConfig, streaming: boolean): HttpRequest {
    req=projectSkillRequest(req,"google-genai");
    if (req.model !== cfg.model) throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Gemini 请求模型与档案不符");
    const endpoint = resolveGoogleGenAiEndpoint(cfg.baseUrl, cfg.model, streaming);
    const { system, contents } = messagesFor(req.messages, cfg);
    if (req.googleCachedContent !== undefined) throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "Unmanaged Gemini cache handle is not allowed");
    const forcedTool = req.toolChoiceIntent?.toolName;
    const toolConfig = forcedTool && req.tools?.some(tool => tool.name === forcedTool)
      ? { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [forcedTool] } } : undefined;
    const format = req.structuredOutput;
    const generationConfig = {
      ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.topP !== undefined ? { topP: req.topP } : {}),
      ...((format?.mode === "json_schema" || format?.mode === "json_object") ? { responseMimeType: "application/json" } : {}),
      ...(format?.mode === "json_schema" ? { responseJsonSchema: format.schema } : {}),
    };
    return {
      method: "POST", url: endpoint.url,
      headers: { "Content-Type": "application/json", ...authHeaderFor(this.capability, cfg.apiKey, this.transport) },
      body: JSON.stringify(applyManagedGoogleCache({ ...(system.length ? { systemInstruction: { parts: system } } : {}),
        contents, ...(req.tools?.length ? { tools: [{ functionDeclarations: req.tools.map(tool =>
          ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters })) }] } : {}),
        ...(toolConfig ? { toolConfig } : {}), ...(Object.keys(generationConfig).length ? { generationConfig } : {}) }, cfg)),
    };
  }
  parseResponse(raw: unknown, cfg?: VendorConfig): ChatResponse {
    const result = new GoogleStreamState();
    result.consume(raw);
    return result.finish(cfg);
  }
  parseStreamEvent(event: StreamEvent): StreamChunk | null {
    const parsed = new GoogleStreamState().consume(JSON.parse(event.data));
    // The stateful native runtime gates tool calls on safety/finish and retains signature-bearing parts.
    return parsed.visible || parsed.thought ? { deltaText: parsed.visible, deltaThinking: parsed.thought } : null;
  }
  appendToolResults(messages: ChatMessage[], results: ToolExecutionResult[]): ChatMessage[] {
    return [...messages, ...results.map(({ output, toolCall }): ChatMessage => ({
      role: "tool", name: toolCall.name, content: output, toolCallId: toolCall.id,
    }))];
  }
  async testConnection(cfg: VendorConfig): Promise<TestConnectionResult> {
    const started = Date.now();
    try {
      const request = this.buildRequest({ model: cfg.model, messages: [{ role: "user", content: "Reply OK." }], maxTokens: 64 }, cfg);
      const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body,
        signal: AbortSignal.timeout(25_000), redirect: "error" });
      if (!response.ok) { await response.body?.cancel(); return { ok: false, latency: Date.now() - started, error: `HTTP_${response.status}` }; }
      const result = this.parseResponse(await response.json(), cfg);
      return { ok: !result.refusal && Boolean(result.text), latency: Date.now() - started };
    } catch { return { ok: false, latency: Date.now() - started, error: "MODEL_CONNECTION_TEST_FAILED" }; }
  }
}
