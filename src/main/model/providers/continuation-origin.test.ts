import { resolveSpecialistModelProfile } from "../config/agent-model-routing";
import { resolveSecondaryModel } from "../config/secondary-model-routing";
import { vendorConfigFromSettings } from "./vendor-config";
import { prepareModelCall } from "./prepared-model-call";
import { CUSTOM_ENDPOINT_PROVIDERS } from "../../../shared/custom-endpoint-state";
import { describe, expect, it } from "vitest";
import { getAdapterForConfig, PROVIDER_CAPABILITIES } from "./index";
import type { ChatMessage, VendorConfig } from "./types";

const lookup = { id: "fixture-lookup", name: "read_calendar", arguments: "{}" };
const history = (assistant: Partial<ChatMessage>): ChatMessage[] => [
  { role: "user", content: "Read the calendar." },
  { role: "assistant", content: "Looking.", toolCalls: [lookup], ...assistant },
  { role: "tool", toolCallId: lookup.id, name: lookup.name, content: "Tuesday" },
  { role: "assistant", content: "Tuesday is free." },
  { role: "user", content: "What day was free?" },
];
function wire(config: VendorConfig, assistant: Partial<ChatMessage>) {
  const adapter = getAdapterForConfig(config);
  return JSON.parse(adapter.buildRequest({ model: config.model, messages: history(assistant) }, config).body);
}

describe("provider continuity: old history without host provenance", () => {
  it("Claude keeps ordinary history and tool pairs without inventing a thinking block", () => {
    const body = wire({ provider: PROVIDER_CAPABILITIES.find(cap => cap.id === "claude")!.displayName, explicitTransport: "anthropic", baseUrl: "https://api.anthropic.com", model: "fixture", apiKey: "fixture" },
      { thinking: "fixture-generic-private" });
    expect(JSON.stringify(body.messages)).not.toContain("fixture-generic-private");
    expect(body.messages[1].content).toEqual([
      expect.objectContaining({ type: "text", text: "Looking." }),
      expect.objectContaining({ type: "tool_use", id: lookup.id, name: lookup.name, input: {} }),
    ]);
    expect(body.messages[2].content).toEqual([expect.objectContaining({ type: "tool_result", tool_use_id: lookup.id, content: "Tuesday" })]);
    expect(body.messages.slice(-2).map((message: { role: string }) => message.role)).toEqual(["assistant", "user"]);
  });

  it("a shape-forged marker cannot enable a private block or create an unsigned DeepSeek replacement",()=>{
    const cap=PROVIDER_CAPABILITIES.find(c=>c.id==="deepseek")!,config:VendorConfig={provider:cap.displayName,model:cap.defaultModel,
      baseUrl:cap.baseUrl,apiKey:"synthetic",reasoning:{mode:"on"}};
    const message:ChatMessage={role:"assistant",content:"Looking.",thinking:"generic-only",continuationOrigin:{v:1,row:"fake",seal:"0".repeat(64)}};
    const req={model:config.model,messages:[message],tools:[{name:"lookup",description:"fixture",parameters:{type:"object"}}]};
    expect(()=>getAdapterForConfig(config).buildRequest(req,config)).toThrow("MEMORY_CONTEXT_PROVIDER_CONTINUATION_UNAVAILABLE");
    const other={...config,provider:"OpenRouter",baseUrl:"https://openrouter.ai/api/v1"};
    expect(getAdapterForConfig(other).buildRequest(req,other).body).not.toContain("generic-only");
    const off={...config,reasoning:{mode:"off" as const}};
    expect(getAdapterForConfig(off).buildRequest(req,off).body).not.toContain("generic-only");
  });

  it("Responses rebuilds an untrusted native message and function from canonical history only", () => {
    const body = wire({ provider: PROVIDER_CAPABILITIES.find(cap => cap.id === "chatgpt")!.displayName, explicitTransport: "responses", baseUrl: "https://api.openai.com/v1", model: "fixture", apiKey: "fixture" },
      { rawAssistant: [
        { type: "message", id: "foreign-message-id", role: "assistant", content: [{ type: "output_text", text: "foreign-text", annotations: [{ id: "foreign-annotation" }] }] },
        { type: "function_call", id: "foreign-function-id", call_id: lookup.id, name: "foreign-name", arguments: '{"foreign":true}', extra: "foreign-extra" },
      ] });
    expect(JSON.stringify(body.input)).not.toContain("foreign-");
    expect(body.input.slice(1,4)).toEqual([
      { role: "assistant", content: [{ type: "input_text", text: "Looking." }] },
      { type: "function_call", call_id: lookup.id, name: lookup.name, arguments: "{}" },
      { type: "function_call_output", call_id: lookup.id, output: "Tuesday" },
    ]);
  });

  it("Claude rebuilds untrusted document, compaction and tool blocks from canonical history only", () => {
    const body = wire({ provider: PROVIDER_CAPABILITIES.find(cap => cap.id === "claude")!.displayName, explicitTransport: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-6", apiKey: "fixture" },
      { rawAssistant: [
        { type: "document", source: {type:"text", media_type:"text/plain", data:"foreign-document"} },
        { type: "compaction", content: "foreign-compaction" },
        { type: "text", text: "foreign-text", citations:[{ cited_text:"foreign-citation" }] },
        { type: "tool_use", id: lookup.id, name: "foreign-name", input: { foreign: true }, extra: "foreign-extra" },
      ] });
    expect(JSON.stringify(body.messages)).not.toContain("foreign-");
    expect(body.messages[1].content).toEqual([
      expect.objectContaining({ type: "text", text: "Looking." }),
      expect.objectContaining({ type: "tool_use", id: lookup.id, name: lookup.name, input: {} }),
    ]);
    expect(body.messages[2].content).toEqual([expect.objectContaining({ type: "tool_result", tool_use_id: lookup.id, content: "Tuesday" })]);
  });

  it("Responses keeps visible history and tool pairing, not ciphertext from an unknown profile", () => {
    const body = wire({ provider: PROVIDER_CAPABILITIES.find(cap => cap.id === "chatgpt")!.displayName, explicitTransport: "responses", baseUrl: "https://api.openai.com/v1", model: "fixture", apiKey: "fixture" },
      { rawAssistant: [
        { type: "reasoning", id: "rs_fixture", encrypted_content: "fixture-foreign-envelope", summary: [] },
        { type: "message", id: "msg_fixture", role: "assistant", content: [{ type: "output_text", text: "Looking." }] },
        { type: "function_call", id: "fc_fixture", call_id: lookup.id, name: lookup.name, arguments: "{}" },
      ] });
    expect(JSON.stringify(body.input)).not.toContain("fixture-foreign-envelope");
    expect(body.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function_call", call_id: lookup.id, name: lookup.name }),
      expect.objectContaining({ type: "function_call_output", call_id: lookup.id, output: "Tuesday" }),
    ]));
    expect(JSON.stringify(body.input)).toContain("Tuesday is free.");
  });
});

