import { projectArtifactObservation } from "./artifact-observation";
import { projectDesktopObservation } from "./desktop-observation";
import { createHash } from "crypto";
import type { ChatMessage, ChatRequest, ToolSpec } from "../providers/types";
import { toModelVisibleMessage, isTrustedInternalTranscriptMessage } from "./internal-transcript";

const issuedContexts = new WeakMap<object, string>();
const issuedCacheableSystems = new WeakMap<object, string>();
const issuedCacheProofs = new WeakMap<object, string>();
export type StableSystemCacheProof = Readonly<{ purpose: "explicit-provider-cache" }>;

/** Capture the exact original Main-composed stable system, before cloning or adding memory sources. */
export function captureStableSystemCacheProof(request: ChatRequest): StableSystemCacheProof | undefined {
  const systems = request.messages.filter(message => message.role === "system");
  if (systems.length !== 1 || !systems[0]) return undefined;
  const system = systems[0];
  const text = issuedCacheableSystems.get(system);
  if (!text || system.content !== text || system.visibility !== undefined || system.internal !== undefined) return undefined;
  // A persisted legacy frame is never an eligible new cache prefix.
  if (text.includes("[firefly.skill.v1:")) return;
  const proof = Object.freeze({ purpose: "explicit-provider-cache" as const });
  issuedCacheProofs.set(proof, text);
  return proof;
}
export function readStableSystemCacheProof(proof: StableSystemCacheProof): string | undefined {
  return issuedCacheProofs.get(proof);
}
function trustPromptContext(message: ChatMessage): ChatMessage {
  issuedContexts.set(message, JSON.stringify(message));
  return message;
}

export function readTrustedPromptContext(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.flatMap((candidate) => {
    const frozen = issuedContexts.get(candidate);
    if (frozen === undefined) return [];
    if (frozen !== JSON.stringify(candidate)) throw new Error("MEMORY_CONTEXT_PROMPT_CHANGED");
    return [JSON.parse(frozen) as ChatMessage];
  });
}

export interface PromptLayers {
  mode?: string;
  runtimeContext?: string;
  sessionPrefix?: string;
  stablePrefix: string;
}
export interface PromptLayerMetadata {
  promptVersion: string;
  mode?: string;
  sessionPrefix?: string;
  stablePrefix: string;
}

const compareCodeUnits = (a: string,b: string): number => a < b ? -1 : a > b ? 1 : 0;

function orderedSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(orderedSchema);
  if (!schema || typeof schema !== "object") return schema;
  const fields = Object.entries(schema as Record<string, unknown>);
  fields.sort((a, b) => compareCodeUnits(a[0], b[0]));
  return Object.fromEntries(fields.map(([name, child]) => [name, orderedSchema(child)]));
}

export function normalizeToolSpecsForCache(tools: readonly ToolSpec[]): ToolSpec[] {
  const normalized = tools.map((definition) => ({
    name: definition.name, description: definition.description, parameters: orderedSchema(definition.parameters) as object,
  }));
  normalized.sort((a, b) => compareCodeUnits(a.name, b.name));
  return normalized;
}

export function buildStableSystemPrefix(layers: Pick<PromptLayers, "stablePrefix" | "sessionPrefix">): string {
  const sections = [layers.stablePrefix, layers.sessionPrefix];
  return sections.filter(Boolean).join("\n\n---\n\n");
}

/** Same persisted stable prefix identity used by the existing run/catalog epoch. */
export function stablePromptFingerprint(layers: Pick<PromptLayers, "stablePrefix" | "sessionPrefix">): string {
  return createHash("sha256").update(JSON.stringify(buildStableSystemPrefix(layers))).digest("hex");
}

export function composePromptLayers(layers: PromptLayers, persistedMessages: readonly ChatMessage[]): { messages: ChatMessage[]; metadata: PromptLayerMetadata } {
  const prefix = buildStableSystemPrefix(layers);
  const prefixMessages: ChatMessage[] = prefix ? [{ role: "system", content: prefix }] : [];
  if (prefixMessages[0] && !layers.sessionPrefix?.trim()) issuedCacheableSystems.set(prefixMessages[0], prefix);
  const messages: ChatMessage[] = [...prefixMessages, ...persistedMessages.map((persisted) => {
    const observation = projectDesktopObservation(persisted) ?? projectArtifactObservation(persisted);
    if (observation) return observation;
    const projected = toModelVisibleMessage(persisted);
    // Do not resurrect formerly injected extension sections from saved host audit messages.
    // Never edit an ordinary user message or the stored transcript itself.
    if (persisted.visibility === "internal" && typeof projected.content === "string") {
      projected.content = projected.content.split("\n").filter(line => !line.startsWith("[firefly.skill.v1:")).join("\n");
    }
    // Portable summaries are prior model output, not new system instructions. Providers
    // that hoist all system messages must not absorb a newly generated summary in the prefix.
    if (projected.role === "system" && typeof projected.content === "string"
      && projected.content.startsWith("<firefly_compaction_checkpoint>\n")
      && projected.content.endsWith("\n</firefly_compaction_checkpoint>")) {
      const summary = projected.content.replace(/[&<>]/g, value => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;" })[value]!);
      return {role:"assistant" as const,content:`<external-data kind="prior-model-summary">\n${summary}\n</external-data>`};
    }
    return isTrustedInternalTranscriptMessage(persisted) ? trustPromptContext(projected) : projected;
  })];
  const runtime=layers.runtimeContext?.trim();
  if (runtime) messages.push(trustPromptContext({
    role: "user", content: `<runtime_context>\n${runtime}\n</runtime_context>`,
  }));
  return {
    messages, metadata: {
      stablePrefix: layers.stablePrefix,
      ...(layers.sessionPrefix ? { sessionPrefix: layers.sessionPrefix } : {}),
      ...(layers.mode ? { mode: layers.mode } : {}), promptVersion: "v1",
    },
  };
}

export function buildStableCacheFingerprint(input: {
  provider: string; model: string; mode?: string; promptVersion: string;
  stablePrefix: string; sessionPrefix?: string; tools: readonly ToolSpec[];
}): string {
  const serialized = JSON.stringify({
    provider: input.provider, model: input.model, mode: input.mode ?? "", promptVersion: input.promptVersion,
    stablePrefix: input.stablePrefix, sessionPrefix: input.sessionPrefix ?? "", tools: normalizeToolSpecsForCache(input.tools),
  });
  const digest = createHash("sha256").update(serialized).digest("hex");
  return digest.slice(0, 16);
}

export interface CacheRelevantRequest { messages: ChatMessage[]; tools: ToolSpec[]; stableSystem: string }

export function projectCacheRelevantRequest(input: {
  stableSystem: string; tools: readonly ToolSpec[]; messages: readonly ChatMessage[];
}): CacheRelevantRequest {
  return { stableSystem: input.stableSystem,
    tools: normalizeToolSpecsForCache(input.tools),
    messages: input.messages.map((entry) => toModelVisibleMessage(entry)),
  };
}

export function projectCacheRelevantChatRequest(request: ChatRequest): CacheRelevantRequest {
  const prefixes = request.messages.filter((entry) => entry.role === "system");
  return projectCacheRelevantRequest({
    stableSystem: prefixes.map((entry) => String(entry.content ?? "")).join("\n\n"),
    tools: request.tools ?? [],
    messages: request.messages.filter((entry) => entry.role !== "system"),
  });
}
