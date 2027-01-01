import { WORK_CODE_TURN_EDIT_NO_PROOF } from "../../../shared/work-code-turn-edit";
import { createHash } from "node:crypto";
import { projectTranscriptRewindAnchor } from "./conversation-transcript-settlement";
import type { ChatMessage as UiChatMessage, ChatSession, PendingChatAttachment } from "../../../shared/chat-types";
import type { ConversationTranscriptStore } from "./conversation-transcript-store";
import { workCodeEditRewindPrefix, type TranscriptAppendInput, type TranscriptEntry, type TranscriptSnapshot } from "./conversation-transcript-types";

/** Process-local proof of the actual canonical ordinary turn, not a persisted permission. */
export type CanonicalTurnProof = Readonly<{
  runId:string;userTurnId:string;assistantTurnId:string;userEntryId:string;assistantEntryId:string;
  revision:number;throughSeq:number;digest:string;
}>;
export function canonicalTurnProof(snapshot:TranscriptSnapshot,identity:Pick<CanonicalTurnProof,"runId"|"userTurnId"|"assistantTurnId"|"userEntryId"|"assistantEntryId">):CanonicalTurnProof|undefined {
  try {
    const anchor=projectTranscriptRewindAnchor(snapshot.entries);
    const user=snapshot.entries.find(entry=>entry.seq===anchor?.seq);
    const answer=[...snapshot.entries].reverse().find(entry=>entry.kind==="assistant"&&entry.seq>(anchor?.seq??Infinity));
    if(!anchor||anchor.turnId!==identity.userTurnId||!user||user.id!==identity.userEntryId
      ||!answer||answer.kind!=="assistant"||answer.id!==identity.assistantEntryId||answer.runId!==identity.runId||answer.turnId!==identity.assistantTurnId
      ||answer.payload.role!=="assistant"||answer.sSettlement||answer.roundId==="s-response")return undefined;
    const prior=user.kind==="user"?user.payload:user.kind==="turn_rewind"?user.payload.replacementUser:undefined;
    if(!prior||prior.attachments?.length)return undefined;
    return Object.freeze({runId:identity.runId,userTurnId:identity.userTurnId,assistantTurnId:identity.assistantTurnId,userEntryId:identity.userEntryId,assistantEntryId:identity.assistantEntryId,revision:anchor.revision,throughSeq:snapshot.throughSeq,
      digest:createHash("sha256").update(JSON.stringify([user,answer])).digest("hex")});
  }catch{return undefined;}
}
export interface TranscriptRewindRequest { disposition: "keep_user" | "replace_user"; anchorUserTurnId: string }
function modelText(message: UiChatMessage, forceUserContent = false): string {
  if (forceUserContent) return message.content;
  return message.modelContext?.trim() || message.content;
}
function stableAttachments(message: UiChatMessage): PendingChatAttachment[] | undefined {
  const attachments = message.attachments?.map(({ kind, name, filePath, ...extra }) => ({
    kind, name, filePath,
    ...(kind === "image" && "mime" in extra && extra.mime ? { mime: extra.mime } : {}),
    ...(kind === "image" && "caption" in extra && extra.caption ? { caption: extra.caption } : {}),
    ...(kind === "image" && "hasAnnotations" in extra && extra.hasAnnotations ? { hasAnnotations: true } : {}),
  }));
  return attachments?.length ? attachments : undefined;
}

