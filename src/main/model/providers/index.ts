import { OpenAICompatAdapter } from "./openai-adapter";
import { AnthropicAdapter } from "./anthropic-adapter";
import { ResponsesAdapter } from "./responses-adapter";
import { GoogleGenAiAdapter } from "./google-genai-adapter";
import { OllamaNativeAdapter } from "./ollama-adapter";
import { getCapability, getCapabilityOrOpenAI, PROVIDER_CAPABILITIES } from "./capabilities";
import { resolveTransport } from "./transport-detector";
import { resolveApiEndpoint } from "../../../shared/api-endpoint";
import type { ChatVendorAdapter, VendorConfig, Transport, StreamEvent } from "./types";
import { parseSseFrames } from "./sse-frames";

export type {
  Transport, VendorConfig, ToolSpec, StructuredOutputRequest, ToolExecutionResult, ToolCall,
  TestConnectionResult, StreamEvent, StreamChunk, ProviderCapability, HttpRequest,
  ChatVendorAdapter, ChatResponse, ChatRequest, ChatMessage,
} from "./types";
export { PROVIDER_CAPABILITIES, getCapabilityOrOpenAI, getCapability };
export { resolveTransport } from "./transport-detector";
export { FireflyStreamAccumulator } from "./sdk-stream/accumulator";
export { streamChatWithSdk } from "./sdk-stream/runtime";
export { ProviderProtocolError } from "./sdk-stream/types";
export type { UnifiedStreamDelta, StreamDiagnostic } from "./sdk-stream/types";

const adapters = new Map<string, ChatVendorAdapter>();
export function getAdapterForConfig(cfg: VendorConfig): ChatVendorAdapter {
  const protocol = resolveTransport({ baseUrl: cfg.baseUrl, explicitTransport: cfg.explicitTransport, provider: cfg.provider });
  const identity = `${cfg.provider}::${protocol}`;
  const cached = adapters.get(identity);
  if (cached) return cached;
  const rules = getCapabilityOrOpenAI(cfg.provider);
  let created: ChatVendorAdapter;
  switch (protocol) {
    case "anthropic": created = new AnthropicAdapter(rules.id, rules); break;
    case "google-genai": created = new GoogleGenAiAdapter(rules.id, rules); break;
    case "ollama-native": created = new OllamaNativeAdapter(rules.id, {
      ...rules, transport: protocol, cacheStrategy: "none", supportsTools: true, toolChoiceModes: ["omit"],
    }); break;
    case "responses": created = new ResponsesAdapter(rules.id, rules); break;
    default: created = new OpenAICompatAdapter(rules.id, rules);
  }
  adapters.set(identity, created);
  return created;
}
export function buildVendorUrl(baseUrl: string, transport: Transport): string {
  return resolveApiEndpoint(baseUrl, transport).url;
}

export function createSseReader(_adapter: ChatVendorAdapter, body: ReadableStream<Uint8Array>): AsyncIterable<StreamEvent> { return parseSseFrames(body); }
