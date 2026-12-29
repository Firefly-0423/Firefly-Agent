import { nativeFixture } from "../../agent/memory-runtime/__tests__/native-continuation-fixture";
import { prepareModelCall } from "./prepared-model-call";
import {receiptWindowClass} from "../prompt/tool-receipt-budget";
import { describe, it, expect, vi } from "vitest";
import { ResponsesAdapter, compactResponsesHistory, isOfficialOpenAIEndpoint, shouldIncludeEncryptedReasoning } from "./responses-adapter";
import type { ChatMessage, ChatRequest, ProviderCapability, VendorConfig } from "./types";

const provider: ProviderCapability = { id: "agenda-responses", displayName: "Agenda Responses", transport: "openai", baseUrl: "https://agenda.invalid/v1", authStyle: "bearer", defaultModel: "agenda-model", supportsTools: true, supportsThinking: false, thinkingField: null, cacheStrategy: "none", testStrategy: "text" };
const config: VendorConfig = { provider: provider.displayName, baseUrl: provider.baseUrl, model: provider.defaultModel, apiKey: "agenda-responses-key" };
const question: ChatMessage = { role: "user", content: "Read the calendar" };
function build(messages: ChatMessage[] = [question], request: Partial<ChatRequest> = {}, selected: Partial<VendorConfig> = {}, patch: Partial<ProviderCapability> = {}) {
  const cap = { ...provider, ...patch }, cfg = { ...config, ...selected };
  const http = new ResponsesAdapter(cap.id, cap).buildRequest({ model: cfg.model, messages, ...request }, cfg);
  return { ...http, body: JSON.parse(http.body) };
}

describe("Stateless Responses requests", () => {
  it("normalizes endpoint suffixes, authenticates with bearer, and maps sampling and output budget fields", () => {
    const plain = build();
    expect(plain.url).toEqual("https://agenda.invalid/v1/responses");
    expect(build([question], {}, { baseUrl: "https://agenda.invalid/v1/responses" }).url).toEqual("https://agenda.invalid/v1/responses");
    expect(plain.headers.Authorization).toEqual("Bearer agenda-responses-key");
    expect(plain.body.store).toEqual(false);
    const tuned = build([question], { maxTokens: 1536, temperature: 0.6, topP: 0.85 }).body;
    expect(tuned).toMatchObject({ max_output_tokens: 1536, temperature: 0.6, top_p: 0.85 });
    expect(tuned).not.toHaveProperty("max_tokens");
  });

  it("aggregates system instructions and converts ordered user, assistant, call and tool items", () => {
    const instructions = build([{ role: "system", content: "Calendar access rules" }, { role: "system", content: "Calendar output rules" }, question]).body;
    expect(instructions.instructions).toEqual("Calendar access rules\n\nCalendar output rules");
    expect(instructions.input).toHaveLength(1); expect(instructions.input[0].role).toEqual("user");
    expect(instructions.input[0]).toEqual({ role: "user", content: [{ type: "input_text", text: "Read the calendar" }] });
    expect(build([{ role: "user", content: [{ type: "text", text: "Inspect the calendar" }, { type: "image_url", image_url: { url: "https://agenda.invalid/calendar.png" } }] }]).body.input[0]).toEqual({ role: "user", content: [{ type: "input_text", text: "Inspect the calendar" }, { type: "input_image", image_url: "https://agenda.invalid/calendar.png" }] });
    const exchange = build([question, { role: "assistant", content: "Reading appointments", toolCalls: [{ id: "calendar-call", name: "calendar_read", arguments: '{"day":"Tuesday"}' }] }, { role: "tool", toolCallId: "calendar-call", name: "calendar_read", content: '{"available":true}' }]).body.input;
    expect(exchange[1]).toEqual({ role: "assistant", content: [{ type: "input_text", text: "Reading appointments" }] });
    expect(exchange[2]).toEqual({ type: "function_call", call_id: "calendar-call", name: "calendar_read", arguments: '{"day":"Tuesday"}' });
    expect(exchange[3]).toEqual({ type: "function_call_output", call_id: "calendar-call", output: '{"available":true}' });
  });

  it("serializes flat tool schemas and appends unified results for the next request", () => {
    const tool = { name: "calendar_read", description: "Read appointments", parameters: { type: "object" } };
    const wire = build([question], { tools: [tool] }).body.tools;
    expect(wire).toHaveLength(1); expect(wire[0]).toMatchObject({ type: "function", ...tool }); expect(wire[0]).not.toHaveProperty("function");
    const adapter = new ResponsesAdapter(provider.id, provider);
    const next = adapter.appendToolResults([], [{ toolCall: { id: "calendar-call", name: tool.name, arguments: "{}" }, output: '{"available":true}' }]);
    expect(next).toEqual([{ role: "tool", toolCallId: "calendar-call", name: "calendar_read", content: '{"available":true}' }]);
    expect(build(next).body.input[0]).toEqual({ type: "function_call_output", call_id: "calendar-call", output: '{"available":true}' });
  });
});