export async function prepareTranscriptDispatch(input: {
  store: ConversationTranscriptStore; session: ChatSession; userTurnId: string; assistantTurnId?: string; runId: string;
  rewind?: TranscriptRewindRequest; forceUserContent?: boolean;
  /** Main-owned callback only; never supplied by the renderer. This is not an origin receipt. */
  canSkipEmptyBackfill?: () => boolean;
  /** Internal Main proof only; not a display flag or a model/permission grant. */
  rejectedWorkspacePairs?: ReadonlyArray<readonly [string,string]>;
  taskEdit?: { previousRunId: string; previousAssistantTurnId: string; oldText: string; oldModelText?: string; assertCurrent: () => void; proof?:CanonicalTurnProof };
}): Promise<TranscriptEntry|undefined> {
  const { store: transcript, session: conversation, userTurnId: userId, runId: run, rewind: revisionRequest } = input;
  const user = conversation.messages.find((entry) => entry.id === userId && entry.role === "user");
  if (!user) throw new Error("TRANSCRIPT_USER_TURN_NOT_FOUND");
  const position = conversation.messages.indexOf(user);
  if (input.assistantTurnId !== undefined) {
    const following = conversation.messages[position + 1];
    if (!input.assistantTurnId || input.assistantTurnId === userId || position !== conversation.messages.length - 2
      || conversation.messages.filter((entry) => entry.id === userId).length !== 1
      || conversation.messages.filter((entry) => entry.id === input.assistantTurnId).length !== 1
      || following?.id !== input.assistantTurnId || following.role !== "model" || following.answersUserMessageId !== userId
      || following.content !== "" || following.modelContext?.trim() || revisionRequest && revisionRequest.anchorUserTurnId !== userId) {
      throw Error("TRANSCRIPT_DISPATCH_BINDING_INVALID");
    }
  }
  const persisted = await transcript.read(conversation.id);
  if (input.taskEdit) {
    const { previousRunId, previousAssistantTurnId, oldText, oldModelText, assertCurrent,proof } = input.taskEdit;
    const currentProof=proof&&canonicalTurnProof(persisted,proof);
    if(proof&&(!currentProof||currentProof.revision!==proof.revision||currentProof.throughSeq!==proof.throughSeq||currentProof.digest!==proof.digest))
      throw Error(WORK_CODE_TURN_EDIT_NO_PROOF);
    const previous = [...persisted.entries].reverse().find(entry => entry.kind === "user" || entry.kind === "turn_rewind");
    const priorUser = previous?.kind === "user" ? previous.payload : previous?.payload.replacementUser;
    if (!input.assistantTurnId || revisionRequest?.disposition !== "replace_user" || !previous || previous.turnId !== userId || !previous.revision
        || !priorUser || priorUser.attachments?.length || priorUser.text !== oldText && priorUser.text !== oldModelText
        || !persisted.entries.some(entry => entry.kind === "assistant" && entry.seq > previous.seq
          && entry.turnId === previousAssistantTurnId && entry.runId === previousRunId)) throw Error("WORK_CODE_TURN_EDIT_DENIED");
    return await transcript.append(conversation.id, {
      id: `${workCodeEditRewindPrefix(run)}${input.assistantTurnId}`, at: user.at, kind: "turn_rewind", runId: run, turnId: userId,
      revision: previous.revision + 1,
      payload: { anchorUserTurnId: userId, disposition: "replace_user", reason: "edit", replacementUser: { text: user.content } },
    }, {
      throughSeq: persisted.throughSeq,
      validate: async () => { assertCurrent(); },
      commit: async write => { assertCurrent(); return await write(); },
      checkCurrent: assertCurrent,
    });
  }
  const known: TranscriptEntry[] = [...persisted.entries];
  const identities = new Set(persisted.entries.map((entry) => entry.id));
  const marker = `backfill:v1:${conversation.id}`;
  if (!identities.has(marker)) {
    const history = input.assistantTurnId === undefined ? conversation.messages : conversation.messages.slice(0, position + (revisionRequest ? 1 : 0));
    // A marker denotes actual (or unproven) legacy import, not an ordinary
    // canonical dispatch. Incomplete earlier imports remain legacy even if
    // all their display rows happen to be covered this time.
    let imported=known.some(entry=>entry.kind==="backfill_boundary"||entry.id.startsWith("backfill:v1:"));
    const canonicalUsers=new Set<string>(),canonicalAssistants=new Set<string>();
    const indexCanonical=(entry:TranscriptEntry)=>{
      if(!entry.turnId)return;
      if(entry.kind==="user"||entry.kind==="turn_rewind"&&entry.payload.disposition==="replace_user")canonicalUsers.add(entry.turnId);
      if(entry.kind==="assistant")canonicalAssistants.add(entry.turnId);
    };
    known.forEach(indexCanonical);
    const rejected=new Set<string>();
    for(const [u,a] of input.rejectedWorkspacePairs??[]){
      if(u===userId||a===input.assistantTurnId||known.some(entry=>entry.turnId===u||entry.turnId===a
        ||entry.id===`backfill:v1:${u}`||entry.id===`backfill:v1:${a}`))continue;
      rejected.add(u);rejected.add(a);
    }
    for (const display of history) {
      // Keep both visible in F0. Do not replay an unexecuted request, create a fake answer or
      // promote an omitted pair into fresh, fully verified canonical history.
      if(rejected.has(display.id)){imported=true;continue;}
      if (!revisionRequest && display.id === userId) continue;
      if (input.assistantTurnId !== undefined &&
        (display.role==="user"?canonicalUsers:canonicalAssistants).has(display.id)) continue;
      const id = `backfill:v1:${display.id}`;
      if (identities.has(id)) continue;
      const draft: TranscriptAppendInput = display.role === "user"
        ? { id, at: display.at, kind: "user", ...(display.runInsertion ? { runId: display.runInsertion.runId } : {}), turnId: display.id, revision: 1, payload: { text: modelText(display, input.forceUserContent), attachments: stableAttachments(display) } }
        : { id, at: display.at, kind: "assistant", payload: { role: "assistant", content: modelText(display, input.forceUserContent) } };
      const saved = await transcript.append(conversation.id, draft);
      imported=true;
      identities.add(saved.id);
      known.push(saved);
      indexCanonical(saved);
    }
    const canonicalDispatch=input.forceUserContent===true&&input.assistantTurnId!==undefined&&
      !revisionRequest&&typeof input.canSkipEmptyBackfill==="function";
    // Empty first dispatch requires actual Main CREATE/APPEND proof. On a
    // nonempty canonical continuation with no new import there is likewise
    // nothing to backfill. Omission itself confers no history trust: the
    // existing writer and reader still prove all physical typed origins.
    const omitEmpty=canonicalDispatch&&!imported&&
      (persisted.entries.length>0?canonicalUsers.size>0:input.canSkipEmptyBackfill?.()===true);
    if(!omitEmpty){
      const saved = await transcript.append(conversation.id, { id: marker, at: user.at, kind: "backfill_boundary", payload: { note: "UI 会话历史确定性回填边界" } });
      identities.add(saved.id);
      known.push(saved);
    }
  }
  // #96：之前运行中插入的消息已进聊天历史、会话记录却没写成（运行失败、取消或应用退出），
  // 在本次运行写自己的用户消息之前按聊天历史顺序补上。只补缺失的，已有同一轮次的条目一律不动。
  for (const display of conversation.messages) {
    if (display.role !== "user" || !display.runInsertion || display.runInsertion.runId === run || display.id === userId) continue;
    if (known.some((entry) => entry.turnId === display.id
      && (entry.kind === "user" || entry.kind === "turn_rewind" && entry.payload.disposition === "replace_user"))) continue;
    const saved = await transcript.append(conversation.id, { id: `user:v1:${display.id}:r1`, at: display.at, kind: "user", runId: display.runInsertion.runId,
      turnId: display.id, revision: 1, payload: { text: display.content, attachments: stableAttachments(display) } });
    // first-write-wins on the id: an existing entry with another text, run or revision is not this insertion.
    if (saved.kind !== "user" || saved.turnId !== display.id || saved.runId !== display.runInsertion.runId || saved.revision !== 1
      || saved.payload.text !== display.content) throw Error("TRANSCRIPT_INSERTION_RECONCILE_CONFLICT");
    identities.add(saved.id);
    known.push(saved);
  }
  if (revisionRequest) {
    const id = `${run}:rewind:${revisionRequest.anchorUserTurnId}`;
    if (!identities.has(id)) {
      if (revisionRequest.disposition === "replace_user") {
        const previous = known.filter((entry) => entry.turnId === revisionRequest.anchorUserTurnId && typeof entry.revision === "number"
          && (input.assistantTurnId === undefined || entry.kind === "user" || entry.kind === "turn_rewind" && entry.payload.disposition === "replace_user"))
          .reduce((highest, entry) => Math.max(highest, entry.revision ?? 0), 0);
        await transcript.append(conversation.id, {
          id, at: user.at, kind: "turn_rewind", runId: run, turnId: revisionRequest.anchorUserTurnId, revision: previous + 1,
          payload: { anchorUserTurnId: revisionRequest.anchorUserTurnId, disposition: "replace_user", reason: "edit",
            replacementUser: { text: modelText(user, input.forceUserContent), attachments: stableAttachments(user) } },
        });
      } else await transcript.append(conversation.id, {
        id, at: user.at, kind: "turn_rewind", runId: run, turnId: revisionRequest.anchorUserTurnId,
        payload: { anchorUserTurnId: revisionRequest.anchorUserTurnId, disposition: "keep_user", reason: "regenerate" },
      });
    }
    return;
  }
  return await transcript.append(conversation.id, { id: `user:v1:${userId}:r1`, at: user.at, kind: "user", turnId: userId, revision: 1,
    payload: { text: modelText(user, input.forceUserContent), attachments: stableAttachments(user) } });
}
