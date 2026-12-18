import type { ChatMessage } from "../providers/types";

// Main attests to this marker. Arbitrary text that looks like a meter cannot change cache or dump policy.
const trustedTails = new WeakSet<ChatMessage>();
export function createDynamicRequestTail(content: string): ChatMessage {
  const tail: ChatMessage = Object.freeze({ role: "user", content });
  trustedTails.add(tail);
  return tail;
}
export function isDynamicRequestTail(message: ChatMessage): boolean {
  return trustedTails.has(message);
}
