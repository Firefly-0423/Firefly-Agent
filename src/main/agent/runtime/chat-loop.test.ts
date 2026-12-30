import { markSent } from "../../model/providers/wire-attempt";
import * as telemetry from "../../base/telemetry/otel-tracer";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const harnessModel = vi.hoisted(() => vi.fn());
vi.mock("../../base/storage/token-usage-store", () => ({ recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordRequest: vi.fn() }));
vi.mock("../../model/providers", async (original) => ({ ...await original<typeof import("../../model/providers")>(), streamChatWithSdk: harnessModel }));
import { runChatLoop, type ChatLoopOptions } from "./chat-loop";
import { ResponsesAdapter } from "../../model/providers/responses-adapter";
import { createSseReader } from "../../model/providers";
import type { ChatRequest, ChatMessage, ChatResponse, ChatVendorAdapter } from "../../model/providers/types";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { materializeTranscript } from "../loop/conversation-transcript-context";
import { createTranscriptSink, type TranscriptSink } from "../loop/transcript-sink";
import { runAgentLoop } from "../loop/agent-loop";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";

const completed = (text = "Calendar ready", thinking?: string): ChatResponse => ({ text, ...(thinking ? { thinking } : {}), assistantMessage: { role: "assistant", content: text, ...(thinking ? { thinking } : {}) }, toolCalls: [], finishReason: "stop", raw: {}, usage: { input: 28, output: 9 } });
function gateway() {
  const requests: ChatRequest[] = [];
  const build = (request: ChatRequest) => { requests.push(request); return { url: "https://calendar.invalid/model", method: "POST" as const, headers: {}, body: "{}" }; };
  const adapter: ChatVendorAdapter = {
    id: "calendar-gateway", transport: "openai", capability: { id: "calendar-gateway", displayName: "Calendar", transport: "openai", baseUrl: "https://calendar.invalid", authStyle: "bearer", defaultModel: "calendar-model", supportsTools: true, supportsThinking: false, thinkingField: null, cacheStrategy: "none", testStrategy: "text" },
    buildRequest: build, buildStreamRequest: build,
    parseResponse: (raw: any) => completed(raw?.answer ?? "Calendar ready", raw?.reason),
    parseStreamEvent: ({ data }) => data === "[DONE]" ? { done: true } : JSON.parse(data),
    appendToolResults: (messages) => messages, testConnection: async () => ({ ok: true, latency: 0 }),
  };
  return { requests, adapter };
}
const httpStream: NonNullable<ChatLoopOptions["streamChat"]> = async (input) => {
  const http = input.adapter.buildStreamRequest(input.request, input.config);
  const response = await fetch(http.url, { method: "POST", headers: http.headers, body: http.body, signal: input.signal });
  if (!response.ok) throw Object.assign(Error("HTTP " + response.status + " - " + await response.text()), { status: response.status });
  if (response.headers.get("content-type")?.includes("application/json")) return input.adapter.parseResponse(await response.json());
  const parts = { text: "", thinking: "", input: 0, output: 0 };
  for await (const event of createSseReader(input.adapter, response.body!)) {
    const chunk = input.adapter.parseStreamEvent(event);
    if (chunk?.deltaThinking) { parts.thinking += chunk.deltaThinking; input.onDelta?.({ type: "reasoning_delta", delta: chunk.deltaThinking }); }
    if (chunk?.deltaText) { parts.text += chunk.deltaText; input.onDelta?.({ type: "text_delta", delta: chunk.deltaText }); }
    if (chunk?.usage) { parts.input = Math.max(parts.input, chunk.usage.input); parts.output = Math.max(parts.output, chunk.usage.output); }
    if (chunk?.done) break;
  }
  return { ...completed(parts.text, parts.thinking), usage: { input: parts.input, output: parts.output } };
};
const streamResponse = (...chunks: unknown[]) => new Response(chunks.map((chunk) => "data: " + (chunk === "[DONE]" ? chunk : JSON.stringify(chunk)) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
function scenario(patch: Partial<ChatLoopOptions> = {}) {
  const { requests, adapter } = gateway(), emit = vi.fn(), record = vi.fn();
  const options: ChatLoopOptions = { adapter, settings: { provider: "Calendar", baseUrl: "https://calendar.invalid", model: "calendar-model", apiKey: "calendar-key", contextWindowTokens: 256_000 }, messages: [{ role: "user", content: "Read Tuesday" }], soulSystemBaseContent: "CALENDAR_PERSONA", timeoutMs: 30_000, fallbackRevealIntervalMs: 0, onEvent: emit, recordUsage: record, streamChat: httpStream, ...patch };
  return { requests, emit, record, options, run: () => runChatLoop(options) };
}
function sink(patch: Partial<TranscriptSink> = {}): TranscriptSink {
  return { appendSAssistant: vi.fn(async () => "calendar-s-entry"), settleSAssistant: vi.fn(async () => {}), appendAssistant: vi.fn(async () => "calendar-assistant-entry"), appendToolResult: vi.fn(async () => {}), closeInterruption: vi.fn(async () => {}), checkpoint: vi.fn(async () => {}), ...patch };
}
const roots: string[] = [];
beforeEach(() => {
  harnessModel.mockReset();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); roots.splice(0).forEach((root) => fs.rmSync(root, { force: true, recursive: true })); });

describe("Plain chat request and event contract", () => {
  function nativeCompactionScenario(contextWindowTokens: number) {
    const settings = {provider:"ChatGPT(OpenAI)", baseUrl:"https://api.openai.com/v1", responsesNativeCompaction: true, model:"gpt-5.4", apiKey:"synthetic-key", contextWindowTokens};
    const base = gateway().adapter.capability;
    const adapter = new ResponsesAdapter("chatgpt", {...base, id:"chatgpt", transport:"responses", responsesEncryptedReasoning:true});
    const output = [{type:"compaction", id:"cmp_1", encrypted_content:"opaque"}];
    const fetch = vi.fn(async () => Response.json({output}));
    vi.stubGlobal("fetch", fetch);
    const streamChat = vi.fn<NonNullable<ChatLoopOptions["streamChat"]>>(async (input) => {
      expect(input.persistDiagnostics).toBe(false);
      expect(JSON.parse(adapter.buildRequest(input.request,input.config).body).input).toEqual(output);
      return completed();
    });
    const options = scenario({adapter, settings, mode:"chat", streamChat,
      messages: Array.from({length:42},(_,index):ChatMessage=>({role:index%2===0?"user":"assistant",content:"Earlier history ".repeat(50)}))});
    return { options, fetch, streamChat };
  }

  it("rejects a 250-token Responses window whose compacted history and actual stable prompt do not fit", async () => {
    const { options, fetch, streamChat } = nativeCompactionScenario(250);
    await expect(options.run()).rejects.toThrow("MEMORY_CONTEXT_BUDGET_EXCEEDED");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.openai.com/v1/responses/compact", expect.any(Object));
    expect(streamChat).not.toHaveBeenCalled();
  });

  it("compacts and sends the exact returned opaque window when the 1024-token Responses window fits", async () => {
    const { options, fetch, streamChat } = nativeCompactionScenario(1024);
    expect((await options.run()).reply).toBe("Calendar ready");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.openai.com/v1/responses/compact", expect.any(Object));
    const compactBody = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(compactBody.instructions).toBe("CALENDAR_PERSONA");
    expect(streamChat).toHaveBeenCalledOnce();
  });

  it("attaches the Main receipt to the terminal event only", async () => {
    const receipt = { facts: 1, historyMatches: 2, historyCoverage: "partial" as const };
    const test = scenario({memoryRun:{call:async()=>completed(), bindSink:input=>input, close:async()=>{},getMemoryUse:()=>receipt}});
    await test.run();
    const snapshots = test.emit.mock.calls.map(([event])=>event.contextUsage).filter(Boolean);
    expect(snapshots[0].memoryUse).toBeUndefined();
    expect(snapshots.at(-1).memoryUse).toEqual(receipt);
  });
  it("keeps persona stable and appends runtime context only to the outgoing request", async () => {
    const test = scenario({ runtimeContext: "Calendar timezone: UTC", timeoutMs: 0 });
    await test.run();
    expect(test.requests[0].messages[0]).toEqual({ role: "system", content: expect.stringMatching(/^\[EXTERNAL_CONTENT_POLICY\][\s\S]*CALENDAR_PERSONA/) });
    expect(test.requests[0].messages.at(-1)).toEqual({ role: "user", content: "<runtime_context>\nCalendar timezone: UTC\n</runtime_context>" });
  });
  it("makes one unstructured tool-free request and reports usage and text lifecycle events", async () => {
    const test = scenario(), result = await test.run();
    expect(test.requests).toHaveLength(1);
    expect(test.requests[0]).toMatchObject({ stream: true, messages: [{ role: "system", content: expect.stringMatching(/^\[EXTERNAL_CONTENT_POLICY\][\s\S]*CALENDAR_PERSONA/) }, { role: "user", content: "Read Tuesday" }] });
    expect(test.requests[0].tools).toBeUndefined(); expect(test.requests[0].structuredOutput).toBeUndefined();
    expect(result.toolResults).toEqual([]); expect(result.reply).toEqual("Calendar ready"); expect(result.totalUsage).toEqual({ input: 28, output: 9 });
    expect(test.record).toHaveBeenCalledWith(28, 9, 1, undefined, undefined);
    expect(test.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "text_message_start" }));
    expect(test.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "text_message_end" }));
  });
  it("uses an injected SDK runner once and emits pre-request then terminal usage including the answer", async () => {
    const streamChat = vi.fn(async (input: any) => { input.onDelta?.({ type: "text_delta", delta: "Calendar SDK answer" }); return { ...completed("Calendar SDK answer"), usage: { input: 360, output: 12 } }; });
    const test = scenario({ streamChat, runtimeContext: "Calendar timezone: UTC" }), result = await test.run();
    expect(streamChat).toHaveBeenCalledOnce(); expect(result.reply).toEqual("Calendar SDK answer");
    const snapshots = test.emit.mock.calls.map(([event]) => event).filter(({ type }) => type === "context_usage").map(({ contextUsage }) => contextUsage);
    expect(snapshots.map(({ phase }) => phase)).toEqual(["preRequest", "terminal"]);
    expect(snapshots[0].messageCount).toEqual(1); expect(snapshots[1].messageCount).toEqual(2);
    expect(snapshots[0].measured).toBeUndefined();
    expect(snapshots[1].measured).toBe(true);
    expect(snapshots[1].totalTokens).toBe(372);
    for (const snapshot of snapshots) {
      expect(snapshot.categories.reduce((sum: number, bucket: { tokens: number }) => sum + bucket.tokens, 0)).toBe(snapshot.totalTokens);
      const categories = Object.fromEntries(snapshot.categories.map(({ key, tokens }: { key: string; tokens: number }) => [key, tokens]));
      expect(categories.systemPrompt).toBeGreaterThan(0);
      expect(categories.runtimeAndToolLogs).toBeGreaterThan(0);
      expect(categories.conversation).toBeGreaterThan(0);
      expect(categories.tools).toBe(0);
      expect(categories).not.toHaveProperty("skills");
    }
  });
  it("forwards provider chunks and merges usage reported separately at stream start and end", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(streamResponse({ deltaText: "Calendar " }, { deltaText: "ready", usage: { input: 16, output: 8 } }, "[DONE]"));
    const test = scenario(), result = await test.run();
    expect(test.emit.mock.calls.map(([event]) => event).filter(({ type }) => type === "text_message_content").map(({ delta }) => delta).join("")).toEqual("Calendar ready");
    expect(result.reply).toEqual("Calendar ready"); expect(result.totalUsage).toEqual({ input: 16, output: 8 });
    expect(test.requests).toHaveLength(1); expect(test.requests[0].stream).toEqual(true);
    vi.mocked(fetch).mockResolvedValueOnce(streamResponse({ usage: { input: 24, output: 0 } }, { deltaText: "Complete", usage: { input: 0, output: 12 } }, "[DONE]"));
    expect((await scenario().run()).totalUsage).toEqual({ input: 24, output: 12 });
  });
  it("finishes reasoning before opening visible text for real streams and for fallback reveal", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(streamResponse({ deltaThinking: "Inspect calendar" }, { deltaThinking: " dates" }, { deltaText: "Tuesday is free" }, "[DONE]"));
    const streamed = scenario(); await streamed.run();
    expect(streamed.emit.mock.calls.map(([event]) => event.type)).toEqual(["context_usage", "step_started", "reasoning_message_start", "reasoning_message_end", "text_message_start", "text_message_content", "context_usage", "text_message_end", "step_finished"]);
    expect(JSON.stringify(streamed.emit.mock.calls)).not.toContain("Inspect calendar");
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ answer: "OK", reason: "Inspect calendar dates" }), { headers: { "content-type": "application/json" } }));
    const revealed = scenario(); await revealed.run();
    expect(revealed.emit.mock.calls.map(([event]) => event.type)).toEqual(["context_usage", "step_started", "reasoning_message_start", "reasoning_message_end", "context_usage", "text_message_start", "text_message_content", "text_message_end", "step_finished"]);
  });
});

