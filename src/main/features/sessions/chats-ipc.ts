// 聊天会话的 IPC 层：把 chats-store 的纯数据接口开放给渲染进程。
//
// 写入成功后向窗口广播 `chats:changed`，让设置中心的聊天面板刷新列表，
// 也让聊天窗口在标题被改名等情况下保持同步。
//
// 来源隔离：由渲染进程发起的写入，广播时会跳过发起它的窗口（sender）。
// 发起方已经拿到最新状态，不必被自己的写入再唤醒；聊天窗口的 onChanged
// 因此只对真正的外部变更触发（别的窗口，或主进程自己发起的写入，
// 例如外部主动消息的提交）。这样可以避免本窗口 saveSession() 的广播
// 回来重载当前会话，把临时的思考消息清掉的竞态。
//
// `chats:open-in-chat-window` 要创建 BrowserWindow，由 src/main/index.ts 注册，
// 不在这里；本模块只处理纯数据操作。

import { MAX_CONVERSATION_CHECKPOINT_BYTES, type ConversationCompactionAction, type ConversationCompactionResult } from "../../../shared/conversation-compaction";
import { isHarnessTier } from "../../../shared/harness-tier";
import type { MainDesktopMemory } from "../../agent/memory-runtime/main-desktop-memory";
import { mainAttachmentReferences } from "../../memory/context/main-attachment-projection";
import { canonicalJson } from "../../memory/core/repository-types";
import { app, BrowserWindow, type WebContents, dialog, shell } from "electron";
import { randomUUID } from "crypto";
import { IPC } from "../../../shared/ipc-channels";
import { createIpcScope, type IpcScope } from "../../base/ipc/ipc-scope";
import type { ChatMessage, ChatSession, ConversationMode, ConversationWorkspaceBinding, PendingChatMessage, PendingChatEnqueueInput } from "../../../shared/chat-types";
import { withoutPrivateReasoning } from "../../../shared/run-display";
import * as chatsStore from "./chats-store";
import type { WorkspaceBindingOwner } from "./workspace-binding-owner";
import { createWorkspaceFolderChoices } from "./workspace-folder-choices";
import { isRunAdjustmentInFlight } from "../../agent/runtime/pending-adjustment";
import * as fs from "fs";
import * as path from "path";
import { createWorkMarkdownSnapshot } from "./work-markdown-export";
import { inspectWorkReadDocument, isWorkReadScopeCurrent, WORK_READ_PAGE_LINES } from "./work-read-scope";
import { getDefaultModelProfile, loadModelSettings, resolveModelSettingsProfile } from "../../model/config/model-settings";
import { resolveRunContextWindow } from "../../model/config/ollama-show";
import { FileToolOutputStore } from "../../agent/loop/tool-output/file-tool-output-store";
import { getAgentRunStore } from "../../agent/loop/run-store";
import { projectRunInsertions } from "./run-insertion-projection";
import { getConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";
import { reconcileTaskTurnEditDisplay } from "../chat/work-code-turn-edit";
import { projectSSettlementMessages } from "../../agent/loop/conversation-transcript-context";
import { getStorageContext } from "../../base/storage/storage-context";
import { getCurrentLevel } from "../../platform/permission/permission";
import { getWorkspaceExecutionCoordinator } from "../../tooling/execution/execution-coordinator";
import { getRunReviewTracker, reviewTargetVersion } from "../../agent/review/run-review-tracker";
import { getAdapterForConfig } from "../../model/providers";
import { activeChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import { capturePlanningDispatchIntent, samePlanningDispatchIntent, isUserPlanning } from "../../agent/tools/plan-mode";
import { isPrivateSideSession } from "../../platform/interaction/side-chat-owner";
import { DEFAULT_CONTEXT_WINDOW_TOKENS, defaultContextWindowTokensForEndpoint } from "../../../shared/context-window";
import { createSecondaryModelTasks } from "../../model/providers/secondary-model-tasks";
import { callSummarizeModel } from "../../agent/loop/context-manager";
import { buildContextUsageSnapshot } from "../../agent/loop/context-usage";
import type { LlmClient } from "../../agent/services/llm/llm-client";
import { enqueueLLMTask } from "../../model/queue/llm-queue";
import { createConversationTitleService, type ConversationTitleService } from "./conversation-title-service";
import { logger, LogTag } from "../../base/logging/logger";

let unwatchRecoveredRuns: (() => void) | undefined;

/** Messages as the user sees them: the formal transcript overrides the cached text and settlement of each reply. */
export async function projectSettledMessages(id: string, messages: readonly ChatMessage[]): Promise<ChatMessage[]> {
  const transcripts = getConversationTranscriptStore(getStorageContext().dataRoot);
  return transcripts.withReadLease(id, async (read) => projectSSettlementMessages(messages, (await read()).entries).map(withoutPrivateReasoning));
}

function broadcastChanged(skip?: WebContents | null): void {
  BrowserWindow.getAllWindows().forEach((win) => {
    if (win.isDestroyed()) return;
    // 来源隔离：渲染进程自己的写入不必再广播回它自己
    if (skip && win.webContents === skip) return;
    try {
      win.webContents.send(IPC.CHATS_CHANGED);
    } catch {
      // 刚创建、尚未 ready 的窗口发送时可能抛错，忽略
    }
  });
}

/** 主动压缩所针对的模型窗口大小，和渲染层 ChatPage 每轮 run 的 slice(-16) 一致。 */
const COMPACT_MODEL_WINDOW = 16;
/** 主动压缩后保留的最近消息数（约三轮对话），窗口内更早的消息摘要为一条记忆。 */
const COMPACT_KEEP_RECENT = 6;
/** 同一会话压缩进行中时，拒绝再次触发。 */
const compactingSessions = new Set<string>();

function visibleUserText(content: string): string {
  return content.replace(/\[sticker:[^\]]+\]/gi, "").trim();
}

/** Fields only Main may set: the S projection and the run insertion marker. */
function stripSProjection(message: ChatMessage): ChatMessage {
  const { sSettlement: _projection, runInsertion: _insertion, planIntent:_plan, ...stored } = message;
  return stored;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// 字符串字段缺失或类型不对时按空串处理
const textOrEmpty = (value: unknown): string => (typeof value === "string" ? value : "");

/** 不读取附件内容，按 claimPendingMessage 的口径构造稳定的用户消息。 */
function pendingUserMessage(head: PendingChatMessage): ChatMessage {
  const message: ChatMessage = { id: head.id, role: "user", content: head.rawContent, at: Date.now() };
  if (head.userSticker) message.sticker = head.userSticker;
  if (head.attachments?.length) {
    message.attachments = head.attachments.map((item) => {
      if (item.kind === "image") {
        return {
          kind: "image" as const,
          name: item.name,
          filePath: item.filePath,
          mime: item.mime ?? "application/octet-stream",
          caption: item.caption,
          status: "pending" as const,
          ...(item.hasAnnotations ? { hasAnnotations: true } : {}),
        };
      }
      return {
        kind: "document" as const,
        name: item.name,
        filePath: item.filePath,
        status: "pending" as const,
        ...(item.readScope ? { readScope: item.readScope } : {}),
      };
    });
  }
  return message;
}

type ChatsIpcOptions = {
  workspaceBindingOwner?: WorkspaceBindingOwner;
  getChatContents?: () => WebContents | undefined;
  titleService?: ConversationTitleService;
  llmClient?: LlmClient;
  isPrimaryModelBusy?: () => boolean;
  memory?: Pick<MainDesktopMemory, "appendUser" | "mutate" | "ownsSession"> & {
    readonly usesCanonicalUserContent?: boolean;
    noteFreshHistorySession?(id:string,mode:ConversationMode):void;
    compactConversation?(event: Pick<import("electron").IpcMainInvokeEvent,"sender" | "senderFrame">,
      id:string, action?:ConversationCompactionAction):Promise<ConversationCompactionResult>;
  };
};

// 手动压缩：窗口外的历史只是界面记录，不进入模型上下文，原样保留；
// 窗口内保留最近若干条，更早的摘要成一条记忆消息（格式与 Chat 模式循环内的
// 自动压缩一致，下一轮 run 归一化后会作为 assistant 消息进入模型上下文）。
function readCompactionAction(raw: unknown): ConversationCompactionAction | undefined {
  if (raw === undefined) return {type:"compact"};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const {type,checkpointId,text} = raw as {type?:unknown; checkpointId?:unknown; text?:unknown};
  if ((type === "read" || type === "compact" || type === "cancel") && Object.keys(raw).length === 1) return {type};
  if (type === "edit" && Object.keys(raw).every(key => ["type","checkpointId","text"].includes(key))
    && typeof checkpointId === "string" && checkpointId.trim() && checkpointId.length <= 256
    && typeof text === "string" && text.length <= MAX_CONVERSATION_CHECKPOINT_BYTES && text.trim()
    && Buffer.byteLength(text) <= MAX_CONVERSATION_CHECKPOINT_BYTES) return {type,checkpointId,text};
}

async function compactSession(sessionId: string, memory: ChatsIpcOptions["memory"]) {
  if (memory?.ownsSession?.(sessionId)) return { ok: false, error: "MEMORY_CONTEXT_LEGACY_COMPACTION_UNSUPPORTED" };
  if (compactingSessions.has(sessionId)) return { ok: false, error: "正在压缩，请稍候" };
  const session = chatsStore.getSession(sessionId);
  if (!session) return { ok: false, error: "会话不存在" };

  const inWindow = session.messages.slice(-COMPACT_MODEL_WINDOW);
  const recent = inWindow.slice(-COMPACT_KEEP_RECENT);
  const toSummarize = inWindow.slice(0, -COMPACT_KEEP_RECENT);
  const tooShort = { ok: false, error: "对话还很短，不需要压缩" };
  if (toSummarize.length === 0) return tooShort;

  // 界面消息转模型消息，口径同 normalizeChatMessages：model 映射为 assistant，空内容丢弃
  const history = toSummarize
    .filter((m) => typeof m.content === "string" && m.content.trim())
    .map((m) => ({
      role: m.role === "user" ? ("user" as const) : ("assistant" as const),
      content: m.content,
    }));
  if (history.length === 0) return tooShort;

  compactingSessions.add(sessionId);
  try {
    const base = loadModelSettings();
    const settings = session.modelProfileId ? resolveModelSettingsProfile(base, session.modelProfileId) : base;
    if (!settings.summarizerProfileId && !settings.baseUrl) {
      return { ok: false, error: "还没有填写 API URL，请先在设置里保存 API 配置。" };
    }
    const { provider, baseUrl, model, apiKey, explicitTransport, reasoning } = settings;

    // 摘要失败直接返回错误，不落库也不动原消息，历史安全优先
    const contextWindowTokens = settings.summarizerProfileId
      ? settings.contextWindowTokens ?? defaultContextWindowTokensForEndpoint(settings) ?? DEFAULT_CONTEXT_WINDOW_TOKENS
      : await resolveRunContextWindow(settings);
    const summary = settings.summarizerProfileId
      ? await createSecondaryModelTasks(settings, loadModelSettings).summarize(history)
      : await callSummarizeModel(history, getAdapterForConfig({ provider, baseUrl, model, apiKey, explicitTransport, reasoning }),
        { ...settings, contextWindowTokens });
    if (settings.summarizerProfileId) {
      const current = chatsStore.getSession(sessionId);
      if (!current || current.modelProfileId !== session.modelProfileId
        || JSON.stringify(current.messages) !== JSON.stringify(session.messages)) {
        return { ok: false, error: "SECONDARY_SUMMARY_HISTORY_CHANGED" };
      }
    }
    const summaryMessage: ChatMessage = {
      id: `compact-${randomUUID().slice(0, 8)}`, role: "model",
      content: `[此前对话已压缩为记忆摘要]\n${summary}`, at: Date.now(),
    };

    const oldMessageCount = session.messages.length - COMPACT_MODEL_WINDOW;
    const untouched = session.messages.slice(0, settings.summarizerProfileId ? Math.max(0, oldMessageCount) : oldMessageCount);
    const nextMessages = [...untouched, summaryMessage, ...recent];
    if (!chatsStore.replaceMessages(sessionId, nextMessages)) return { ok: false, error: "会话不存在" };

    // 压缩成功后写入会话级上下文快照，环形图立刻体现压缩效果（手动压缩不产生 run，
    // 也就没有 preRequest 快照）。除 conversation 外的分类压缩前后不变，
    // 继承最近一条消息级快照；conversation 分类按压缩后的消息重新计算。
    const previous = session.messages.filter((m) => m.contextUsage).pop()?.contextUsage;
    const modelMessages = nextMessages
      .filter((m) => typeof m.content === "string" && m.content.trim())
      .map((m) => ({
        role: m.role === "user" ? ("user" as const) : ("assistant" as const),
        content: m.content as string,
      }));
    const snapshot = buildContextUsageSnapshot({
      phase: "terminal",
      contextWindowTokens,
      personaContent: "",
      messages: modelMessages as never,
    });
    if (previous) {
      snapshot.categories = snapshot.categories.map((cat) =>
        cat.key === "conversation" || cat.key === "toolDefinitions"
          ? cat
          : { key: cat.key, tokens: previous.categories.find((c) => c.key === cat.key)?.tokens ?? 0 },
      );
      snapshot.totalTokens = snapshot.categories.reduce((sum, cat) => sum + cat.tokens, 0);
    }
    chatsStore.setSessionContextUsage(sessionId, snapshot);

    // 结果是主进程改写的，发起窗口并不知道；必须广播给包括 sender 在内的所有窗口，
    // 让聊天窗口重载，所以不能走跳过 sender 的来源隔离
    broadcastChanged();
    return { ok: true, before: session.messages.length, after: nextMessages.length };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  } finally {
    compactingSessions.delete(sessionId);
  }
}

/** Internal run records and frozen pending messages stay in Main. */
function publicSession<T extends object>(value: T | null): T | null {
  if (!value) return value;
  const result = { ...value } as T & { runPresentations?: ChatSession["runPresentations"]; activeRunTurnIds?: string[]; messages?: ChatMessage[] };
  if (Array.isArray(result.messages)) result.messages = result.messages.map(withoutPrivateReasoning);
  // A reply whose text is already projected as terminal can still be settling in Main; the page must keep asking.
  const mode = (value as Partial<ChatSession>).mode;
  const active = mode === "work" || mode === "code" ? chatsStore.protectedRunTurnIds(result)
    : Object.values(result.runPresentations ?? {})
      .filter(record => record.phase === "running" || record.phase === "settling").map(record => record.assistantTurnId);
  delete result.runPresentations;
  delete result.activeRunTurnIds;
  if (active.length) result.activeRunTurnIds = active;
  return result;
}

export function registerChatsIpc(ipcOption?: IpcScope, options: ChatsIpcOptions = {}): void {
  chatsStore.assertWorkspaceOwnerRegistration(options.workspaceBindingOwner);
  const ipc = ipcOption ?? createIpcScope();
  // A final message recovered at startup may land long after the page stopped polling; tell it.
  unwatchRecoveredRuns?.();
  unwatchRecoveredRuns = chatsStore.onRecoveredRunTerminal(() => broadcastChanged());
  const memory = options.memory;
  const titleService =
    options.titleService ??
    (options.llmClient
      ? createConversationTitleService({
          onTitleChanged: () => broadcastChanged(),
          enqueueTask: enqueueLLMTask,
          llmClient: options.llmClient,
          isPrimaryModelBusy: options.isPrimaryModelBusy,
          resolveSettings: (session) => resolveModelSettingsProfile(loadModelSettings(), session.modelProfileId),
          setGeneratedTitle: chatsStore.setGeneratedTitle,
          getSession: chatsStore.getSession,
        })
      : undefined);

  // 找出内容发生变化（含新增、删除）的用户消息 id
  const changedUsers = (id: string, next: ChatMessage[]): string[] => {
    const before = chatsStore.getSession(id)?.messages ?? [];
    const userIds = new Set([...before, ...next].filter((m) => m.role === "user").map((m) => m.id));
    const sameId = (list: ChatMessage[], target: string) => JSON.stringify(list.filter((m) => m.id === target));
    return [...userIds].filter((target) => sameId(before, target) !== sameId(next, target));
  };
  const mutate = <T>(event: any, id: string, ids: string[], commit: () => T): T | Promise<T> =>
    memory ? memory.mutate(event, id, ids, commit) : commit();

  chatsStore.initialize(options.workspaceBindingOwner);
  const choices=options.workspaceBindingOwner ? createWorkspaceFolderChoices(options.workspaceBindingOwner,()=>options.getChatContents?.(),activeChatTargetRegistry,validateAndNormalizeWorkspace,(id,mode)=>chatsStore.workspaceScopeForSelection(options.workspaceBindingOwner!,id,mode)) : undefined;
  // 进程刚启动时没有任何存活的运行，磁盘上遗留的插话标记都已过期，清回普通队列
  chatsStore.clearStalePendingAdjustMarks();

  ipc.handle(IPC.CHATS_LIST, (_event, opts?: { mode?: ConversationMode }) => chatsStore.listSessions(opts));

  const project = async <T extends { messages: ChatMessage[]; mode?: ConversationMode }>(id: string, value: T | null, entries?: TranscriptEntry[]): Promise<T | null> => {
    if (!value) return value;
    value = publicSession(value)!;
    const { dataRoot } = getStorageContext();
    const messages = entries ? projectSSettlementMessages(value.messages, entries) : await projectSettledMessages(id, value.messages);
    if (value.mode !== "work" && value.mode !== "code") return { ...value, messages };
    return { ...value, messages: projectRunInsertions(id, messages,
      runId => getAgentRunStore(dataRoot).insertionEvidence(runId)) };
  };
  ipc.handle(IPC.CHATS_GET, async (_event, id: string) => {
    if (isPrivateSideSession(id)) return null;
    const session = chatsStore.getSession(id);
    if (session?.mode !== "work" && session?.mode !== "code") return project(id, session);
    const transcript = getConversationTranscriptStore(getStorageContext().dataRoot);
    return transcript.withReadLease(id, async read => {
      const { entries } = await read();
      return project(id, reconcileTaskTurnEditDisplay(id, entries), entries);
    });
  });

  ipc.handle(IPC.CHATS_EXPORT_WORK_MARKDOWN, async (event, id: unknown) => {
    if (typeof id !== "string" || !id) return { ok: false, error: "invalid-session" };
    if (isPrivateSideSession(id)) return { ok: false, error: "work-task-not-finished" };
    const session = chatsStore.getSession(id);
    const markdown = session && createWorkMarkdownSnapshot(session);
    if (!markdown) return { ok: false, error: "work-task-not-finished" };
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) return { ok: false, error: "no-window" };
    const picked = await dialog.showSaveDialog(owner, {
      properties: ["showOverwriteConfirmation"],
      filters: [{ name: "Markdown", extensions: ["md"] }],
      defaultPath: "work-task.md",
      title: "导出 Work 任务",
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    await fs.promises.writeFile(picked.filePath, markdown, "utf8");
    return { ok: true };
  });

  ipc.handle(
    IPC.CHATS_CREATE,
    (event, payload?: { title?: string; identityId?: string | null; mode?: ConversationMode; temporary?: unknown; workspaceSelectionRef?:string; inheritWorkspaceFrom?:{sessionId:string;bindingId:string} }) => {
      // Older renderers must not turn a retired private request into persisted history.
      // Explicit false is the old ordinary-create shape; any other supplied value fails closed.
      if (payload && Object.prototype.hasOwnProperty.call(payload,"temporary") && payload.temporary !== false) {
        throw new Error("TEMPORARY_CHAT_RETIRED");
      }
      const source = !payload?.workspaceSelectionRef ? choices?.inherit(event,payload?.mode,payload?.inheritWorkspaceFrom) : undefined;
      const created = chatsStore.createSession({
        title: payload?.title,
        identityId: payload?.identityId ?? null,
        mode: payload?.mode,
        modelProfileId: getDefaultModelProfile()?.id,
      },choices?.trusted(event) ? options.workspaceBindingOwner : undefined);
      if(choices && choices.trusted(event)){
        memory?.noteFreshHistorySession?.(created.id,created.mode);
        if(payload?.workspaceSelectionRef)choices.reserveNew(event,payload.workspaceSelectionRef,created.id,created.mode);
        else if(source?.current() && source.binding && source.directory && source.directoryCurrent()){
          const committed=chatsStore.setWorkspaceBinding(created.id,{...source.binding,boundAt:Date.now()},source.directory);
          if(committed)created.workspaceBinding=committed.workspaceBinding;
        }
      }
      broadcastChanged(event.sender);
      return publicSession(created);
    },
  );

  ipc.handle(IPC.CHATS_APPEND, async (event, payload: { id: string; message: ChatMessage }) => {
    if (!payload || !payload.id || !payload.message || isPrivateSideSession(payload.id)) return null;
    const { id, message } = payload;
    const commit = () => chatsStore.appendMessage(id, stripSProjection(message));
    const session =
      message.role === "user" && memory
        ? await memory.appendUser(event, id, message, commit)
        : await mutate(event, id, [], commit);
    if (!session) return publicSession(session);

    broadcastChanged(event.sender);
    if (message.role === "user" && !memory?.ownsSession?.(id)) {
      titleService?.schedule({
        sessionId: id,
        userMessageId: message.id,
        text: visibleUserText(message.content),
      });
    }
    return publicSession(session);
  });

  ipc.handle(IPC.CHATS_UPSERT, async (event, payload: { id: string; message: ChatMessage } | null | undefined) => {
    if (!payload?.id || !payload.message || isPrivateSideSession(payload.id)) return null;
    const { id, message } = payload;
    const before = chatsStore.getSession(id)?.messages ?? [];
    const next = before.filter((m) => m.id !== message.id).concat(message);
    if (memory?.ownsSession?.(id) && changedUsers(id, next).length) {
      throw Error("MEMORY_CONTEXT_TRANSCRIPT_EDIT_UNSUPPORTED");
    }
    const session = await mutate(event, id, changedUsers(id, next), () =>
      chatsStore.upsertMessage(id, stripSProjection(message)),
    );
    if (session) broadcastChanged(event.sender);
    return publicSession(session);
  });

  ipc.handle(
    IPC.CHATS_REPLACE_TAIL,
    async (event, payload: { id: string; startIndex: number; messages: ChatMessage[] }) => {
      if (!payload?.id || !Array.isArray(payload.messages) || isPrivateSideSession(payload.id)) return null;
      const { id, startIndex, messages } = payload;
      const before = chatsStore.getSession(id)?.messages ?? [];
      const next = before.slice(0, startIndex).concat(messages);

      if (memory?.ownsSession?.(id) && changedUsers(id, next).length) {
        // 记忆接管的会话只允许一种用户消息改动：重新生成最后一条用户消息
        const lastUserIndex = before.map((m) => m.role).lastIndexOf("user");
        const old = before[lastUserIndex];
        const replacement = messages.filter((m) => m.role === "user");
        const notRegenerate =
          startIndex !== lastUserIndex ||
          !old ||
          replacement.length !== 1 ||
          replacement[0].id !== old.id ||
          replacement[0].modelContext;
        if (notRegenerate) throw Error("MEMORY_CONTEXT_TRANSCRIPT_EDIT_UNSUPPORTED");

        const newAttachments = replacement[0].attachments;
        if (newAttachments?.length) {
          const scopeOf = (list: NonNullable<ChatMessage["attachments"]>) =>
            canonicalJson(list.map((item) => (item.kind === "document" ? item.readScope ?? null : null)));
          const refsOf = (list: NonNullable<ChatMessage["attachments"]>) =>
            canonicalJson(mainAttachmentReferences(list));
          const denied =
            memory.usesCanonicalUserContent !== true ||
            !old.attachments?.length ||
            refsOf(newAttachments) !== refsOf(old.attachments) ||
            scopeOf(newAttachments) !== scopeOf(old.attachments);
          if (denied) throw Error("MEMORY_ATTACHMENT_DENIED");
        }
      }

      const session = await mutate(event, id, changedUsers(id, next), () =>
        chatsStore.replaceMessagesTail(id, startIndex, messages.map(stripSProjection)),
      );
      if (session) broadcastChanged(event.sender);
      return publicSession(session);
    },
  );

  // 主动压缩：由上下文容量菜单里的小人点击触发
  ipc.handle(IPC.CHATS_COMPACT, async (event, payload: { sessionId?: unknown; action?:unknown }) => {
    const sessionId = payload?.sessionId;
    if (typeof sessionId !== "string" || !sessionId.trim()) return {ok:false,error:"missing sessionId"};
    if (isPrivateSideSession(sessionId)) return {ok:false,error:"session-not-found"};
    const action = readCompactionAction(payload.action);
    if (!action) return {ok:false,error:"INVALID_COMPACTION_ACTION"};
    if (memory?.ownsSession?.(sessionId)) {
      if (!memory.compactConversation) return {ok:false,error:"MEMORY_CONTEXT_LEGACY_COMPACTION_UNSUPPORTED"};
      try { return await memory.compactConversation(event, sessionId, action); }
      catch { return {ok:false,error:"MEMORY_CONTEXT_COMPACTION_FAILED"}; }
    }
    if (action.type === "read" || action.type === "cancel") return {ok:true,checkpoint:null};
    if (action.type === "edit" || payload.action !== undefined) return {ok:false,error:"MEMORY_CONTEXT_LEGACY_COMPACTION_UNSUPPORTED"};
    // Only pre-3C no-action clients may use the legacy, unowned message path.
    return await compactSession(sessionId, memory);
  });

  ipc.handle(IPC.CHATS_RENAME, (event, payload: { id: string; title: string }) => {
    if (!payload || !payload.id || isPrivateSideSession(payload.id)) return null;
    const renamed = chatsStore.renameSession(payload.id, payload.title ?? "");
    if (renamed) broadcastChanged(event.sender);
    return publicSession(renamed);
  });

  ipc.handle(IPC.CHATS_DELETE, async (event, id: string) => {
    if (!id || isPrivateSideSession(id)) return false;
    const userMessageIds = (chatsStore.getSession(id)?.messages ?? []).filter((m) => m.role === "user").map((m) => m.id);
    const deleted = await mutate(event, id, userMessageIds, () => chatsStore.deleteSession(id));
    if (!deleted) return deleted;

    // 若删的是当前活动目标会话，让语音输入租约的目标失效（是否命中由登记表判断）
    activeChatTargetRegistry.notifySessionDeleted(id);

    // 会话已经删掉，附属数据清理失败只记日志，不能让界面回滚成“删除失败”。
    // 只有原本就是异步的两步需要等待，harness run 的删除是同步的。
    const warnCleanup = (what: string, error: unknown): void => {
      console.error(`[ChatsIpc] failed to delete ${what}`, error);
    };
    try {
      await new FileToolOutputStore(app.getPath("userData")).deleteConversation(id);
    } catch (error) {
      warnCleanup("persisted tool outputs", error);
    }
    try {
      getAgentRunStore(app.getPath("userData")).deleteConversation(id);
    } catch (error) {
      warnCleanup("persisted harness runs", error);
    }
    try {
      await getConversationTranscriptStore(app.getPath("userData")).deleteConversation(id);
    } catch (error) {
      warnCleanup("conversation transcript", error);
    }
    broadcastChanged(event.sender);
    return deleted;
  });

  ipc.handle(IPC.CHATS_SET_PINNED, (event, payload: { id: string; pinned: boolean }) => {
    if (!payload || typeof payload.id !== "string" || isPrivateSideSession(payload.id)) return null;
    const pinned = chatsStore.setSessionPinned(payload.id, Boolean(payload.pinned));
    if (pinned) broadcastChanged(event.sender);
    return pinned;
  });

  // ── 会话级待发队列：入队、读取、删除 ──
  // 入队成功才返回 ok:true 与权威队列；失败原因用机器可读的字符串，渲染层据此保留草稿并提示。
  // 幂等命中（enqueued=false，同标识同内容重试）不广播，因为磁盘和队列都没变。
  ipc.handle(IPC.CHATS_PENDING_ENQUEUE, async (event, payload: { sessionId?: unknown; entry?: unknown }) => {
    const sessionId = textOrEmpty(payload?.sessionId);
    const entry = payload?.entry as (PendingChatEnqueueInput & { planIntent?:unknown }) | undefined;
    if (!sessionId || !entry || typeof entry !== "object") return { ok: false, error: "invalid-payload" };
    if (isPrivateSideSession(sessionId)) return { ok: false, error: "session-not-found" };

    const session = chatsStore.getSession(sessionId);
    if (!session) return { ok: false, error: "session-not-found" };
    const planning = entry.planningOnly===true || session.mode==="code"&&isUserPlanning(sessionId);
    const planningEpoch=planning?activeChatTargetRegistry.captureActiveSignal():undefined;
    const planningSnapshot=()=>{
      const owner=options.getChatContents?.(), active=activeChatTargetRegistry.getActive();
      if(!planningEpoch||planningEpoch.aborted||!owner||owner.isDestroyed()||event.sender!==owner||!event.senderFrame||event.senderFrame!==owner.mainFrame
        ||active?.sessionId!==sessionId||active.mode!=="code"||active.webContentsId!==owner.id
        ||chatsStore.getSessionKind(sessionId)?.mode!=="code"||session.temporary||session.purpose||entry.resumeFromRunId)return;
      const authority=chatsStore.captureWorkspaceBindingForAccess(sessionId);
      if(authority===null)return;
      return capturePlanningDispatchIntent(sessionId,authority?.binding??chatsStore.getWorkspaceBinding(sessionId),authority);
    };
    const intent=planning?planningSnapshot():undefined;
    if(planning&&!intent)return {ok:false,error:"PLAN_REQUEST_NEEDS_CONFIRMATION"};
    const wantsRead = (session.mode === "work" || session.mode === "code") && entry.requireDocumentRead === true;
    const hasDocument = (entry.attachments ?? []).some((a) => a.kind === "document");
    if (wantsRead && !hasDocument) return { ok: false, error: "no-document-selected" };

    const prepared: NonNullable<chatsStore.PendingChatMessageInput["attachments"]> = [];
    for (const attachment of entry.attachments ?? []) {
      const { readScope: _dropped, ...plain } = attachment;
      if (!wantsRead || attachment.kind !== "document") {
        prepared.push(plain);
        continue;
      }

      let scope;
      try {
        scope = await inspectWorkReadDocument(attachment.filePath);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "file-not-readable" };
      }
      if (scope.totalLines > WORK_READ_PAGE_LINES) {
        const owner = BrowserWindow.fromWebContents(event.sender);
        if (!owner) return { ok: false, error: "no-window" };
        const answer = await dialog.showMessageBox(owner, {
          cancelId: 2,
          defaultId: 0,
          type: "question" as const,
          title: "确认读取范围",
          message: `${scope.name} 共 ${scope.totalLines} 行。read_file 每次最多读取 ${WORK_READ_PAGE_LINES} 行。`,
          detail: `完整读取需要逐段读取 1–${scope.totalLines} 行。也可只要求读取 1–${WORK_READ_PAGE_LINES} 行；${WORK_READ_PAGE_LINES + 1}–${scope.totalLines} 行将保持未覆盖。`,
          buttons: ["完整读取", `只读前 ${WORK_READ_PAGE_LINES} 行`, "取消"],
        });
        if (answer.response !== 0 && answer.response !== 1) return { ok: false, canceled: true };
        if (answer.response === 1) scope = { ...scope, endLine: WORK_READ_PAGE_LINES, partialAccepted: true };
      }
      prepared.push({ ...plain, readScope: scope });
    }

    if (prepared.some((a) => a.readScope && !isWorkReadScopeCurrent(a.readScope))) {
      return { ok: false, error: "file-changed-before-enqueue" };
    }
    // Attachment selection may have awaited a native dialog. Never replace its original discussion with a later one.
    if(planning&&!samePlanningDispatchIntent(intent,planningSnapshot()))return {ok:false,error:"PLAN_REQUEST_NEEDS_CONFIRMATION"};
    const {planningOnly:_requested,planIntent:_untrusted,...input}=entry;
    const outcome = chatsStore.enqueuePendingMessage(sessionId, { ...input, ...(intent?{planIntent:intent}:{}), attachments: prepared, requireDocumentRead: wantsRead });
    if (outcome.ok && outcome.enqueued) broadcastChanged(event.sender);
    return outcome;
  });

  ipc.handle(IPC.CHATS_PENDING_LIST, (_event, sessionId: unknown) => {
    if (typeof sessionId !== "string" || !sessionId || isPrivateSideSession(sessionId)) return null;
    return chatsStore.getPendingMessages(sessionId);
  });

  ipc.handle(IPC.CHATS_PENDING_UNMARK, (event, payload: { sessionId?: unknown; messageId?: unknown }) => {
    const sessionId = textOrEmpty(payload?.sessionId);
    const messageId = textOrEmpty(payload?.messageId);
    if (!sessionId || !messageId) return { ok: false, error: "invalid-payload" };
    if (isPrivateSideSession(sessionId)) return { ok: false, error: "session-not-found" };
    const outcome = chatsStore.unmarkPendingAdjust(sessionId, messageId, isRunAdjustmentInFlight(sessionId, messageId));
    if (outcome.ok) broadcastChanged(event.sender);
    return outcome;
  });

  // 删除按稳定标识处理竞争：条目恰好已被认领或移除时幂等成功（removed=false 不广播）
  ipc.handle(IPC.CHATS_PENDING_REMOVE, (event, payload: { sessionId?: unknown; messageId?: unknown }) => {
    const sessionId = textOrEmpty(payload?.sessionId);
    const messageId = textOrEmpty(payload?.messageId);
    if (!sessionId || !messageId) return { ok: false, error: "invalid-payload" };
    if (isPrivateSideSession(sessionId)) return { ok: false, error: "session-not-found" };
    const outcome = chatsStore.removePendingMessage(sessionId, messageId, { withdrawMark: !isRunAdjustmentInFlight(sessionId, messageId) });
    if (outcome.ok && outcome.removed) broadcastChanged(event.sender);
    return outcome;
  });

  // 认领队首：一次会话文件写入，把待发条目变成正式用户消息并记录派发状态。
  // 认领会产生真实历史消息，所以要广播刷新；队列为空或认领冲突时原样透传结果。
  const claimsInFlight = new Map<string, Promise<chatsStore.ClaimPendingResult>>();
  ipc.handle(IPC.CHATS_PENDING_CLAIM, (event, sessionId: unknown) => {
    if (typeof sessionId !== "string" || !sessionId) return { ok: false, error: "invalid-payload" };
    if (isPrivateSideSession(sessionId)) return { ok: false, error: "session-not-found" };

    const claimHead = async (): Promise<chatsStore.ClaimPendingResult> => {
      const session = chatsStore.getSession(sessionId);
      const head = session?.pendingMessages?.[0];
      let result: chatsStore.ClaimPendingResult;

      if (memory && session && !session.pendingDispatch && head) {
        const snapshotOfHead = JSON.stringify(head);
        let stale = false;
        let claimed: chatsStore.ClaimPendingResult | undefined;
        await memory.appendUser(event, sessionId, pendingUserMessage(head), () => {
          // 主进程授权期间队列可能变化，只有恰好是这个队首才可以拿到回执
          const now = chatsStore.getSession(sessionId);
          if (!now || now.pendingDispatch || JSON.stringify(now.pendingMessages?.[0]) !== snapshotOfHead) {
            stale = true;
            return false;
          }
          claimed = chatsStore.claimPendingMessage(sessionId);
          return claimed.ok && claimed.claimed ? claimed : false;
        });
        if (stale) throw Error("MEMORY_SOURCE_STALE");
        if (!claimed) throw Error("MEMORY_USER_SOURCE_DENIED");
        result = claimed;
      } else {
        result = chatsStore.claimPendingMessage(sessionId);
      }

      if (result.ok && result.claimed) {
        broadcastChanged(event.sender);
        if (!result.userMessage.planIntent&&!memory?.ownsSession?.(sessionId)) {
          titleService?.schedule({ sessionId, userMessageId: result.userMessage.id, text: result.visibleContent });
        }
      }
      return result;
    };

    // 重复的认领请求必须串行，否则同一个用户身份的来源准入会互相竞争
    const earlier = claimsInFlight.get(sessionId);
    const current = (earlier ? earlier.catch(() => undefined) : Promise.resolve()).then(claimHead);
    claimsInFlight.set(sessionId, current);
    const release = () => {
      if (claimsInFlight.get(sessionId) === current) claimsInFlight.delete(sessionId);
    };
    void current.then(release, release);
    return current;
  });

  // 派发确认：run 被主进程接受后清除认领状态。纯簿记，不广播。
  ipc.handle(IPC.CHATS_PENDING_COMPLETE_DISPATCH, (event, payload: { sessionId?: unknown; messageId?: unknown }) => {
    const sessionId = textOrEmpty(payload?.sessionId);
    const messageId = textOrEmpty(payload?.messageId);
    if (!sessionId || !messageId) return { ok: false, error: "invalid-payload" };
    if (isPrivateSideSession(sessionId)) return { ok: false, error: "session-not-found" };
    return chatsStore.completePendingDispatch(sessionId, messageId);
  });

  // 修改未认领条目的文字：内容沿用页面现有的解析规则（原文、展示文字、表情标记），
  // 条目标识、入队时间、顺序和附件都不变；冲突或失败时返回最新的权威队列。
  type PendingEditPayload = {
    userSticker?: unknown;
    visibleContent?: unknown;
    rawContent?: unknown;
    messageId?: unknown;
    sessionId?: unknown;
  };
  ipc.handle(IPC.CHATS_PENDING_EDIT, (event, payload: PendingEditPayload) => {
    const sessionId = textOrEmpty(payload?.sessionId);
    const messageId = textOrEmpty(payload?.messageId);
    if (!sessionId || !messageId || typeof payload.rawContent !== "string") {
      return { ok: false, error: "invalid-payload" };
    }
    if (isPrivateSideSession(sessionId)) return { ok: false, error: "session-not-found" };
    const outcome = chatsStore.editPendingMessage(sessionId, messageId, {
      rawContent: payload.rawContent,
      visibleContent: typeof payload.visibleContent === "string" ? payload.visibleContent : payload.rawContent,
      ...(typeof payload.userSticker === "string" ? { userSticker: payload.userSticker } : {}),
    }, { withdrawMark: !isRunAdjustmentInFlight(sessionId, messageId) });
    if (outcome.ok) broadcastChanged(event.sender);
    return outcome;
  });

  ipc.handle(IPC.CHATS_SET_HARNESS_TIER, (event, payload?: {id?:unknown; tier?:unknown}) => {
    if (typeof payload?.id !== "string" || !payload.id.trim() || isPrivateSideSession(payload.id)
      || (payload.tier !== "auto" && !isHarnessTier(payload.tier))) return false;
    const updated = chatsStore.setSessionHarnessTier(payload.id,payload.tier === "auto" ? undefined : payload.tier);
    if (updated) broadcastChanged(event.sender);
    return Boolean(updated);
  });
  ipc.handle(IPC.CHATS_SET_MODEL_PROFILE, (event, payload: { id: string; modelProfileId?: string }) => {
    if (!payload || typeof payload.id !== "string" || isPrivateSideSession(payload.id)) return null;
    const updated = chatsStore.setSessionModelProfile(payload.id, payload.modelProfileId);
    if (updated) broadcastChanged(event.sender);
    return publicSession(updated);
  });

  ipc.handle(IPC.CHATS_OPEN_WORKSPACE, async (event, root: unknown) => {
    if (typeof root !== "string" || !root.trim()) return { ok: false, error: "missing workspaceRoot" };
    try {
      if(choices && !choices.trusted(event))return {ok:false,error:"WORKSPACE_CHOICE_UNAVAILABLE"};
      // Only inspect a matching live grant in the isolated path, never probe a foreign caller path.
      const resolved = choices ? path.resolve(root) : validateAndNormalizeWorkspace(root);
      const bound = choices ? options.workspaceBindingOwner!.hasLiveDirectory(resolved)
        : chatsStore.listSessions().some((s) => s.workspaceRoot === resolved);
      if (!bound) return { ok: false, error: "workspace is not bound to a conversation" };
      const failure = await shell.openPath(resolved);
      return failure ? { ok: false, error: failure } : { ok: true };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  });

  // ── 会话的工作区绑定 ──

  ipc.handle(IPC.CHATS_SET_WORKSPACE, async (event, payload: { sessionId: string; workspaceRoot: string; selectionRef?:string }) => {
    if (!(payload?.sessionId && payload?.workspaceRoot)) {
      return { ok: false, error: "missing sessionId or workspaceRoot" };
    }
    if (isPrivateSideSession(payload.sessionId)) return { ok: false, error: "session not found" };
    const admitted=choices?.consume(event,payload.sessionId,payload.workspaceRoot,payload.selectionRef);
    if(choices && !admitted)return {ok:false,error:"WORKSPACE_CHOICE_UNAVAILABLE"};
    const existing = choices ? options.workspaceBindingOwner!.scope(payload.sessionId) : chatsStore.getSession(payload.sessionId);
    if (!existing) return { ok: false, error: "session not found" };
    const mode = existing.mode;
    if (mode !== "work" && mode !== "code") {
      return { ok: false, error: `${mode ?? "unknown"} mode does not support workspace binding` };
    }
    // 校验路径：目录要存在，并解析 realpath
    try {
      const resolved = admitted?.root ?? validateAndNormalizeWorkspace(payload.workspaceRoot);
      const binding: ConversationWorkspaceBinding = { workspaceRoot: resolved, displayName: path.basename(resolved), boundAt: Date.now() };
      const committed=chatsStore.setWorkspaceBinding(payload.sessionId, binding,admitted);
      if (!committed?.workspaceBinding) {
        return { ok: false, error: "session not found" };
      }
      logger.info(LogTag.Firefly, "workspace 绑定成功:", "sessionId=" + payload.sessionId.slice(0, 8) + "...", "workspace=" + path.basename(resolved));
      return { ok: true, binding:choices ? committed.workspaceBinding : binding };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  });

  // Composition capability is descriptive, never a workspace grant.
  ipc.handle(IPC.CHATS_WORKSPACE_AUTHORITY_MODE, event => choices ? (choices.trusted(event) ? "isolated" : "unavailable") : "legacy");
  ipc.handle(IPC.CHATS_PICK_WORKSPACE_FOLDER, async (event, request?: Parameters<ReturnType<typeof createWorkspaceFolderChoices>["start"]>[1]) => {
    if (request?.purpose === "bind-session" && isPrivateSideSession(request.sessionId)) return {ok:false,error:"WORKSPACE_CHOICE_UNAVAILABLE"};
    const attempt=choices?.start(event,request);
    if(choices && !attempt)return {ok:false,error:"WORKSPACE_CHOICE_UNAVAILABLE"};
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) {attempt?.cancel();return { ok: false, error: "no window" };}
    try {
      const picked = await dialog.showOpenDialog(owner, {properties:["openDirectory"],title:"选择工作区目录"});
      if(picked.canceled||!picked.filePaths.length){attempt?.cancel();return {ok:false,canceled:true};}
      if(attempt){const choice=attempt.finish(picked.filePaths[0]);return choice?{ok:true,...choice,displayName:path.basename(choice.path)}:{ok:false,error:"WORKSPACE_CHOICE_UNAVAILABLE"};}
      const resolved = validateAndNormalizeWorkspace(picked.filePaths[0]);
      return { ok: true, path: resolved, displayName: path.basename(resolved) };
    } catch (err) {
      attempt?.cancel();return { ok: false, error: errorText(err) };
    }
  });

  // ── Review 快照：取指定 Run 不可变的文件变更审查数据 ──
  // 正常结束的 Run 已在 harness-adapter 里主动 finalize；
  // 崩溃恢复（interrupted）的 Run 在这里按 "halted" 补生成；
  // 仍在运行（status=running）的 Run 不生成快照，避免拿到不完整的 diff。
  ipc.handle(IPC.REVIEW_GET, (event, runId: string) => {
    if (!runId || typeof runId !== "string") return null;
    const reviews = getRunReviewTracker(app.getPath("userData"));
    if(choices){
      if(!choices.trusted(event)||!/^[a-zA-Z0-9_-]{1,128}$/.test(runId))return null;
      const run=getAgentRunStore(getStorageContext().dataRoot).get(runId),active=activeChatTargetRegistry.getActive();
      if(!run||active?.sessionId!==run.conversationId||active.webContentsId!==event.sender.id||
        (active.mode!=="code"&&active.mode!=="work")||chatsStore.getSessionKind(run.conversationId)?.mode!==active.mode)return null;
      const saved=reviews.loadReview(runId);if(saved)return saved;
      if(run.status==="running")return null;
      const captured=chatsStore.captureWorkspaceBindingForAccess(run.conversationId);
      return reviews.finalizeIfPending(runId,run.createdAt,"halted",file=>{
        if(!captured?.directoryCurrent()||run.request.workspaceRoot!==captured.binding.workspaceRoot)return false;
        try{reviewTargetVersion(captured.binding.workspaceRoot,file,false);return true;}catch{return false;}
      });
    }
    const saved = reviews.loadReview(runId);
    if (saved) return saved;
    const run = getAgentRunStore(app.getPath("userData")).get(runId);
    if (!run || run.status === "running") return null;
    return reviews.finalizeIfPending(runId, run.createdAt, "halted");
  });

  // ── Review 恢复：把本次 Run 改过的文件回滚到运行前 ──
  // 以 journal 和 before/ 基线为准；二进制文件只存元数据，无法恢复，计入 skipped。
  // 单个文件恢复失败不影响其他文件，failed 非空时 ok=false。
  ipc.handle(IPC.REVIEW_RESTORE, async (event, runId: string) => {
    const nothingRestored = (error: string) => ({ ok: false, restored: 0, skipped: [], failed: [], error });
    if (!runId || typeof runId !== "string") return nothingRestored("invalid runId");
    const reviews = getRunReviewTracker(app.getPath("userData"));
    try {
      if(choices){
        if(!choices.trusted(event)||!/^[a-zA-Z0-9_-]{1,128}$/.test(runId)||getCurrentLevel()==="read-only")return nothingRestored("REVIEW_WORKSPACE_DENIED");
        const run=getAgentRunStore(getStorageContext().dataRoot).get(runId),active=activeChatTargetRegistry.getActive();
        const isActive=()=>{const now=activeChatTargetRegistry.getActive();return choices.trusted(event)&&now?.sessionId===run?.conversationId&&now?.webContentsId===event.sender.id&&now?.mode===active?.mode&&chatsStore.getSessionKind(run!.conversationId)?.mode===now?.mode;};
        if(!run||run.status==="running"||!active||!isActive()||(active.mode!=="code"&&active.mode!=="work"))return nothingRestored("REVIEW_WORKSPACE_DENIED");
        const captured=chatsStore.captureWorkspaceBindingForAccess(run.conversationId),root=captured?.binding.workspaceRoot;
        if(!captured||!root||run.request.workspaceRoot!==root)return nothingRestored("REVIEW_WORKSPACE_DENIED");
        const window=BrowserWindow.fromWebContents(event.sender),activeSignal=activeChatTargetRegistry.captureActiveSignal();
        if(!window||window.isDestroyed()||!activeSignal)return nothingRestored("REVIEW_WORKSPACE_DENIED");
        const current=()=>!activeSignal.aborted&&!window.isDestroyed()&&isActive()&&getCurrentLevel()!=="read-only"&&captured.directoryCurrent();
        const prepared=reviews.prepareRestore(runId,root,current);
        const answer=await dialog.showMessageBox(window,{type:"question",title:"Restore reviewed files",message:"Restore these exact files to their recorded pre-run contents?",detail:prepared.targets.join("\n"),buttons:["Cancel","Restore"],defaultId:0,cancelId:0,noLink:true});
        if(answer.response!==1||!current())return nothingRestored("REVIEW_RESTORE_CANCELLED");
        const coordinator=getWorkspaceExecutionCoordinator(root),operationId="manual-review:"+randomUUID();
        const outcome=await coordinator.runLeaf({workspaceId:coordinator.workspaceId,parentRunId:operationId,groupId:operationId,agentId:"manual-workspace-editor",childRunId:operationId,toolCallId:operationId},"exclusive",activeSignal,async()=>prepared.commit())
          .finally(()=>coordinator.closeGroup(operationId));
        return {ok:outcome.failed.length===0,...outcome};
      }
      const outcome = reviews.restoreRun(runId);
      return { ok: outcome.failed.length === 0, ...outcome };
    } catch (err) {
      return nothingRestored(errorText(err));
    }
  });
}

/**
 * 校验并规范化工作区路径：目录必须存在，
 * 用 realpath 消除 symlink 与 junction，再按 Windows 习惯标准化。
 */
function validateAndNormalizeWorkspace(inputPath: string): string {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`目录不存在: ${inputPath}`);
  }
  if (!fs.statSync(inputPath).isDirectory()) {
    throw new Error(`不是目录: ${inputPath}`);
  }
  return path.resolve(fs.realpathSync(inputPath));
}

// 给 main/index.ts 使用的广播入口（删除当前活动会话后调用一次；
// 主动消息提交 commitLocalProactiveMessage 也用它）。
// 这些写入都由主进程发起，没有 sender，会广播给所有窗口（含聊天窗口）——
// 对聊天窗口来说属于真正的外部变更，应当触发重载。
export { broadcastChanged as broadcastChatsChanged };