describe("Encrypted reasoning endpoint boundary", () => {
  it.each([
    ["https://api.openai.com", true], ["https://api.openai.com/v1", true],
    ["https://proxy.agenda.invalid/v1", false], ["https://api.openai.com.evil.invalid/v1", false], ["invalid endpoint", false],
  ])("recognizes official host %s as %s", (endpoint, expected) => expect(isOfficialOpenAIEndpoint(endpoint as string)).toEqual(expected));

  it("requires both the capability flag and official host to include encrypted reasoning", () => {
    const flagged = { ...provider, id: "chatgpt", responsesEncryptedReasoning: true };
    expect(build([question], {}, { baseUrl: "https://api.openai.com/v1" }, flagged).body.include).toEqual(["reasoning.encrypted_content"]);
    expect(build([question], {}, { baseUrl: "https://proxy.agenda.invalid/v1" }, flagged).body).not.toHaveProperty("include");
    expect(build([question], {}, { baseUrl: "https://api.openai.com/v1" }).body).not.toHaveProperty("include");
    expect(shouldIncludeEncryptedReasoning({ ...config, baseUrl: "https://api.openai.com/v1" }, flagged)).toEqual(true);
    expect(shouldIncludeEncryptedReasoning({ ...config, baseUrl: "https://api.openai.com/v1" }, provider)).toEqual(false);
    expect(shouldIncludeEncryptedReasoning({ ...config, baseUrl: "https://api.deepseek.com" }, flagged)).toEqual(false);
  });

  const reasoning = { type: "reasoning", id: "calendar-reason", summary: [{ type: "summary_text", text: "Inspecting dates" }], encrypted_content: "encrypted-calendar" };
  const message = { type: "message", id: "calendar-message", role: "assistant", content: [{ type: "output_text", text: "Tuesday is free" }] };
  const call = { type: "function_call", id: "calendar-function", call_id: "calendar-call", name: "calendar_read", arguments: "{}" };
  it("replays official encrypted reasoning, message and function call in their original order", () => {
    const selected={...config,baseUrl:"https://api.openai.com/v1"};
    const adapter=new ResponsesAdapter("chatgpt",{...provider,id:"chatgpt",responsesEncryptedReasoning:true});
    const parsed=adapter.parseResponse({status:"completed",output:[reasoning,message,call]});
    const origin=nativeFixture(adapter,selected,parsed);
    const items=JSON.parse(prepareModelCall(adapter,{model:selected.model,stream:false,messages:[question,origin.message,{role:"user",content:"Continue with Wednesday"}]},selected,
      {providerId:adapter.id,model:selected.model,transport:adapter.transport,framingVersion:"fixture"},origin.options).serializedBody).input;
    expect(items).toHaveLength(5);
    expect(items[1]).toMatchObject({ type: "reasoning", id: "calendar-reason" });
    expect(items[2]).toMatchObject({ type: "message", id: "calendar-message" });
    expect(items[3]).toMatchObject({ type: "function_call", call_id: "calendar-call" });
  });
  it("preserves an actual same-origin message and function even with no private reasoning item", () => {
    const selected={...config,baseUrl:"https://api.openai.com/v1"};
    const adapter=new ResponsesAdapter("chatgpt",{...provider,id:"chatgpt",responsesEncryptedReasoning:true});
    const parsed=adapter.parseResponse({status:"completed",output:[message,call]});
    const origin=nativeFixture(adapter,selected,parsed);
    const history=adapter.appendToolResults([question,origin.message],[{toolCall:parsed.toolCalls[0],output:"free"}]);
    const items=JSON.parse(prepareModelCall(adapter,{model:selected.model,messages:history},selected,
      {providerId:adapter.id,model:selected.model,transport:adapter.transport,framingVersion:"fixture"},origin.options).serializedBody).input;
    expect(items.slice(1)).toEqual([
      expect.objectContaining({type:"message",id:message.id}),
      expect.objectContaining({type:"function_call",call_id:call.call_id}),
      {type:"function_call_output",call_id:call.call_id,output:"free"},
    ]);
  });
  it("rebuilds unknown-origin items from canonical history regardless of raw item shape", () => {
    const { encrypted_content: _encrypted, ...unsigned } = reasoning;
    for (const [raw, endpoint, patch] of [
      [[reasoning, message], "https://api.deepseek.com", {}],
      [[unsigned, message], "https://api.openai.com/v1", { id: "chatgpt", responsesEncryptedReasoning: true }],
      [[{ type: "unknown-calendar-item" }, message], "https://api.deepseek.com", {}],
      [[message], "https://api.deepseek.com", {}],
    ] as const) {
      const items = build([{ role: "assistant", content: "Canonical text", rawAssistant: [...raw] }], {}, { baseUrl: endpoint }, patch).body.input;
      expect(items).toEqual([{ role:"assistant", content:[{type:"input_text",text:"Canonical text"}] }]);
    }
  });
});