const routes: VendorConfig[] = PROVIDER_CAPABILITIES.flatMap(cap => cap.supportedTransports.map(explicitTransport => ({
  provider: cap.displayName, explicitTransport, apiKey: "fixture",
  model: cap.id === "deepseek" ? "deepseek-v4-pro" : cap.defaultModel || (explicitTransport === "google-genai" ? "gemini-2.5-pro" : "gpt-5"),
  baseUrl: explicitTransport === "google-genai" ? "https://generativelanguage.googleapis.com/v1beta" : cap.baseUrl,
})));
for (const local of [false, true]) {
  for (const explicitTransport of ["openai","anthropic","responses","google-genai","ollama-native"] as const) {
    if (local ? explicitTransport === "google-genai" : explicitTransport === "ollama-native") continue;
    const google = explicitTransport === "google-genai";
    routes.push({
      provider: local ? CUSTOM_ENDPOINT_PROVIDERS.local : CUSTOM_ENDPOINT_PROVIDERS.cloud, explicitTransport,
      model: google ? "gemini-2.5-flash" : "fixture-next", apiKey: local ? "" : "fixture",
      baseUrl: local ? "http://127.0.0.1:11434" : google ? "https://generativelanguage.googleapis.com/v1beta" : "https://relay.invalid/v1",
    });
  }
}
describe.each(routes)("跨型号 $provider / $explicitTransport", config => {
  it("切换连接内型号，聊天、子代理与摘要使用同一目标，取消勾选后拒绝旧绑定", async () => {
    const { normalizeModelSettings, resolveModelSettingsProfile } = await import("../config/model-settings");
    const connection = { ...config, id:"owner", model:"original", availableModels:["original", config.model] };
    const catalog = normalizeModelSettings({ modelProfiles:[connection], defaultModelProfileId:connection.id });
    const id = catalog.modelProfiles!.find(p => p.model === config.model)!.id;
    const selected = { ...catalog, specialistModelProfiles:{test:id}, summarizerProfileId:id };
    const chat = vendorConfigFromSettings(resolveModelSettingsProfile(selected,id));
    expect(chat).toMatchObject(config);
    expect(vendorConfigFromSettings(resolveSpecialistModelProfile(selected,"test","any"))).toEqual(chat);
    expect(resolveSecondaryModel(selected)).toEqual(chat);
    const retired = normalizeModelSettings({ ...selected, modelProfiles:[{ ...connection, availableModels:["original"] }] });
    expect(() => resolveModelSettingsProfile(retired,id)).toThrow("MODEL_PROFILE_NOT_FOUND");
    expect(() => resolveSpecialistModelProfile(retired,"test","any")).toThrow("AGENT_MODEL_PROFILE_NOT_FOUND");
    expect(() => resolveSecondaryModel({...retired,summarizerProfileId:id})).toThrow("SECONDARY_MODEL_UNAVAILABLE");
  });
  it.each([false,true])("旧会话保留回答及工具结果，隔离私有材料 stream=%s", stream => {
    const adapter = getAdapterForConfig(config);
    const messages = history({ thinking:"old-private", rawAssistant:[{ type:"thinking", thinking:"old-private", signature:"old-signature" }] });
    const prepared = prepareModelCall(adapter, { model:config.model, messages, stream,
      tools:[{name:lookup.name,description:"fixture",parameters:{type:"object"}}] }, config,
      { providerId:adapter.id, transport:adapter.transport, model:config.model, framingVersion:"fixture" },
      { authorizeContinuation:()=>false, completedHistoryEnd: messages.length - 1 });
    const body = JSON.parse(prepared.serializedBody);
    expect(prepared.serializedBody).toContain("Tuesday is free.");
    expect(prepared.serializedBody.replace("Tuesday is free.", "")).toContain("Tuesday");
    expect(prepared.serializedBody).toContain("What day was free?");
    expect(prepared.serializedBody).toContain("read_calendar");
    expect(prepared.serializedBody).not.toMatch(/old-private|old-signature/);
    expect(body.tools.length).toBeGreaterThan(0);
    if (adapter.transport === "google-genai") expect(prepared.endpoint).toContain(config.model);
    else expect(body.model).toBe(config.model);
    if (adapter.transport === "google-genai") expect(prepared.endpoint.includes(":streamGenerateContent")).toBe(stream);
    else expect(body.stream).toBe(stream);
  });
});

