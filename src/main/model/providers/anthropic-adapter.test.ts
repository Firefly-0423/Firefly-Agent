import { nativeFixture } from "../../agent/memory-runtime/__tests__/native-continuation-fixture";
import { prepareModelCall } from "./prepared-model-call";
import { describe, it, expect, vi } from "vitest";
import { AnthropicAdapter } from "./anthropic-adapter";
import { copyResponseJson } from "./response-request-snapshot";
import type { ChatRequest, ProviderCapability, VendorConfig } from "./types";

const provider: ProviderCapability = { id: "agenda-anthropic", displayName: "Agenda messages", transport: "anthropic", baseUrl: "https://agenda.invalid/v1", authStyle: "x-api-key", defaultModel: "agenda-model", supportsTools: true, supportsThinking: true, thinkingField: "thinking", cacheStrategy: "cache_control", testStrategy: "text" };
const selected: VendorConfig = { provider: provider.displayName, baseUrl: provider.baseUrl, model: provider.defaultModel, apiKey: "agenda-messages-key" };
const request: ChatRequest = { model: "agenda-model", messages: [{ role: "user", content: "Read Tuesday's calendar" }] };
const tool = { name: "calendar_read", description: "Read appointments", parameters: { type: "object" } };
function create(patch: Partial<ProviderCapability> = {}) { const cap = { ...provider, ...patch }; return new AnthropicAdapter(cap.id, cap); }
function wire(req: Partial<ChatRequest> = {}, cfg: Partial<VendorConfig> = {}, cap: Partial<ProviderCapability> = {}) { return JSON.parse(create(cap).buildRequest({ ...request, ...req }, { ...selected, ...cfg }).body); }

it("keeps all existing Anthropic cache breakpoints outside the trusted meter", async () => {
  const {prepareModelCall} = await import("./prepared-model-call");
  const model = "claude-opus-4-6", adapter = create({id:"claude"});
  const config = {...selected, model, baseUrl:"https://api.anthropic.com"};
  const request: ChatRequest = {model, stream:false, messages:[
    {role:"system",content:"stable system"}, {role:"user",content:"stable question"},
    {role:"assistant",content:"stable answer"}, {role:"user",content:"recent question"},
  ],tools:[tool]};
  const identity = {providerId:"claude",transport:"anthropic" as const,model,framingVersion:"synthetic"};
  const before = JSON.parse(prepareModelCall(adapter,request,config,identity).serializedBody);
  expect(JSON.stringify(before.messages)).toContain("cache_control");
  for (const line of ["meter 1","meter 2"]) {
    const body = JSON.parse(prepareModelCall(adapter,request,config,identity,{dynamicTail:line}).serializedBody);
    expect(body.messages.slice(0,-1)).toEqual(before.messages);
    expect(body.system).toEqual(before.system);
    expect(body.tools).toEqual(before.tools);
    expect(body.messages.at(-1)).toEqual({role:"user",content:line});
  }
});

describe("Anthropic request shapes and selection policies", () => {
  it("uses the Anthropic schema format and omits invented prompt-JSON fields", () => {
    const schema = { type: "object", properties: { slot: { type: "string", enum: ["morning"] } }, required: ["slot"], additionalProperties: false };
    expect(wire({ maxTokens: 256, structuredOutput: { mode: "json_schema", name: "calendar_slot", schema, strict: true } }).output_config).toEqual({ format: { type: "json_schema", schema } });
    expect(wire({ structuredOutput: { mode: "prompt_json", sendJsonObjectHint: false } }).output_config).toBeUndefined();
  });
  it("uses automatic optional calling and downgrades must-call while thinking may be enabled", () => {
    expect(wire({ tools: [tool] }).tool_choice).toEqual({ type: "auto" });
    const must = { tools: [tool], toolChoiceIntent: { mode: "must_call" as const, toolName: "calendar_read" } };
    const cfg = { model: "claude-sonnet-4-6" }, cap = { id: "claude" };
    expect(wire(must, { ...cfg, reasoning: { mode: "off" } }, cap).tool_choice).toEqual({ type: "tool", name: "calendar_read" });
    expect(wire(must, cfg, cap).tool_choice).toEqual({ type: "auto" });
    expect(wire(must, { ...cfg, reasoning: { mode: "on", effort: "high" } }, cap).tool_choice).toEqual({ type: "auto" });
    expect(wire(must, { reasoning: { mode: "off" } }, { id: "required-only", toolChoiceModes: ["required"] }).tool_choice).toEqual({ type: "any" });
  });
  it.each(["x-api-key", "bearer"] as const)("keeps Anthropic version metadata with %s authentication", (authStyle) => {
    const headers = create({ authStyle, ...(authStyle === "bearer" ? { id: "mimo" } : {}) }).buildRequest(request, selected).headers;
    expect(headers[authStyle === "bearer" ? "Authorization" : "x-api-key"]).toEqual(authStyle === "bearer" ? "Bearer agenda-messages-key" : "agenda-messages-key");
    expect(headers[authStyle === "bearer" ? "x-api-key" : "Authorization"]).toBeUndefined();
    expect(headers["anthropic-version"]).toBeDefined();
  });
});

