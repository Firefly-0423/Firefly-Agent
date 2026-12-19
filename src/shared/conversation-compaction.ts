export const MAX_CONVERSATION_CHECKPOINT_BYTES = 6000;

/** Public projection only. Canonical coverage, model bindings and lease tokens never cross IPC. */
export type ConversationCheckpoint = {
  id: string;
  version: number;
  text: string;
  createdAt: number;
  reason: "idle" | "manual" | "edit";
  beforeTokens: number;
  afterTokens: number;
};

export type ConversationCompactionAction =
  | { type: "read" }
  | { type: "compact" }
  | { type: "edit"; checkpointId: string; text: string }
  | { type: "cancel" };

export type ConversationCompactionResult =
  | { ok: true; checkpoint: ConversationCheckpoint | null }
  | { ok: false; error: string };