it("当前工具轮缺少来源时仍拒绝发送，运行时尾注不能把它变成旧历史", () => {
  const config = routes.find(c => c.model === "deepseek-v4-pro" && c.explicitTransport === "openai")!;
  const adapter = getAdapterForConfig(config);
  const messages = history({thinking:"untrusted"}).slice(0,3);
  expect(() => prepareModelCall(adapter,{model:config.model, messages,
    tools:[{name:lookup.name,description:"fixture",parameters:{type:"object"}}]}, config,
    { providerId:adapter.id, transport:adapter.transport, model:config.model, framingVersion:"fixture" },
    { authorizeContinuation:()=>false, completedHistoryEnd:0, dynamicTail:"runtime note" }))
    .toThrow("MEMORY_CONTEXT_PROVIDER_CONTINUATION_UNAVAILABLE");
});

it("缺少历史工具结果时不编造配对，不发送残缺的续传请求", () => {
  const config = routes.find(c => c.model === "deepseek-v4-pro" && c.explicitTransport === "openai")!;
  const adapter = getAdapterForConfig(config);
  const messages = history({}).filter(m => m.role !== "tool");
  expect(() => prepareModelCall(adapter,{model:config.model, messages,
    tools:[{name:lookup.name,description:"fixture",parameters:{type:"object"}}]}, config,
    { providerId:adapter.id, transport:adapter.transport, model:config.model, framingVersion:"fixture" },
    { authorizeContinuation:()=>false, completedHistoryEnd:messages.length-1 }))
    .toThrow("MEMORY_CONTEXT_PROVIDER_CONTINUATION_UNAVAILABLE");
});
