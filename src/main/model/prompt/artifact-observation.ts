import { contextFail } from "../context/context-contracts";
import type { ChatMessage } from "../providers/types";

type Scope = { runId: string; sessionId: string };
type Receipt = { receiptId: string; artifactRef: string; byteOffset: number; nextByteOffset: number | null; totalBytes: number };
type Observation = { scope: Scope; receipt: Receipt; content: string; toolCallId: string };
const issued = new WeakMap<ChatMessage, Observation>();
const id = "load_artifact";
const noncePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sameReceipt(a: Partial<Receipt>, b: Receipt): boolean {
  return a.receiptId === b.receiptId && a.artifactRef === b.artifactRef && a.byteOffset === b.byteOffset
    && a.nextByteOffset === b.nextByteOffset && a.totalBytes === b.totalBytes;
}

export function issueArtifactObservation(original: ChatMessage, scope: Scope, receipt: Receipt, content: string): ChatMessage {
  if (!scope.runId || !scope.sessionId || !noncePattern.test(receipt.receiptId) || original.role !== "tool" || original.name !== id || !original.toolCallId)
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
    if (!proof) return [];
    if (proof.scope.runId !== scope.runId || proof.scope.sessionId !== scope.sessionId) contextFail("MEMORY_CONTEXT_ARTIFACT_SCOPE_MISMATCH");
    return [proof];
  });
}

export function replayArtifactPagesOnReceipts(messages: ChatMessage[], pages: readonly Observation[], screen: (text: string)=>string = text=>text): ChatMessage[] {
  if (!pages.length) return messages;
  const byReceipt = new Map(pages.map(proof=>[proof.receipt.receiptId,proof]));
  const match = new Map<string,{ index: number; proof: Observation } | null>();
  for (const [index,message] of messages.entries()) {
    if (message.role !== "tool" || message.name !== id || typeof message.content !== "string" || message.content.length > 2048) continue;
    try {
      const stored = JSON.parse(message.content);
      const receipt = typeof stored.output === "string" ? JSON.parse(stored.output) : null;
      const proof = receipt && typeof receipt.receiptId === "string" ? byReceipt.get(receipt.receiptId) : undefined;
      if (stored.outcome === "success" && proof?.toolCallId === message.toolCallId && proof && sameReceipt(receipt,proof.receipt)) {
        match.set(receipt.receiptId,match.has(receipt.receiptId) ? null : {index,proof});
      }
    } catch { /* Invalid or legacy receipt stays unexpanded. */ }
  }
  const view = messages.slice();
  for (const row of match.values()) {
    if (!row) continue;
    try { view[row.index] = {...view[row.index]!,content:screen(row.proof.content)}; }
    catch { /* A failed secret screen never falls back to the page. */ }
  }
  return view;
}
