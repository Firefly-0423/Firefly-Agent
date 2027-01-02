import { createHash } from "node:crypto";
import type { ChatMessage, ChatResponse, ChatVendorAdapter } from "./types";

/** An identity in this table is the detached server-side serializer object, not a DTO field. */
const authorized = new WeakSet<ChatMessage>();
// 只能由主进程在脱离原始记录的副本上标记，尾注和工具回执不能自称新一轮。
const completedHistory = new WeakSet<ChatMessage>();
export function isCompletedHistory(message: ChatMessage): boolean { return completedHistory.has(message); }
export function markCompletedHistory(messages: ChatMessage[], end: number): void {
  const boundary = messages[end];
  if (!Number.isSafeInteger(end) || end <= 0 || boundary?.role !== "user" || boundary.internal || boundary.visibility === "internal") return;
  for (let i = 0; i < end; i++) if (messages[i].role === "assistant") completedHistory.add(messages[i]);
}
const deepSeekFields = new WeakMap<ChatResponse, string>();
export function captureDeepSeekField(response: ChatResponse, value: unknown): ChatResponse {
  if (typeof value === "string") deepSeekFields.set(response, value);
  return response;
}
export function nativeContinuationAuthorized(message: ChatMessage): boolean { return authorized.has(message); }

type Origin = NonNullable<ChatMessage["continuationOrigin"]>;
export type NativeContinuity = ReturnType<typeof createNativeContinuity>;
export function isContinuationOrigin(mark: unknown): mark is Origin {
  if (!mark || typeof mark !== "object" || Array.isArray(mark)) return false;
  const m = mark as Partial<Origin>;
  return Object.keys(m).length === 3 && m.v === 1 && typeof m.row === "string" && m.row.length > 0 && m.row.length <= 1024
    && typeof m.seal === "string" && /^[0-9a-f]{64}$/.test(m.seal);
}
function blockType(raw: unknown, predicate: (type: string) => boolean): boolean {
  return Array.isArray(raw) && raw.some(item => item && typeof item === "object" && predicate(item.type));
}
function privateKind(adapter: ChatVendorAdapter, message: ChatMessage, deepSeek?: string) {
  if (adapter.transport === "openai" && adapter.id === "deepseek" && typeof deepSeek === "string") return "deepseek";
  // Whole native assistant arrays can contain vendor-owned IDs, documents and opaque fields even without thinking.
  if (adapter.transport === "anthropic" && Array.isArray(message.rawAssistant) && message.rawAssistant.length) return "anthropic";
  if (adapter.transport === "responses" && Array.isArray(message.rawAssistant) && message.rawAssistant.length) return "responses";
  if (adapter.transport === "google-genai" && blockType(message.rawAssistant, t => t === "google_genai_part")) return "google-genai";
  if (adapter.transport === "ollama-native" && typeof message.thinking === "string") return "ollama-native";
}
type Kind = NonNullable<ReturnType<typeof privateKind>>;
function digest(kind: Kind, m: ChatMessage) {
  const material = kind === "deepseek" || kind === "ollama-native" ? m.thinking : m.rawAssistant;
  // Stable ordering also survives JSON/SQLite owners which normalize object member order.
  return createHash("sha256").update(JSON.stringify([kind, m.content ?? "", m.toolCalls ?? [], material], (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest("hex");
}

/** Host lease and transcript lineage are supplied out of band; no raw profile fields get stored. */
export function createNativeContinuity(adapter: ChatVendorAdapter, seal: ((row: string, digest: string) => string | undefined) | undefined) {
  let pending: { kind: Kind; witness: string; received: string; native?: string } | undefined;
  return {
    received(response: ChatResponse) {
      pending = undefined;
      if (!seal) return;
      const m = response.assistantMessage, native = deepSeekFields.get(response), kind = privateKind(adapter, m, native);
      if (!kind) return;
      const received = digest(kind, m);
      pending = { kind, received, witness: kind === "deepseek" ? digest(kind, {...m, thinking:native}) : received,
        ...(kind === "deepseek" ? { native } : {}) };
    },
    append(message: ChatMessage, row: string): ChatMessage {
      const { continuationOrigin: _untrusted, ...ordinary } = message;
      const receipt = pending; pending = undefined;
      if (!receipt || digest(receipt.kind, ordinary) !== receipt.received) return ordinary;
      const signature = seal?.(row, receipt.witness);
      if (!signature) return ordinary;
      return { ...ordinary, ...(receipt.kind === "deepseek" ? { thinking:receipt.native } : {}),
        continuationOrigin: { v:1, row, seal:signature } };
    },
    authorize(message: ChatMessage): boolean {
      const origin = message.continuationOrigin;
      if (!isContinuationOrigin(origin) || !seal) return false;
      const k = privateKind(adapter, message, message.thinking);
      return !!k && seal(origin.row, digest(k,message)) === origin.seal;
    },
  };
}

/** Used on the counted clone, before serialization (also on ordinary /compact input). */
export function authorizeDetachedContinuations(messages: ChatMessage[], verify?: (message: ChatMessage) => boolean): void {
  for (const message of messages) if (message.role === "assistant" && verify?.(message)) authorized.add(message);
}