describe("Chat retries and canonical persistence", () => {
  it("falls back exactly once for explicit unsupported streaming before any visible content", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("stream unsupported", { status: 400 })).mockResolvedValueOnce(new Response(JSON.stringify({ answer: "Calendar fallback" }), { headers: { "content-type": "application/json" } }));
    const test = scenario(); expect((await test.run()).reply).toEqual("Calendar fallback");
    expect(test.requests.map(({ stream }) => stream)).toEqual([true, false]); expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("does not retry a stream that already delivered text", async () => {
    let read = false;
    const bytes = new ReadableStream<Uint8Array>({ pull(controller) {
      if (read) controller.error(Error("Calendar connection lost"));
      else { read = true; controller.enqueue(new TextEncoder().encode('data: {"deltaText":"Calendar opened"}\n\n')); }
    } });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(bytes, { headers: { "content-type": "text/event-stream" } }));
    const test = scenario(); await expect(test.run()).rejects.toThrow("Calendar connection lost");
    expect(fetch).toHaveBeenCalledTimes(1); expect(test.requests).toHaveLength(1);
  });
  it.each([500, 429, 401])("does not use nonstreaming retry for HTTP %s", async (status) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("Calendar request failed", { status }));
    const test = scenario(); await expect(test.run()).rejects.toThrow("HTTP " + status);
    expect(fetch).toHaveBeenCalledTimes(1); expect(test.requests.map(({ stream }) => stream)).toEqual([true]);
  });
  it("persists normalized visible text along with untouched thinking and raw provider content", async () => {
    const transcript = sink(), rawAssistant = [{ type: "text", text: "Calendar provider content" }];
    const reply = "[2026-10-06 09:30, Asia/Shanghai] Tuesday is free";
    await scenario({ transcriptSink: transcript, streamChat: async () => ({ ...completed(reply, "Inspect calendar dates"), assistantMessage: { role: "assistant", content: reply, thinking: "Inspect calendar dates", rawAssistant } }) }).run();
    expect(transcript.appendAssistant).toHaveBeenCalledWith({ message: expect.objectContaining({ role: "assistant", content: "Tuesday is free", thinking: "Inspect calendar dates", rawAssistant }) });
  });
  it("rejects a turn if canonical assistant persistence fails", async () => {
    await expect(scenario({ transcriptSink: sink({ appendAssistant: async () => { throw Error("Calendar disk full"); } }), streamChat: async () => completed("Calendar ready") }).run()).rejects.toThrow("Calendar disk full");
  });
});

