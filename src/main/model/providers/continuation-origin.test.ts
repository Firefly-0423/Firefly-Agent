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