describe("Responses parsing and output controls", () => {
  const adapter = new ResponsesAdapter(provider.id, provider);
  it("extracts text, reasoning, calls, usage and refusal while retaining all output items", () => {
    const output = [{ type: "reasoning", id: "calendar-reason", summary: [{ type: "summary_text", text: "Inspecting dates" }] }, { type: "message", id: "calendar-message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Tuesday is free" }] }];
    const parsed = adapter.parseResponse({ output, status: "completed" });
    expect(parsed.text).toEqual("Tuesday is free"); expect(parsed.thinking).toEqual("Inspecting dates"); expect(parsed.refusal).toBeUndefined();
    expect(parsed.assistantMessage.rawAssistant).toEqual(output); expect(parsed.finishReason).toEqual("stop");
    const refused = adapter.parseResponse({ output: [{ type: "message", id: "calendar-refusal", role: "assistant", content: [{ type: "refusal", refusal: "Calendar is private" }] }] });
    expect(refused.text).toEqual(""); expect(refused.refusal).toEqual("Calendar is private");
    const called = adapter.parseResponse({ output: [{ type: "function_call", id: "calendar-item", call_id: "calendar-call", name: "calendar_read", arguments: '{"day":"Tuesday"}' }] });
    expect(called.toolCalls).toEqual([{ id: "calendar-call", name: "calendar_read", arguments: '{"day":"Tuesday"}' }]); expect(called.assistantMessage.toolCalls).toEqual(called.toolCalls);
    expect(adapter.parseResponse({ output: [], usage: { input_tokens: 140, output_tokens: 60, input_tokens_details: { cached_tokens: 80 } } }).usage).toEqual({ input: 140, output: 60, cachedInput: 80 });
    expect(adapter.parseResponse({ output: [], status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }).finishReason).toEqual("length");
  });
  it("maps JSON schema and object output requests to text.format", () => {
    const schema = { type: "object", properties: { day: { type: "string" } } };
    expect(build([question], { structuredOutput: { mode: "json_schema", name: "calendar_day", schema, strict: true } }).body.text).toEqual({ format: { type: "json_schema", name: "calendar_day", strict: true, schema } });
    expect(build([question], { structuredOutput: { mode: "json_object" } }).body.text).toEqual({ format: { type: "json_object" } });
  });
  it("translates effort into the Responses shape and removes other protocol controls", () => {
    const low = build([question], {}, { model: "gpt-5.1", reasoning: { mode: "on", effort: "low" } }, { id: "chatgpt" }).body;
    expect(low.reasoning).toEqual({ effort: "low" });
    for (const foreign of ["reasoning_effort", "thinking", "output_config"]) expect(low).not.toHaveProperty(foreign);
    const high = build([question], {}, { model: "gpt-5.6", reasoning: { mode: "on", effort: "high" } }, { id: "chatgpt" }).body;
    expect(high.reasoning).toEqual({ effort: "high" }); expect(high.reasoning).not.toHaveProperty("mode");
    expect(build([question], {}, { model: "MiniMax-M3", reasoning: { mode: "on" } }, { id: "minimax" }).body.reasoning).toEqual({ effort: "minimal" });
    for (const mode of ["on", "off", "auto"] as const) {
      const body = build([question], {}, { model: "MiniMax-M3", reasoning: { mode } }, { id: "minimax" }).body;
      expect(body).not.toHaveProperty("thinking");
      if (mode !== "on") expect(body).not.toHaveProperty("reasoning");
    }
  });
});