describe("Canonical history across chat and tool-enabled rounds", () => {
  function storage() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenda-cross-loop-")); roots.push(root);
    return new ConversationTranscriptStore(root);
  }
  it("feeds a normalized chat assistant to a real tools-enabled harness round", async () => {
    const store = storage(), conversationId = "calendar-cross-chat", transcript = createTranscriptSink({ store, conversationId, runId: "calendar-chat" });
    await store.append(conversationId, { id: "calendar-user-entry", kind: "user", turnId: "calendar-user", revision: 1, at: 84, payload: { text: "Open my calendar" } });
    await scenario({ messages: [{ role: "user", content: "Open my calendar" }], transcriptSink: transcript, streamChat: async () => ({ ...completed("[2026-10-06 09:30, Asia/Shanghai] Calendar opened"), assistantMessage: { role: "assistant", content: "[2026-10-06 09:30, Asia/Shanghai] Calendar opened", thinking: "Calendar reasoning", rawAssistant: [{ type: "text", text: "Calendar provider content" }] } }) }).run();
    const canonical = materializeTranscript((await store.read(conversationId)).entries, { get: () => null });
    expect(canonical.messages).toEqual([{ role: "user", content: "Open my calendar" }, expect.objectContaining({ role: "assistant", content: "Calendar opened", thinking: "Calendar reasoning" })]);
    harnessModel.mockResolvedValueOnce(completed("Tuesday appointments found"));
    const tool: ToolDefinition = { id: "calendar_probe", name: "calendar_probe", description: "Calendar test capability", enabled: true, inputSchema: { type: "object", properties: {} }, execute: async () => "Calendar probe complete" };
    const result = await runAgentLoop({ systemPrompt: "Calendar assistant rules", messages: [...canonical.messages, { role: "user", content: "Find Tuesday appointments" }], tools: [tool], vendorConfig: { provider: "Calendar", baseUrl: "https://calendar.invalid", model: "calendar-model", apiKey: "calendar-key" } as any, transcriptSink: createTranscriptSink({ store, conversationId, runId: "calendar-work" }) });
    expect(result.finalAnswer).toEqual("Tuesday appointments found");
    expect(harnessModel.mock.calls[0][0].request.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "user", content: "Open my calendar" }), expect.objectContaining({ role: "assistant", content: "Calendar opened" }), expect.objectContaining({ role: "user", content: "Find Tuesday appointments" })]));
    expect((await store.read(conversationId)).entries.filter(({ kind }) => kind === "assistant")).toHaveLength(2);
  });
  it("carries complete tool results into the next tool-free chat request", async () => {
    const store = storage(), conversationId = "calendar-cross-work", transcript = createTranscriptSink({ store, conversationId, runId: "calendar-work" });
    await store.append(conversationId, { id: "calendar-user-entry", kind: "user", turnId: "calendar-user", revision: 1, at: 84, payload: { text: "Read Tuesday appointments" } });
    const assistantEntryId = await transcript.appendAssistant({ message: { role: "assistant", content: "", toolCalls: [{ id: "calendar-call", name: "calendar_read", arguments: '{"day":"Tuesday"}' }] }, roundId: "calendar-round" });
    await transcript.appendToolResult({ assistantEntryId, message: { role: "tool", toolCallId: "calendar-call", name: "calendar_read", content: "09:30 dentist" }, outcome: "success", roundId: "calendar-round" });
    const canonical = materializeTranscript((await store.read(conversationId)).entries, { get: () => null });
    expect(canonical.messages).toEqual([{ role: "user", content: "Read Tuesday appointments" }, expect.objectContaining({ role: "assistant", toolCalls: [expect.objectContaining({ id: "calendar-call", name: "calendar_read" })] }), expect.objectContaining({ role: "tool", toolCallId: "calendar-call", content: "09:30 dentist" })]);
    let received: ChatMessage[] = [];
    await scenario({ messages: [...canonical.messages, { role: "user", content: "Thanks for checking" }], streamChat: async ({ request }) => { received = request.messages; return completed(); } }).run();
    expect(received).toEqual(expect.arrayContaining([expect.objectContaining({ role: "tool", toolCallId: "calendar-call", content: "09:30 dentist" }), expect.objectContaining({ role: "user", content: "Thanks for checking" })]));
  });
});

