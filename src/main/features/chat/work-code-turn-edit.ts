import type { ChatMessage, ChatSession, ConversationWorkspaceBinding } from "../../../shared/chat-types";
import { resolveWorkCodeLastTurn } from "../../../shared/work-code-turn-edit";
import type { AguiRunInput } from "../../agent/runtime/run-input-types";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { workCodeEditRewindPrefix, type TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";
import * as chatsStore from "../sessions/chats-store";
import { sessionRunOwners } from "./session-run-owners";

export const WORK_CODE_TURN_EDIT_DENIED = "WORK_CODE_TURN_EDIT_DENIED";

function validLocalTurnId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}
const emptyOrAbsent = (value: unknown) => value === undefined || Array.isArray(value) && value.length === 0;

export function matchesEditWorkspace(session: ChatSession | null, edit: Pick<ConversationWorkspaceBinding, "workspaceRoot" | "boundAt">): boolean {
  return Boolean(session?.workspaceBinding
    && session.workspaceBinding.workspaceRoot === edit.workspaceRoot
    && session.workspaceBinding.boundAt === edit.boundAt);
}

export function prepareTaskTurnEdit(session: ChatSession, input: AguiRunInput, now: number) {
  const edit = input.workCodeTurnEdit;
  const prior = resolveWorkCodeLastTurn(session.messages);
  const oldUser = session.messages.at(-2);
  const oldAnswer = session.messages.at(-1);
  const mainStatus = oldAnswer && chatsStore.getRunStatus(session.id, oldAnswer.id, session);
  const previousRunId = oldAnswer?.runSnapshot?.runId;
  const oldRecord = oldAnswer && session.runPresentations?.[oldAnswer.id];
  const provedWorkspace = oldRecord?.runId === previousRunId ? oldRecord?.workspaceScope : undefined;
  const text = typeof edit?.text === "string" ? edit.text.trim() : null;
  if (!oldUser || (session.mode !== "work" && session.mode !== "code") || session.temporary || session.purpose
      || !edit || !text || Buffer.byteLength(text) > 2 * 1024 * 1024
      || !matchesEditWorkspace(session, edit) || !Number.isFinite(edit.boundAt) || !edit.workspaceRoot
      || !provedWorkspace || !matchesEditWorkspace(session, provedWorkspace)
      || !prior || prior.userMessageId !== input.userTurnId || prior.assistantMessageId !== edit.previousAssistantTurnId
      || !validLocalTurnId(input.assistantTurnId) || Object.hasOwn(session.runPresentations ?? {}, input.assistantTurnId)
      || session.messages.some(message => message.id === input.assistantTurnId)
      || !previousRunId || mainStatus?.phase !== "finished" || mainStatus.runId !== previousRunId
      || mainStatus.message.runSnapshot?.terminalStatus !== "success"
      || session.pendingDispatch || session.pendingMessages?.length || chatsStore.protectedRunTurnIds(session).length
      || input.transcriptRewind?.disposition !== "replace_user" || input.transcriptRewind.anchorUserTurnId !== prior.userMessageId
      || input.takeoverFromRunId !== undefined || input.resumeFromRunId !== undefined || input.recoveryContext !== undefined
      || input.workspaceBindingSessionId !== undefined || input.channel !== undefined || input.promptSource !== undefined || input.promptChannel !== undefined
      || !emptyOrAbsent(input.imageAttachments) || !emptyOrAbsent(input.workDocuments) || !emptyOrAbsent(input.attachments)) {
    throw Error(WORK_CODE_TURN_EDIT_DENIED);
  }
  const user: ChatMessage = { id: prior.userMessageId, role: "user", at: now, content: text };
  const answer: ChatMessage = { id: input.assistantTurnId, role: "model", at: now, content: "", answersUserMessageId: user.id };
  const index = session.messages.length - 2;
  return { user, answer, index, previousRunId, oldText: oldUser.content, oldModelText: oldUser.modelContext?.trim(), oldAt: oldUser.at, session: { ...session, messages: [...session.messages.slice(0, index), user, answer] } };
}

function workSession(session: ChatSession | null): session is ChatSession {
  return session?.mode === "work" || session?.mode === "code";
}

function editAssistantId(rewind: TranscriptEntry | undefined): string | undefined {
  if (rewind?.kind !== "turn_rewind" || !rewind.runId) return undefined;
  const prefix = workCodeEditRewindPrefix(rewind.runId);
  const id = rewind.id.startsWith(prefix) ? rewind.id.slice(prefix.length) : undefined;
  return validLocalTurnId(id) ? id : undefined;
}

function ownedByAnotherRun(sessionId: string, ownerRunId?: string): boolean {
  const guard = sessionRunOwners.get(sessionId);
  return !!guard && guard.runId !== ownerRunId;
}