describe("Anthropic response channels and canonical replay", () => {
  const adapter = create();
  const stream = (eventType: string, payload: unknown) => adapter.parseStreamEvent({ eventType, data: JSON.stringify(payload) });
  it("keeps thinking and text deltas separate and accepts data-only typed events", () => {
    expect(stream("content_block_delta", { delta: { type: "thinking_delta", thinking: "Check the agenda" } })).toEqual({ deltaThinking: "Check the agenda" });
    expect(stream("content_block_delta", { delta: { type: "text_delta", text: "Tuesday is free" } })).toEqual({ deltaText: "Tuesday is free" });
    expect(stream("data", { type: "content_block_delta", delta: { type: "text_delta", text: "Compatible calendar stream" } })?.deltaText).toEqual("Compatible calendar stream");
    expect(stream("error", { type: "error", error: { message: "Calendar overloaded" } })?.error).toEqual("Calendar overloaded");
  });
  it("reads usage at start and finish even when only output usage arrives at the end", () => {
    expect(stream("message_start", { message: { usage: { input_tokens: 28, output_tokens: 0, cache_read_input_tokens: 16 } } })?.usage).toEqual({ input: 28, output: 0, cachedInput: 16 });
    expect(stream("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } })).toMatchObject({ finishReason: "end_turn", usage: { input: 0, output: 9 } });
  });
  it("parses all canonical blocks and replays signed assistant content in order across a tool result", () => {
    const blocks = [
      { type: "thinking", thinking: "Check Tuesday", signature: "agenda-signed-proof" },
      { type: "text", text: "Reading your calendar" }, { type: "tool_use", id: "calendar-call", name: "calendar_read", input: { day: "Tuesday" } },
    ];
    const expectedBlocks = structuredClone(blocks);
    const parsed = adapter.parseResponse({ stop_reason: "tool_use", content: blocks });
    expect(parsed.thinking).toEqual("Check Tuesday"); expect(parsed.text).toEqual("Reading your calendar");
    expect(parsed.toolCalls).toEqual([{ id: "calendar-call", name: "calendar_read", arguments: '{"day":"Tuesday"}' }]);
    expect(parsed.finishReason).toEqual("tool_calls");
    const origin=nativeFixture(adapter, selected, parsed);
    const appended = adapter.appendToolResults([
      { role: "user", content: "Read Tuesday" }, origin.message, { role: "user", content: "And Wednesday?" },
    ], [{ toolCall: parsed.toolCalls[0], output: "09:30 dentist" }]);
    const messages=JSON.parse(prepareModelCall(adapter,{...request,messages:appended,stream:false},selected,
      {providerId:adapter.id,model:selected.model,transport:adapter.transport,framingVersion:"fixture"},origin.options).serializedBody).messages;
    expect(messages).toHaveLength(4);
    expect(messages[0]).toEqual({ role: "user", content: "Read Tuesday" });
    expect(messages[1].role).toEqual("assistant"); expect(Array.isArray(messages[1].content)).toEqual(true); expect(messages[1].content).toEqual(expectedBlocks);
    expect(messages[2]).toEqual({ role: "user", content: "And Wednesday?" });
    expect(messages[3].role).toEqual("user"); expect(Array.isArray(messages[3].content)).toEqual(true);
    expect(messages[3].content).toEqual([{ type: "tool_result", tool_use_id: "calendar-call", content: "09:30 dentist" }]);
  });
});

describe("Anthropic SDK-block normalization for transcript replay", () => {
  /** SDK 私有属性都是非枚举的，toEqual 看不见它们，只能按自有属性名断言。 */
  const ownKeys = (value: unknown) => Object.getOwnPropertyNames(value);

  it("strips non-enumerable SDK properties while keeping signature and tool input", () => {
    const text: Record<string, unknown> = { type: "text", text: "Reading your calendar" };
    Object.defineProperty(text, "parsed_output", { value: { parsed: true }, enumerable: false });
    const call: Record<string, unknown> = { type: "tool_use", id: "calendar-call", name: "calendar_read", input: { day: "Tuesday" } };
    Object.defineProperty(call, "__json_buf", { value: '{"day":"Tuesday"}', enumerable: false, writable: true });
    const content = [{ type: "thinking", thinking: "Check Tuesday", signature: "agenda-signed-proof" }, text, call];
    const parsed = create().parseResponse({ stop_reason: "tool_use", content });
    const raw = parsed.assistantMessage.rawAssistant as Array<Record<string, unknown>>;
    expect(raw.map((block) => ownKeys(block).sort())).toEqual([
      ["signature", "thinking", "type"], ["text", "type"], ["id", "input", "name", "type"],
    ]);
    expect(raw[0].signature).toEqual("agenda-signed-proof");
    expect(raw[2].input).toEqual({ day: "Tuesday" });
  });

  it("evaluates a lazy tool input getter that no content_block_stop ever converted", () => {
    // SDK 在 content_block_stop 才把 input 重定义成数据属性；兼容端点漏发该事件时仍是 getter。
    const call: Record<string, unknown> = { type: "tool_use", id: "calendar-call", name: "calendar_read" };
    Object.defineProperty(call, "__json_buf", { value: '{"day":"Tuesday"}', enumerable: false, writable: true });
    Object.defineProperty(call, "input", {
      enumerable: true, configurable: true, get: () => ({ day: "Tuesday" }),
    });
    const parsed = create().parseResponse({ stop_reason: "tool_use", content: [call as { type: string }] });
    const raw = parsed.assistantMessage.rawAssistant as Array<Record<string, unknown>>;
    expect(Object.getOwnPropertyDescriptor(raw[0], "input")).toEqual({
      value: { day: "Tuesday" }, writable: true, enumerable: true, configurable: true,
    });
    expect(ownKeys(raw[0])).toEqual(["type", "id", "name", "input"]);
  });

  it("passes the strict transcript copy after replay normalization", () => {
    const text: Record<string, unknown> = { type: "text", text: "Reading your calendar" };
    Object.defineProperty(text, "parsed_output", { value: { parsed: true }, enumerable: false });
    const parsed = create().parseResponse({ stop_reason: "end_turn", content: [text] });
    expect(() => copyResponseJson({ message: parsed.assistantMessage }, true, () => { throw Error("STRICT_COPY_REJECTED"); })).not.toThrow();
  });
});

describe("Anthropic explicit prefix caching", () => {
  it("marks the last two messages and system without changing earlier history", () => {
    const body = wire({ model: "claude-sonnet-4-6", messages: [{ role: "system", content: "Calendar rules" }, { role: "user", content: "Read Monday" }, { role: "assistant", content: "Monday is full" }, { role: "user", content: "Read Tuesday" }] }, { model: "claude-sonnet-4-6" }, { id: "claude" });
    expect(body.system).toEqual([{ type: "text", text: "Calendar rules", cache_control: { type: "ephemeral" } }]);
    expect(body.messages[0].content).toEqual("Read Monday");
    expect(body.messages[1].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages[2].content).toEqual([{ type: "text", text: "Read Tuesday", cache_control: { type: "ephemeral" } }]);
  });
  it("marks tool results and copied assistant blocks without mutating persisted raw content", () => {
    const adapter = create({ id: "claude" }), cfg={...selected,model:"claude-sonnet-4-6"};
    const rawAssistant = [{ type: "text", text: "Reading calendar" }, { type: "tool_use", id: "calendar-call", name: "calendar_read", input: { day: "Tuesday" } }];
    const parsed = adapter.parseResponse({content:rawAssistant,stop_reason:"tool_use"});
    const origin=nativeFixture(adapter,cfg,parsed);
    const messages = adapter.appendToolResults([{ role: "user", content: "Read Tuesday" }, origin.message], [{ toolCall: parsed.toolCalls[0], output: "09:30 dentist" }]);
    const body = JSON.parse(prepareModelCall(adapter,{...request,model:cfg.model,messages},cfg,
      {providerId:adapter.id,model:cfg.model,transport:adapter.transport,framingVersion:"fixture"},origin.options).serializedBody);
    expect(body.messages[1].content[1]).toMatchObject(rawAssistant[1]);
    expect(body.messages[2].content).toEqual([{ type: "tool_result", tool_use_id: "calendar-call", content: "09:30 dentist", cache_control: { type: "ephemeral" } }]);
    expect(body.messages[1].content.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect((origin.message.rawAssistant as Record<string,unknown>[])[1].cache_control).toBeUndefined();
  });
  it("uses explicit message breakpoints for MiniMax M2.7 and leaves M3 messages unchanged", () => {
    expect(wire({ model: "MiniMax-M2.7" }, { model: "MiniMax-M2.7" }, { id: "minimax" }).messages[0].content).toEqual([{ type: "text", text: "Read Tuesday's calendar", cache_control: { type: "ephemeral" } }]);
    expect(wire({ model: "MiniMax-M3" }, { model: "MiniMax-M3" }, { id: "minimax" }).messages[0]).toEqual({ role: "user", content: "Read Tuesday's calendar" });
  });
});

describe("Anthropic multimodal input conversion", () => {
  const image = (url: string) => ({ type: "image_url" as const, image_url: { url } });
  const content = (blocks: ChatRequest["messages"][number]["content"]) => wire({ messages: [{ role: "user", content: blocks }] }).messages[0].content;
  it("maps PNG and remote URL images to the supported source representations", () => {
    expect(content([image("data:image/png;base64,YWdlbmRh")])).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: "YWdlbmRh" } }]);
    expect(content([image("https://agenda.invalid/calendar.png")])).toEqual([{ type: "image", source: { type: "url", url: "https://agenda.invalid/calendar.png" } }]);
  });
  it("downgrades unsupported MIME while preserving text and JPEG block order", () => {
    const unsupported = content([image("data:image/bmp;base64,YWc=")]);
    expect(unsupported[0].type).toEqual("text"); expect(unsupported[0].text).toContain("image/bmp");
    expect(content([{ type: "text", text: "Inspect the calendar" }, image("data:image/jpeg;base64,Y2Fs")])).toEqual([{ type: "text", text: "Inspect the calendar" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "Y2Fs" } }]);
    expect(content([image("data:image/webp;base64,V0VCUA=="), image("data:image/gif;base64,R0lG")]).map((block: { type: string }) => block.type)).toEqual(["image", "image"]);
  });
});