describe("native Responses caching and compaction", () => {
  const native = { ...provider, id: "chatgpt", responsesEncryptedReasoning: true };
  const cfg = { ...config, baseUrl: "https://api.openai.com/v1", responsesNativeCompaction: true, model: "gpt-5.4" };
  const adapter = new ResponsesAdapter(native.id, native);
  const instructions: ChatMessage = { role: "system", content: "C:/example/private-prefix" };
  const request: ChatRequest = { model: cfg.model, messages: [instructions, question] };

  it("refuses legacy receipt-containing native compaction before network and distinguishes a verified empty native window from a legacy one",async()=>{
    const fetch=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({output:[{type:"compaction",encrypted_content:"fixture"}]}));
    try{
      const material={...request,messages:[...request.messages,{role:"tool" as const,toolCallId:"s",name:"invoke_skill",content:"some Skill"}]};
      await expect(compactResponsesHistory(adapter,cfg,material)).rejects.toThrow("E_RECEIPT_BUDGET_UNPROVABLE");expect(fetch).not.toHaveBeenCalled();
      const win=await compactResponsesHistory(adapter,cfg,request),replay={...request,messages:win};
      expect(receiptWindowClass(replay)).toBe("proved-empty");
      const legacy=structuredClone(replay);delete (legacy.messages[0].rawAssistant as Record<string,unknown>).receiptEmptyProof;
      expect(receiptWindowClass(legacy)).toBe("legacy-opaque");
    }finally{fetch.mockRestore();}
  });
  it("does not disclose foreign ordinary assistant ciphertext in direct /compact, but preserves authenticated same-origin input", async()=>{
    const output=[{type:"reasoning",id:"rs-compact",summary:[],encrypted_content:"private-compact-fixture"},
      {type:"message",id:"m-compact",role:"assistant",content:[{type:"output_text",text:"Public schedule."}]}];
    const parsed=adapter.parseResponse({status:"completed",output}), origin=nativeFixture(adapter,cfg,parsed);
    const req={model:cfg.model,messages:[question,origin.message]};
    const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>Response.json({output:[{type:"compaction",encrypted_content:"unchanged-output"}]}));
    try{
      await compactResponsesHistory(adapter,cfg,req);
      expect(String(fetch.mock.calls[0][1]?.body)).not.toContain("private-compact-fixture");
      expect(String(fetch.mock.calls[0][1]?.body)).toContain("Public schedule.");
      await compactResponsesHistory(adapter,cfg,req,undefined,undefined,undefined,undefined,origin.options.authorizeContinuation);
      expect(String(fetch.mock.calls[1][1]?.body)).toContain("private-compact-fixture");
    } finally {fetch.mockRestore();}
  });
  it("uses a stable opaque cache key across turns only on the native endpoint", () => {
    const body = (req: ChatRequest, selected = cfg) => JSON.parse(adapter.buildRequest(req, selected).body);
    const key = body(request).prompt_cache_key;
    expect(key).toMatch(/^firefly-v1-[a-f0-9]{32}$/);
    expect(body({...request, messages: [instructions, {role: "user", content: "different"}]}, {...cfg, apiKey: "rotated"}).prompt_cache_key).toBe(key);
    expect(body(request, {...cfg, baseUrl: "https://compatible.invalid/v1"})).not.toHaveProperty("prompt_cache_key");
    expect(body(request, {...cfg, baseUrl: "http://api.openai.com/v1"})).not.toHaveProperty("prompt_cache_key");
  });

  it("replays the complete returned window, including unknown retained objects", async () => {
    const output = [{role: "user", content: [{type:"input_text", text: "retained"}]}, {type:"compaction", id:"cmp_1", encrypted_content:"opaque"}, {type:"reasoning", id:"rs_1", encrypted_content:"opaque-2", summary:[]}];
    const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({output}));
    try {
      const window = await compactResponsesHistory(adapter, cfg, request);
      expect(mockFetch).toHaveBeenCalledOnce();
      expect(mockFetch.mock.calls[0]?.[0]?.toString()).toBe("https://api.openai.com/v1/responses/compact");
      expect(mockFetch.mock.calls[0]?.[1]).toMatchObject({method:"POST", redirect:"error"});
      expect(JSON.parse(String(mockFetch.mock.calls[0]?.[1]?.body))).toMatchObject({model: cfg.model, instructions: instructions.content});
      expect(JSON.parse(adapter.buildRequest({...request, messages:[instructions, ...window, question]}, cfg).body).input).toEqual([...output, {role:"user",content:[{type:"input_text",text: question.content}]}]);
      expect(() => adapter.buildRequest({...request, messages:window}, {...cfg, model:"gpt-5.3"})).toThrow("RESPONSES_COMPACTION_WINDOW_MISMATCH");
    } finally { mockFetch.mockRestore(); }
  });

  it("requires opt-in, and a guarded compaction can send its pinned request only once", async () => {
    const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({output:[{type:"compaction", encrypted_content:"opaque"}]}));
    try {
      await expect(compactResponsesHistory(adapter, {...cfg, responsesNativeCompaction:undefined}, request)).rejects.toThrow("RESPONSES_COMPACTION_UNSUPPORTED");
      expect(mockFetch).not.toHaveBeenCalled();
      await expect(compactResponsesHistory(adapter, cfg, request, undefined, async (send, attempt) => {
        expect(attempt).toBe(0);
        expect(mockFetch).not.toHaveBeenCalled();
        await send();
        return send();
      })).rejects.toThrow("RESPONSES_COMPACTION_ALREADY_SENT");
      expect(mockFetch).toHaveBeenCalledOnce();
    } finally { mockFetch.mockRestore(); }
  });
  it("rejects incomplete windows and HTTP failures without making another request", async () => {
    const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({output: [{role:"user",content:"retained"}]}))
      .mockResolvedValueOnce(new Response("secret vendor message", {status: 400}));
    try {
      await expect(compactResponsesHistory(adapter, cfg, request)).rejects.toThrow("RESPONSES_COMPACTION_INVALID_WINDOW");
      await expect(compactResponsesHistory(adapter, cfg, request)).rejects.toThrow("RESPONSES_COMPACTION_HTTP_400");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally { mockFetch.mockRestore(); }
  });
});

