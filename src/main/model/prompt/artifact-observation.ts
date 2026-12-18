import type { ChatMessage } from "../providers/types";

type Scope = { runId: string; sessionId: string };
type Receipt = { artifactRef: string; byteOffset: number; nextByteOffset: number | null; totalBytes: number };
type Observation = { scope: Scope; receipt: Receipt; content: string; toolCallId: string };
const issued = new WeakMap<ChatMessage, Observation>();
const id = "load_artifact";

function sameReceipt(a: Partial<Receipt>, b: Receipt): boolean {
  return a.artifactRef === b.artifactRef && a.byteOffset === b.byteOffset
    && a.nextByteOffset === b.nextByteOffset && a.totalBytes === b.totalBytes;
}

export function issueArtifactObservation(original: ChatMessage, scope: Scope, receipt: Receipt, content: string): ChatMessage {
  if (!scope.runId || !scope.sessionId || original.role !== "tool" || original.name !== id || !original.toolCallId)
    throw Error("ARTIFACT_OBSERVATION_INVALID");
  const result = Object.freeze({ ...original, content });
  issued.set(result, { scope: { ...scope }, receipt: { ...receipt }, content, toolCallId: original.toolCallId });
  return result;
}

/** Keep the unforgeable authorization across the model-message projection, not
 * across JSON, renderer IPC, summary, checkpoint, or a different run. */
export function projectArtifactObservation(original: ChatMessage): ChatMessage | undefined {
  const proof = issued.get(original);
  if (!proof) return;
  const projected = Object.freeze({ role: "tool" as const, name: id, toolCallId: proof.toolCallId, content: proof.content });
  issued.set(projected, proof);
  return projected;
}

export function artifactObservationsForRun(messages: readonly ChatMessage[], scope: Scope): Observation[] {
  return messages.flatMap(message => {
    const proof = issued.get(message);
    return proof?.scope.runId === scope.runId && proof.scope.sessionId === scope.sessionId ? [proof] : [];
  });
}

export function replayArtifactPagesOnReceipts(messages: ChatMessage[], pages: readonly Observation[]): ChatMessage[] {
  if (!pages.length) return messages;
  return messages.map(message => {
    if (message.role !== "tool" || message.name !== id || typeof message.content !== "string" || message.content.length > 2048) return message;
    const proof = pages.find(page => page.toolCallId === message.toolCallId);
    if (!proof) return message;
    try {
      const stored = JSON.parse(message.content);
      const receipt = typeof stored.output === "string" ? JSON.parse(stored.output) : null;
      return stored.outcome === "success" && receipt && sameReceipt(receipt, proof.receipt)
        ? { ...message, content: proof.content } : message;
    } catch { return message; }
  });
}