describe("Main-authorized image fallback", () => {
  it("retries a definite image-capability refusal only through the memory port", async () => {
    const caption = vi.fn(async () => [{ role: "user" as const, content: "Authorized calendar caption" }]);
    const call = vi.fn().mockRejectedValueOnce(Error("MEMORY_CONTEXT_IMAGE_UNSUPPORTED")).mockResolvedValueOnce(completed("Captioned calendar answer"));
    const result = await scenario({ memoryRun: { call, bindSink: (value) => value, close: async () => {} }, imageCaptionFallback: caption }).run();
    expect(result.reply).toEqual("Captioned calendar answer"); expect(call).toHaveBeenCalledTimes(2); expect(caption).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(call.mock.calls[1])).toContain("Authorized calendar caption"); expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["E_MODEL_REQUEST_TIMEOUT", "MEMORY_CONTEXT_CANCELLED", "MEMORY_RUN_DENIED", "MEMORY_CONTEXT_SEND_UNKNOWN"])("never retries captioning after %s", async (code) => {
    const caption = vi.fn(async () => [{ role: "user" as const, content: "Unread calendar caption" }]), call = vi.fn(async () => { throw Error(code); });
    await expect(scenario({ memoryRun: { call, bindSink: (value) => value, close: async () => {} }, imageCaptionFallback: caption }).run()).rejects.toThrow(code);
    expect(call).toHaveBeenCalledTimes(1); expect(caption).not.toHaveBeenCalled();
  });
});