import { createTaskModelBudget, runInTaskModelBudget, type TaskModelBudgetSnapshot } from "../context/task-model-budget";
it("declines unbounded native compaction inside a managed task before requesting approval or fetch", async () => {
  const cap = { ...provider, responsesEncryptedReasoning: true };
  const adapter = new ResponsesAdapter(cap.id, cap);
  const cfg = { ...config, baseUrl: "https://api.openai.com/v1", responsesNativeCompaction: true, model: "gpt-5.4" };
  let snapshot: TaskModelBudgetSnapshot | undefined;
  const budget = createTaskModelBudget({ maxTotal: 20_000, maxPerRequest: 10_000, maxOutput: 500 }, {
    read: () => snapshot, persist: value => { snapshot = value; },
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Fixture prohibits network"));
  const approval = vi.fn();
  try {
    await expect(runInTaskModelBudget(budget, () => compactResponsesHistory(adapter, cfg,
      { model: cfg.model, messages: [{ role: "user", content: "Fixture text" }] }, undefined, approval)))
      .rejects.toMatchObject({ code: "MEMORY_TASK_TOKEN_OUTPUT_UNVERIFIED" });
    expect(approval).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(snapshot).toMatchObject({ attempts: 0, charged: 0 });
  } finally { fetch.mockRestore(); }
});