describe("native Claude context controls", () => {
  const official = { ...selected, baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-6" };
  const claude = create({ id: "claude" });
  it("puts the long system cache before short message cache and leaves compatible proxies unchanged", () => {
    const req: ChatRequest = { model: official.model, messages: [{ role: "system", content: "stable" }, ...request.messages] };
    const config = { ...official, anthropicNative: { cacheSystemTtl: "1h" as const } };
    const body = JSON.parse(claude.buildRequest(req, config).body);
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(body.messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.parse(claude.buildRequest(req, { ...config, baseUrl: selected.baseUrl }).body).system[0].cache_control).toEqual({ type: "ephemeral" });
  });
  it.each([["compact", "compact_20260112", "compact-2026-01-12"],
    ["clear_tool_uses", "clear_tool_uses_20250919", "context-management-2025-06-27"]] as const)(
    "emits opt-in %s strategy and beta header only for native Claude", (contextEdit, strategy, beta) => {
      const cfg = { ...official, anthropicNative: { contextEdit } };
      const outgoing = claude.buildStreamRequest({ ...request, model: official.model }, cfg);
      expect(JSON.parse(outgoing.body).context_management).toEqual({ edits: [{ type: strategy }] });
      expect(outgoing.headers["anthropic-beta"]).toBe(beta);
      expect(create({ id: "minimax" }).buildStreamRequest({ ...request, model: official.model }, official).headers["anthropic-beta"]).toBeUndefined();
    });
  it("round-trips opaque compaction without rendering it as response text or mutating history", () => {
    const blocks = [{ type: "compaction", content: "internal summary", encrypted_content: "opaque" }, { type: "text", text: "visible" }];
    const response = claude.parseResponse({ content: blocks, stop_reason: "end_turn" });
    const cfg = { ...official, anthropicNative: { contextEdit: "compact" as const } };
    const origin=nativeFixture(claude,cfg,response);
    const messages = [{ role: "user" as const, content: "prior" }, copyResponseJson(origin.message) as typeof origin.message, { role: "user" as const, content: "next" }];
    const identity={providerId:claude.id,model:official.model,transport:claude.transport,framingVersion:"fixture"};
    const value = JSON.parse(prepareModelCall(claude,{model:official.model,messages,stream:false},cfg,identity,origin.options).serializedBody);
    expect(response.text).toBe("visible");
    expect(value.messages[1].content[0]).toEqual(blocks[0]);
    expect(response.assistantMessage.rawAssistant).toEqual(blocks);
    const sameProfile=nativeFixture(claude,official,response);
    const sent=vi.spyOn(claude,"buildRequest");
    try {
      const continued=prepareModelCall(claude,{model:official.model,messages:[messages[0],sameProfile.message,messages[2]],stream:false},
        official,identity,sameProfile.options);
      expect(sent.mock.results[0].value.headers["anthropic-beta"]).toBe("compact-2026-01-12");
      expect(JSON.parse(continued.serializedBody).context_management).toBeUndefined();
    } finally {sent.mockRestore();}
    const compatible = claude.buildRequest({ model: official.model, messages }, { ...official, baseUrl: selected.baseUrl });
    expect(compatible.headers["anthropic-beta"]).toBeUndefined();
    expect(JSON.parse(compatible.body).messages[1].content[0].type).toBe("text");
  });
});
it("uses four official Claude breakpoints with stable long cache first and skips final thinking", () => {
  const adapter = create({ id: "claude" });
  const model = "claude-sonnet-4-6";
  const cfg = { ...selected, baseUrl: "https://api.anthropic.com", model, anthropicNative: { cacheSystemTtl: "1h" as const } };
  const messages: ChatRequest["messages"] = [
    ...[1, 2, 3, 4, 5].map((n) => ({ role: "user" as const, content: String(n) })),
    { role: "assistant", rawAssistant: [{ type: "thinking", thinking: "private", signature: "sig" }] },
  ];
  const without = JSON.parse(adapter.buildRequest({ model, messages }, cfg).body);
  expect(without.messages.map((m: { content: Array<{ cache_control?: unknown }> }) => Boolean(m.content[0]?.cache_control))).toEqual([false, true, true, true, true, false]);
  const withSystem = JSON.parse(adapter.buildRequest({ model, messages: [{ role: "system", content: "stable" }, ...messages] }, cfg).body);
  expect(withSystem.system[0].cache_control.ttl).toBe("1h");
  expect(withSystem.messages.map((m: { content: Array<{ cache_control?: unknown }> }) => Boolean(m.content[0]?.cache_control))).toEqual([false, false, true, true, true, false]);
});
it("rejects an explicitly selected context edit on a proxy or unsupported Claude model", () => {
  const adapter = create({ id: "claude" });
  const native = { contextEdit: "compact" as const };
  expect(() => adapter.buildRequest(request, { ...selected, anthropicNative: native })).toThrow(expect.objectContaining({ code: "E_ANTHROPIC_CONTEXT_EDIT_UNSUPPORTED" }));
  const model = "claude-haiku-4-5";
  expect(() => adapter.buildRequest({ ...request, model }, { ...selected, model, baseUrl: "https://api.anthropic.com", anthropicNative: native })).toThrow(expect.objectContaining({ code: "E_ANTHROPIC_CONTEXT_EDIT_UNSUPPORTED" }));
});
it("replays a paused null compaction as a no-op without requesting another pause", () => {
  const adapter = create({ id: "claude" });
  const model = "claude-sonnet-4-6";
  const content = [{ type: "compaction", content: null }];
  const response = adapter.parseResponse({ stop_reason: "compaction", content });
  expect(response.finishReason).toBe("compaction");
  expect(response.text).toBe("");
  const cfg={...selected,model,baseUrl:"https://api.anthropic.com",anthropicNative:{contextEdit:"compact" as const}};
  const origin=nativeFixture(adapter,cfg,response);
  const next = prepareModelCall(adapter,{model,messages:[...request.messages,origin.message],stream:false},cfg,
    {providerId:adapter.id,model,transport:adapter.transport,framingVersion:"fixture"},origin.options);
  expect(JSON.parse(next.serializedBody).messages[1].content).toEqual(content);
  expect(JSON.parse(next.serializedBody).context_management.edits[0].pause_after_compaction).toBeUndefined();
});