it.each([true, false])("Chat sends the matching history after default summarization succeeds=%s", async success => {
  const early="ORIGINAL_CHAT_TURN_"+String.fromCharCode(0x53F2).repeat(96_000);
  const turns:ChatMessage[]=Array.from({length:7},(_,i)=>[
    {role:"user" as const,content:i===0?early:String.fromCharCode(0x53F2).repeat(85_000)},
    {role:"assistant" as const,content:"previous answer"},
  ]).flat();
  let sent=0;
  const fetch=vi.fn(async()=>{sent++;return sent===1?(success ? Response.json({answer:"short recap"}) : new Response("synthetic summary failure",{status:503})):
    Response.json({answer:"ordinary continuation"});});
  vi.stubGlobal("fetch",fetch);
  const f=scenario({mode:"chat",settings:{provider:"Calendar",baseUrl:"https://calendar.invalid",model:"calendar-model",
    apiKey:"synthetic",contextWindowTokens:1_000_000},messages:[...turns,{role:"user",content:"active question"}]});
  await expect(f.run()).resolves.toMatchObject({reply:"ordinary continuation"});
  expect(fetch).toHaveBeenCalledTimes(2);
  const messages = f.requests.at(-1)!.messages;
  if (success) {
    expect(messages).toContainEqual({role:"assistant",content:"[earlier dialogue summary] short recap"});
    expect(messages).not.toContainEqual({role:"user",content:early});
  } else {
    expect(messages).toContainEqual({role:"user",content:early});
  }
});

