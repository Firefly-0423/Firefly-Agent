import type { ChatMessage } from "./chat-types";

export const WORK_CODE_TURN_EDIT_NO_PROOF = "WORK_CODE_TURN_EDIT_NO_PROOF";

export interface WorkCodeTurnMessage {
  id: string;
  role: "user" | "assistant" | "model" | "system";
  content?: string;
  answersUserMessageId?: string;
  attachments?: readonly unknown[];
  channelSource?: ChatMessage["channelSource"];
  runInsertion?: ChatMessage["runInsertion"];
  runSnapshot?: Pick<NonNullable<ChatMessage["runSnapshot"]>, "status" | "terminalStatus">;
  loading?: boolean;
  reasoningStreaming?: boolean;
  streaming?: boolean;
  runStatusNotice?: string;
}

/** Only the anchored successful last exchange can be rerun in a working session. */
export function resolveWorkCodeLastTurn(messages: readonly WorkCodeTurnMessage[]) {
  const user = messages.at(-2);
  const assistant = messages.at(-1);
  if (user?.role !== "user" || !user.id || !user.content?.trim() || user.channelSource || user.runInsertion
      || user.attachments?.length || !assistant || assistant.role !== "assistant" && assistant.role !== "model"
      || !assistant.id || assistant.answersUserMessageId !== user.id || assistant.channelSource
      || assistant.loading || assistant.streaming || assistant.reasoningStreaming || assistant.runStatusNotice
      || assistant.runSnapshot?.status !== "terminal" || assistant.runSnapshot.terminalStatus !== "success"
      || messages.filter(message => message.id === user.id).length !== 1
      || messages.filter(message => message.id === assistant.id).length !== 1) return null;
  return { userMessageId: user.id, assistantMessageId: assistant.id };
}

export interface WorkCodeTurnEdit {
  previousAssistantTurnId: string;
  workspaceRoot: string;
  boundAt: number;
  text: string;
}
