import type { ChatMessage } from "./chat-types";

export interface RunStatusRequest {
  sessionId: string;
  candidates: { assistantTurnId: string; runId?: string }[];
}
export interface RunPresentationIdentity {
  profileId: string;
  sessionId: string;
  assistantTurnId: string;
  runId: string;
}
/** Exact Main canonical ordinary turn proof, persisted with the first frozen terminal.
 * It is never supplied by a renderer and is usable only from a finished record. */
export interface OrdinaryRunSettlement {
  runId: string;
  userTurnId: string;
  assistantTurnId: string;
  userEntryId: string;
  assistantEntryId: string;
  revision: number;
  throughSeq: number;
  digest: string;
}
export interface RunPresentationRecord extends RunPresentationIdentity {
  ordinaryTurnSettlement?: OrdinaryRunSettlement;
  version: 1;
  /** Actual Main-resolved Work/Code binding at dispatch time. Old rows may have no proof. */
  workspaceScope?: Pick<import("./chat-types").ConversationWorkspaceBinding, "workspaceRoot" | "boundAt">;
  /** Frozen visible message, saved before the final history write; never sent over IPC. */
  pendingMessage?: ChatMessage;
  seq: number;
  phase: "running" | "settling" | "finished" | "interrupted";
}
export type RunStatusItem =
  | { assistantTurnId: string; phase: "unavailable" }
  | { sessionId: string; assistantTurnId: string; runId: string; seq: number; phase: "running" | "settling" | "interrupted" }
  | { sessionId: string; assistantTurnId: string; runId: string; seq: number; phase: "finished"; message: ChatMessage };
