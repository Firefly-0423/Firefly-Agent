import { describe, expect, it } from "vitest";
import { CUSTOM_ENDPOINT_PROVIDERS } from "../../../shared/custom-endpoint-state";
import { getAdapterForConfig } from "../providers/index";
import { prepareModelCall } from "../providers/prepared-model-call";
import type { ChatMessage, VendorConfig } from "../providers/types";
import { projectReceiptRequest } from "./tool-receipt-budget";

const marker = "RETIRED_PAGE_BODY_ONLY";
const activeMarker = "ORDINARY_FILE_PAGE_ONLY";
const resultRef = "tool-result://v1/" + "a".repeat(64);
const artifactRef = "artifact://v1/" + "b".repeat(64);
const toolPair = (id: string, name: string, content: string): ChatMessage[] => [
  {role:"assistant",toolCalls:[{id,name,arguments:"{}"}]},
  {role:"tool",toolCallId:id,name,content}
];
const page = (kind: "skill" | "other" | "unverified", content: string, nested = false) => JSON.stringify({
  outcome:"success",tool:"read_tool_result",sourceBudgetClass:kind,contentTrust:"untrusted_tool_result",
  output:JSON.stringify({resultRef,offset:2,totalCodePoints:60,
    ...(nested?{matches:[{offset:2,preview: content}]}:{content})}),
});
const artifact = JSON.stringify({
  outcome:"success",tool:"load_artifact",contentTrust:"untrusted_tool_result",sourceBudgetClass:"skill",
  artifactRef,byteOffset:4,nextByteOffset:16,totalBytes:16,content:marker,
});
const routes = [
  ["openrouter","openai","https://openrouter.ai/api/v1","fixture"],
  ["chatgpt","responses","https://api.openai.com/v1","gpt-5.4"],
  ["claude","anthropic","https://api.anthropic.com/v1","claude-sonnet-4-6"],
  ["gemini-native","google-genai","https://generativelanguage.googleapis.com/v1beta","gemini-2.5-flash"],
  [CUSTOM_ENDPOINT_PROVIDERS.local,"ollama-native","http://127.0.0.1:11434","fixture"]
] as const;

describe("retired historical tool pages",()=>{
  it("omits direct legacy, legacy match preview and indirect history pages, without changing recorded messages",()=>{
    const messages: ChatMessage[] = [
      {role:"user",content:"My own notes stay here"},
      ...toolPair("a","read_tool_result",page("skill",marker)),
      ...toolPair("b","read_tool_result",page("skill",JSON.stringify({output:marker,sourceBudgetClass:"skill"}),true)),
      ...toolPair("c","load_artifact",artifact),
      ...toolPair("d","read_tool_result",page("other",activeMarker)),
      ...toolPair("e","read_tool_result",page("unverified","Fresh nested generic page"))
    ];
    const original = JSON.stringify(messages);
    const req = {model:"fixture", messages};
    const result = projectReceiptRequest(req);
    expect(JSON.stringify(result)).not.toContain(marker);
    for (const index of [2,4,6]) {
      const shown=JSON.parse(String(result.messages[index].content));
      expect(shown).toMatchObject({outcome:"success",tool:messages[index].name,contentTrust:"untrusted_tool_result"});
      expect(result.messages[index].toolCallId).toBe(messages[index].toolCallId);
    }
    expect(JSON.stringify(result.messages[2].content)).toContain(resultRef);
    expect(JSON.stringify(result.messages[6].content)).toContain(artifactRef);
    expect(result.messages[0]).toEqual(messages[0]);
    expect(result.messages[8]).toEqual(messages[8]);
    expect(result.messages[10]).toEqual(messages[10]);
    expect(JSON.stringify(messages)).toBe(original);
    expect(projectReceiptRequest(result)).toEqual(result);
    const user={model:"fixture",messages:[{role:"user" as const,content:marker}]};
    expect(projectReceiptRequest(user)).toEqual(user);
  });
  for (const [provider,explicitTransport,baseUrl,model] of routes) it(explicitTransport+" sends only active pages and user text",()=>{
    const cfg:VendorConfig={provider,explicitTransport,baseUrl,model,apiKey:"synthetic"};
    const adapter=getAdapterForConfig(cfg);
    const messages:ChatMessage[]=[
      {role:"user",content:"USER_AUTHORED_OLD_TOPIC"},
      ...toolPair("retired_direct","invoke_skill",marker),
      ...toolPair("retired_page","read_tool_result",page("skill",marker)),
      ...toolPair("retired_match","read_tool_result",page("skill",JSON.stringify({nested:marker}),true)),
      ...toolPair("retired_artifact","load_artifact",artifact),
      ...toolPair("normal","read_tool_result",page("other",activeMarker))
    ];
    const original = JSON.stringify(messages);
    const body=prepareModelCall(adapter,{model,messages},cfg,{providerId:adapter.id,model,transport:adapter.transport,framingVersion:"retired-page-replay"},{persistDiagnostics:false}).serializedBody;
    expect(body).not.toContain(marker);
    expect(body).toContain(activeMarker);
    expect(body).toContain("USER_AUTHORED_OLD_TOPIC");
    expect(body).toContain("Historical output");
    expect(JSON.stringify(messages)).toBe(original);
  });
});