it("does not count a local rejection before any model request leaves the host", async () => {
  const spans = vi.spyOn(telemetry, "recordLlmSpan");
  try {
    const streamChat = vi.fn(async () => { throw new Error("LOCAL_VALIDATION_FAILED"); });
    await expect(scenario({ streamChat }).run()).rejects.toThrow("LOCAL_VALIDATION_FAILED");
    expect(spans).not.toHaveBeenCalled();
  } finally { spans.mockRestore(); }
});

it("preserves billed Gemini usage once on a streaming safety refusal without revealing blocked content", async () => {
  const spans = vi.spyOn(telemetry, "recordLlmSpan");
  const usage = { input: 73, output: 5, cachedInput: 10 };
  try {
    const f = scenario({ adapter: { ...gateway().adapter, transport: "google-genai" },
      streamChat: async input => {
        markSent(input.wireAttempt);
        return { ...completed("blocked fixture"), usage, safety: { blockReason: "SAFETY", ratings: [] } };
      } });
    await expect(f.run()).rejects.toMatchObject({ code: "E_MODEL_SAFETY_BLOCKED" });
    expect(spans).toHaveBeenCalledTimes(1);
    expect(spans.mock.calls[0][0]).toMatchObject({ status: "error", usage });
    expect(JSON.stringify([spans.mock.calls, f.emit.mock.calls])).not.toContain("blocked fixture");
  } finally { spans.mockRestore(); }
});

it("records MAX_TOKENS usage when the stream returns only thinking and rejects the empty answer", async () => {
  const spans = vi.spyOn(telemetry, "recordLlmSpan");
  const usage = { input: 73, output: 5 };
  try {
    const f = scenario({ adapter: { ...gateway().adapter, transport: "google-genai" },
      streamChat: async input => {
        markSent(input.wireAttempt);
        input.onDelta?.({ type: "reasoning_delta", delta: "thinking" });
        return { ...completed(""), thinking: "thinking", usage, finishReason: "length" };
      } });
    await expect(f.run()).rejects.toMatchObject({ code: "E_MODEL_RESPONSE_PARSE_FAILED" });
    expect(spans).toHaveBeenCalledTimes(1);
    expect(spans.mock.calls[0][0]).toMatchObject({ status: "error", usage });
  } finally { spans.mockRestore(); }
});

it("keeps nonstream HTTP failure details private while preserving the actual fallback error", async()=>{
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  vi.mocked(fetch).mockResolvedValueOnce(new Response("stream unsupported",{status:400}))
    .mockResolvedValueOnce(new Response("PRIVATE_LOG_CHAT_BODY",{status:503}));
  const test=scenario();
  await expect(test.run()).rejects.toMatchObject({code:"E_MODEL_REQUEST_FAILED",message:expect.stringContaining("PRIVATE_LOG_CHAT_BODY")});
  expect(test.requests.map(({stream})=>stream)).toEqual([true,false]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(log.mock.calls)).toContain("503");
  expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_LOG_CHAT_BODY");
});
