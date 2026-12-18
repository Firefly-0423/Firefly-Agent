import type { ChatMessageChannelSource, ConversationMode } from "../../../../../shared/chat-types";
import { resolveWorkCodeLastTurn, type WorkCodeTurnMessage } from "../../../../../shared/work-code-turn-edit";

type RevisableMessage = WorkCodeTurnMessage & { channelSource?: ChatMessageChannelSource };

export type RevisableLastTurn = { assistantMessageId: string; userMessageId: string };

export function resolveRevisableLastTurn(messages: readonly RevisableMessage[], mode: ConversationMode): RevisableLastTurn | null {
  if (mode === "work" || mode === "code") return resolveWorkCodeLastTurn(messages);
  if (mode !== "chat" || messages.length < 2) return null;
  const question = messages[messages.length - 2];
  const answer = messages[messages.length - 1];
  if (question.role !== "user") return null;
  if (answer.role !== "assistant" && answer.role !== "model") return null;
  if (question.channelSource || answer.channelSource) return null;
  if (answer.loading || answer.streaming || answer.reasoningStreaming) return null;
  return { userMessageId: question.id, assistantMessageId: answer.id };
}
