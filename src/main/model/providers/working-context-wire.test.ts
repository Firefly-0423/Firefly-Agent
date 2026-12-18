import { afterEach,describe,expect,it,vi } from "vitest";
import { CUSTOM_ENDPOINT_PROVIDERS } from "../../../shared/custom-endpoint-state";
import { composePromptLayers,normalizeToolSpecsForCache } from "../prompt/prompt-layers";
import { getAdapterForConfig } from "./index";
import { dispatchPreparedModelCall,prepareModelCall } from "./prepared-model-call";
import type { ChatMessage, ToolSpec, VendorConfig } from "./types";

const stable = "流萤 \"persona\"\n工具清单：alpha / omega";
const tools: ToolSpec[] = [
  {name:"omega",description:"查看中文",parameters:{type:"object",properties:{z:{type:"string"},a:{type:"boolean"}}}},
  {name:"alpha",description:"read only",parameters:{type:"object",properties:{a:{type:"string"}}}},
];
const endpoints = [
  ["openrouter", "openai", "https://openrouter.ai/api/v1", "fixture", "messages"],
  ["chatgpt", "responses", "https://api.openai.com/v1", "gpt-5.4", "instructions"],
  ["claude", "anthropic", "https://api.anthropic.com/v1", "claude-sonnet-4-6", "system"],
  ["gemini-native", "google-genai", "https://generativelanguage.googleapis.com/v1beta", "gemini-2.5-flash", "systemInstruction"],
  [CUSTOM_ENDPOINT_PROVIDERS.local, "ollama-native", "http://127.0.0.1:11434", "fixture", "messages"],
] as const;
type Case = typeof endpoints[number];
/** Locate the exact byte span actually emitted, not a separately rebuilt expected prompt. */
function bytes(body: string, value: unknown, anchor = ""): Buffer {
  const serialized = JSON.stringify(value);
  expect(serialized).toBeTruthy();
  const at = body.indexOf(anchor + serialized);
  expect(at).toBeGreaterThanOrEqual(0);
  const start = at + anchor.length;
  return Buffer.from(body.slice(start,start+serialized.length),"utf8");
}
async function outgoing([provider,explicitTransport,baseUrl,model]: Case, second: boolean, stream: boolean) {
  const config: VendorConfig = {provider,explicitTransport,baseUrl,model,apiKey:"synthetic-not-a-real-key",
    ...(explicitTransport === "ollama-native" ? {ollamaNative:{numCtx:4096}} : {})};
  const history: ChatMessage[] = [{role:"user",content:second ? "Retry after a recent synthetic-error-B" : "Start with synthetic-error-A"}];
  if (second) history.unshift({role:"system",content:"<firefly_compaction_checkpoint>\nold-log-summary-only\n</firefly_compaction_checkpoint>"});
  const definitions = second ? [{...tools[0],parameters:{properties:{a:{type:"boolean"},z:{type:"string"}},type:"object"}},tools[1]] : tools;
  const layered = composePromptLayers({stablePrefix:stable,mode:"work",runtimeContext:second
    ? "WORKSPACE_MARKER_E\\second Later time and other anchor" : "WORKSPACE_MARKER_C\\first Earlier time"},history);
  const request = {model,stream,messages:layered.messages,promptLayers:layered.metadata,tools:normalizeToolSpecsForCache(second ? [...definitions].reverse() : definitions)};
  const adapter = getAdapterForConfig(config);
  const prepared = prepareModelCall(adapter,adapter.applyCacheHints?.(request,config) ?? request,config,{
    providerId:adapter.id,model,transport:adapter.transport,framingVersion:"test-provider-wire-v1",
  },{persistDiagnostics:false});
  const outbound: string[] = [];
  vi.stubGlobal("fetch",vi.fn(async (source: RequestInfo | URL, init?: RequestInit) => {
    const wire = new Request(source, init);
    if (new URL(wire.url).pathname === "/api/show") return Response.json({
      capabilities:["completion"],model_info:{"general.architecture":"llama","llama.context_length":8192},
    });
    outbound.push(await wire.text());
    return Response.json({error:{message:"synthetic refusal after capture"}},{status:400});
  }));
  await expect(dispatchPreparedModelCall({prepared,config,timeoutMs:2000,allowRetries:false})).rejects.toThrow();
  expect(outbound).toEqual([prepared.serializedBody]);
  return outbound[0]!;

}
afterEach(()=>vi.unstubAllGlobals());
describe("P1-2 final serialized system and tool prefix",()=>{
  for (const route of endpoints) for (const stream of [false,true]) {
    it(`${route[1]} ${stream ? "stream" : "nonstream"}: runtime/history changes do not alter exact provider-prefix bytes`,async()=>{
      const bodies = [await outgoing(route,false,stream),await outgoing(route,true,stream)];
      const parsed = bodies.map(body=>JSON.parse(body));
      const field=route[4];
      const toolBytes = bodies.map((value,index)=>bytes(value,parsed[index].tools,'"tools":'));
      const systemBytes = bodies.map((value,index)=>bytes(value,
        field==="messages" || field==="input" ? parsed[index][field][0] : parsed[index][field],
        field==="messages" || field==="input" ? `"${field}":[` : `"${field}":`));
      expect(toolBytes[0].equals(toolBytes[1])).toBe(true);
      expect(systemBytes[0].equals(systemBytes[1])).toBe(true);
      expect(systemBytes[0].toString()).toContain("流萤");
      expect(systemBytes[1].toString()).not.toMatch(/WORKSPACE_MARKER|old-log-summary|synthetic-error/);
      expect(bodies[0]).toContain("WORKSPACE_MARKER_C");
      expect(bodies[1]).toContain("WORKSPACE_MARKER_E");
      expect(bodies[1]).toContain("old-log-summary-only");
      expect(bodies[0]).not.toEqual(bodies[1]);
      if (parsed[0].prompt_cache_key) expect(parsed[1].prompt_cache_key).toBe(parsed[0].prompt_cache_key);
    });
  }
});