/** Replay only a committed display projection. It never runs a model, a tool or an approval. */
export function reconcileTaskTurnEditDisplay(sessionId: string, entries: readonly TranscriptEntry[], ownerRunId?: string): ChatSession | null {
  const session = chatsStore.getSession(sessionId);
  const rewind = entries.at(-1);
  const nextAssistant = editAssistantId(rewind);
  if (!workSession(session) || ownedByAnotherRun(sessionId, ownerRunId) || chatsStore.protectedRunTurnIds(session).length
      || rewind?.kind !== "turn_rewind" || rewind.payload.disposition !== "replace_user" || rewind.payload.reason !== "edit"
      || !rewind.runId || !rewind.turnId || !nextAssistant
      || !rewind.payload.replacementUser?.text || rewind.payload.replacementUser.attachments?.length) return session;

  const userIndex = session.messages.findIndex(row => row.id === rewind.turnId);
  const originalUser = session.messages[userIndex];
  const originalAnswer = session.messages[userIndex + 1];
  const source = [...entries.slice(0, -1)].reverse().find(entry => entry.turnId === rewind.turnId
    && (entry.kind === "user" || entry.kind === "turn_rewind" && entry.payload.disposition === "replace_user"));
  const oldText = source?.kind === "user" ? source.payload.text
    : source?.kind === "turn_rewind" ? source.payload.replacementUser?.text : undefined;
  if (originalUser?.role !== "user" || originalUser.channelSource || originalUser.attachments?.length || !source || oldText === undefined
      || session.messages.filter(row => row.id === rewind.turnId).length !== 1) throw Error("WORK_CODE_TURN_EDIT_PROJECTION_CONFLICT");
  const text = rewind.payload.replacementUser.text;
  const alreadyReplaced = originalUser.content === text && originalUser.at === rewind.at;
  const paired = originalAnswer?.role === "model" && originalAnswer.answersUserMessageId === originalUser.id;
  const exactProjection = alreadyReplaced && paired && originalAnswer.id === nextAssistant;
  if (exactProjection && (originalAnswer.runSnapshot?.runId === rewind.runId
      || session.runPresentations?.[nextAssistant]?.runId === rewind.runId)) return session; // normal settled, running, or already recovered
  if (alreadyReplaced && !exactProjection || exactProjection && (originalAnswer.content || originalAnswer.runSnapshot?.runId))
    throw Error("WORK_CODE_TURN_EDIT_PROJECTION_CONFLICT");

  if (!alreadyReplaced && (!paired || (originalUser.content !== oldText && originalUser.modelContext?.trim() !== oldText)
      || originalAnswer.runSnapshot?.terminalStatus !== "success" || !originalAnswer.runSnapshot.runId
      || !entries.some(entry => entry.kind === "assistant" && entry.seq > source.seq && entry.seq < rewind.seq
        && entry.turnId === originalAnswer.id && entry.runId === originalAnswer.runSnapshot!.runId))) {
    throw Error("WORK_CODE_TURN_EDIT_PROJECTION_CONFLICT");
  }

  const answer: ChatMessage = {
    id: nextAssistant,
    role: "model", answersUserMessageId: originalUser.id, at: rewind.at,
    content: "编辑已保存，上次重发没有启动。未自动重试。",
    runSnapshot: { runId: rewind.runId, status: "terminal", terminalStatus: "runtime_error", updatedAt: rewind.at },
  };
  if (session.messages.some((row, index) => row.id === answer.id && (index !== userIndex + 1 || !paired)))
    throw Error("WORK_CODE_TURN_EDIT_PROJECTION_CONFLICT");
  const tail = session.messages.slice(userIndex + (paired ? 2 : 1));
  const saved = chatsStore.replaceMessagesTail(sessionId, userIndex, [
    { id: originalUser.id, role: "user", content: text, at: rewind.at }, answer, ...tail,
  ]);
  if (!saved || saved.messages[userIndex]?.content !== text || saved.messages[userIndex + 1]?.id !== answer.id)
    throw Error("WORK_CODE_TURN_EDIT_PROJECTION_FAILED");
  return saved;
}

export async function recoverTaskTurnEditBeforeRun(transcript: ConversationTranscriptStore, session: ChatSession, ownerRunId: string): Promise<{ session: ChatSession | null; recoveredAnchor?: string }> {
  if (!workSession(session) || ownedByAnotherRun(session.id, ownerRunId) || chatsStore.protectedRunTurnIds(session).length)
    return { session };
  return transcript.withReadLease(session.id, async read => {
    const { entries } = await read();
    const last = entries.at(-1);
    return { session: reconcileTaskTurnEditDisplay(session.id, entries, ownerRunId), recoveredAnchor: editAssistantId(last) ? last?.turnId : undefined };
  });
}
