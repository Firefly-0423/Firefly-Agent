import type { InterruptedRunSummary } from "../../../../../shared/run-recovery";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../../i18n";
import { DownOutlined, GlobalOutlined, FolderOpenOutlined, ProfileOutlined, UnorderedListOutlined } from "@ant-design/icons";
import { Group, Panel, Separator, useDefaultLayout, type GroupImperativeHandle } from "react-resizable-panels";
import { useCompactDock, useElementWidth } from "./useCompactDock";
import { useInspectorPanelVisibility } from "./useInspectorPanelVisibility";
import { CHANGES_TAB_PREFIX, changesTabId, collectWorkspaceOutputs, latestTaskChanges, createWorkspaceResultRevealer, workspaceFileRevision, type WorkspaceChangedFile, type WorkspaceRunOutput } from "../workspace/workspace-artifacts";
import { WorkspaceResultsIndex } from "../workspace/WorkspaceRunResults";
import { advanceAgentBrowserActivity, type AgentBrowserActivity } from "../workspace/agent-browser-activity";
import { ChatComposer, parseComposerMessage } from "../components/ChatComposer";
import { ComposerSlot } from "../components/ComposerSlot";
import { FloatingComposer } from "../components/FloatingComposer";
import { EmptyGreeting } from "../components/EmptyGreeting";
import { usePresence } from "../components/use-presence";
import { buildStepProgressSummary } from "../components/step-progress";
import { CodeGitPanel } from "../components/CodeGitPanel";
import type { PlanReviewPhase } from "../components/PlanReviewPanel";
import { ChatPageInspector, type ChatPageInspectorDiffTab } from "../components/ChatPageInspector";
import { SessionOverviewPanel } from "../components/SessionOverviewPanel";
import { summarizeOutputFiles } from "../components/session-overview-model";
import type { SideTaskIdentity } from "../../../../../shared/side-chat";
import { ChatInspectorActionsContext, type ChatInspectorActions } from "../components/inspector-actions";
import {
  normalizeDeferredPlanChoice,
  shouldDismissAsk,
  type ComposerInteraction,
} from "../components/run-presentation";
import { ChatMessageList } from "../components/ChatMessageList";
import { ChatPageNavigation, type ChatPagePanel } from "../components/ChatPageNavigation";
import { useNavigationHistory } from "./useNavigationHistory";
import { sessionsNeedingInput } from "./sidebar-status";
import {
  ContextCompressionNotice,
  FileDropOverlay,
  PluginBorrowingBanner,
  RunRecoveryNotices,
} from "../components/ChatWorkspaceNotices";
import { attachPluginV2Listeners } from "./plugin-v2-bridge";
import type { PluginV2BorrowingEntry } from "../../../../../shared/plugin-management";

import type {
  ChatMessage,
  ChatSession,
  ChatSessionMeta,
  ConversationWorkspaceBinding,
  ConversationMode,
  PendingChatMessage,
} from "../../../../../shared/chat-types";
import { type ContextUsageSnapshot } from "../../../../../shared/context-usage";
import { ChatPagePanelHost } from "../components/ChatPagePanelHost";
import { PanelSidebarSlotContext } from "../components/PanelShell";
import { useUserCallPreference } from "../../../hooks/useUserNickname";
import { shouldListenForDeferredPlanEvents } from "./conversation-run-policy";

import {
  aguiApi,
  chatStore,
  readWorkspaceAuthorityMode,
  choiceApi,
  settingsApprovalApi,
  sidebarApi,
  type ModelConfigApi,
} from "./chat-page-bridge";
import { observeStickerPreference } from "./sticker-preference";
import { isRunStatusCandidate, observeSessionRunStatus } from "./session-run-status";
import {
  getInitialMode,
  isConversationMode,
  isMatchingCanonicalFailure,
  LAST_MODE_STORAGE_KEY,
  toUiMessages,
} from "./chat-page-normalizers";
import {
  bootstrapReactSession,
  openSessionByIdWithDeps,
  type OpenSessionResult,
  type SessionSelectionResult,
  type ReactSessionMode,
} from "./openSessionByDeps";
import { useMaximizedWindowDrag } from "../hooks/useMaximizedWindowDrag";
import { useFeedback } from "../../../components/feedback/FeedbackProvider";
import type { AgentRunInput } from "./run/AgentRunController";
import {
  clearSessionInteraction,
  bindWorkspaceName,
  hasActiveRunForSession,
  isCurrentRunBusy,
  markInteractionResolved,
  removeInteractionById,
  removeSessionInteractionsWhere,
  setSessionInteraction,
  setSessionInteractionBusy,
  type SessionInteractionState,
  type TodoStateBySession,
} from "./session-runtime-state";
import { interactionOwner } from "./interaction-owner";
import { resolveInteraction } from "./interaction-resolution";
import { updateModeBusy } from "./mode-busy";
import { useLastTurnActions } from "./use-last-turn-actions";
import { inheritedTaskWorkspace, withoutKey, type TaskWorkspace, type ProjectTaskIntent } from "./new-task-state";
import { restoreSessionTodos } from "./session-snapshot";
import { createQueueEntry, isLegacyDesktopContinue, desktopRecoveryForMode } from "./queue-entry";
import { sessionActions } from "./session-actions";
import { openFilePreview, type FilePreview } from "./file-tabs";
import { cancelSelectedRun } from "./cancel-run";
import { queueActions } from "./queue-actions";
import { useSessionScope } from "./use-session-scope";
import { observePermissionEvents, observeQuizEvents } from "./interaction-events";
import { useScrollControl } from "./use-scroll-control";
import { useConversationMessages } from "./use-conversation-messages";
import { useNavigationForwarders } from "./use-navigation-forwarders";
import { bindPendingWorkspace } from "./pending-workspace";
import { useComposerScope } from "./use-composer-scope";
import { refreshSessionList } from "./refresh-session-list";
import { startAgentRun } from "./start-agent-run";
import {
  planApproved, planClaimedByMessage, planCompleted, planDispatchFailed, planProposed, planResumeAdmitted, planRunEnded, planRunStarted,
  type PlanReviewBySession,
} from "./plan-review-state";
import { usePendingQueue } from "./use-pending-queue";
import "../../../components/ui/SidebarToggle.css";
import { InspectorToggle } from "../../../components/ui/InspectorToggle";
import { sharedChatTtsController } from "../components/chat-tts-controller";
import { OpenWorkspaceMenu } from "../components/OpenWorkspaceMenu";
import { sameSessionList } from "./session-list-equality";
import "./chat-page.css";
export { normalizeSessionMode, openSessionByIdWithDeps, type ReactSessionMode, type OpenSessionArgs } from "./openSessionByDeps";

// 空列表固定引用：sessionsByMode[mode] 未加载时避免每次渲染产生新数组穿透导航 memo
const EMPTY_SESSIONS: ChatSessionMeta[] = [];

/** 导航动作函数的最小签名（供 navActionsRef 转发，见组件内注释） */
interface NavActions {
  createNewTask: (workspace?: TaskWorkspace) => Promise<boolean>;
  createProjectTask: (workspace: TaskWorkspace, intent?:ProjectTaskIntent) => Promise<void>;
  selectSession: (sessionId: string, targetMode?: ConversationMode) => Promise<SessionSelectionResult>;
  handleRenameSession: (sessionId: string, newTitle: string) => Promise<void>;
  handleDeleteSession: (sessionId: string) => Promise<void>;
  handleTogglePinSession: (sessionId: string, pinned: boolean) => Promise<void>;
  openProject: (workspaceRoot: string) => void;
}

/** Whether the overview card column is open, kept on this computer. */
const OVERVIEW_OPEN_KEY = "ff.chat.overviewOpen";
/** How long the right dock stays mounted while it collapses after its last tab closes; covers the 220ms width motion. */
const DOCK_EXIT_MS = 240;
/** How long the overview cards take to slide out; matches ff-chat-cards-out. */
const CARDS_EXIT_MS = 120;
/** How long the dock takes to widen for a newly opened panel; matches the pane width transition. */
const DOCK_WIDEN_MS = 240;
/** The narrowest the conversation (messages + composer) may get from dragging the dock separator, in px. */
const CHAT_MIN_WIDTH = 480;
/** The overview card column inside the conversation panel, with its inset. */
const CHAT_CARDS_WIDTH = 280;
/** The right panel's own minimum width, in px (the inspector Panel's minSize). */
const INSPECTOR_MIN_WIDTH = 280;

export function ChatPage() {
  const { t } = useTranslation();
  // 统一反馈入口：错误轻提示 / 需阅读的错误弹窗 / 危险确认
  const feedback = useFeedback();
  const preferredAddress = useUserCallPreference();
  const [collapsed, setCollapsed] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const compactDock = useCompactDock(dockRef);
  const dockWidth = useElementWidth(dockRef);
  const [activePanel, setActivePanel] = useState<ChatPagePanel | null>(null);
  // Where the open feature page portals its own sidebar (inside the navigation, in place of the conversations).
  const [panelSlot, setPanelSlot] = useState<HTMLElement | null>(null);
  /** 右侧面板已打开的 diff 标签，ID 规范 diff:<runId>:<文件路径>，同 ID 只激活不重开 */
  const [diffTabs, setDiffTabs] = useState<ChatPageInspectorDiffTab[]>([]);
  /** 右侧面板已打开的文件预览标签，ID 规范 file:<相对路径> */
  const [fileTabs, setFileTabs] = useState<FilePreview[]>([]);
  /** 工作区文件树标签是否打开（ID 固定为 files） */
  const [filesTabOpen, setFilesTabOpen] = useState(false);
  const [pageTabOpen, setPageTabOpen] = useState(false);
  const [sideChatTabScope, setSideChatTabScope] = useState<{sessionId?: string; mode: ConversationMode; task?: SideTaskIdentity}>();
  const [terminalTabScope, setTerminalTabScope] = useState<{sessionId?: string; mode: ConversationMode}>();
  const [browserTabOpen, setBrowserTabOpen] = useState(false);
  const [browserActivityBySession, setBrowserActivityBySession] = useState<Record<string, AgentBrowserActivity>>({});
  const [agentFocusRequest, setAgentFocusRequest] = useState<string>();
  const [tasksTabOpen, setTasksTabOpen] = useState(false);
  const [pluginBorrowing, setPluginBorrowing] = useState<PluginV2BorrowingEntry[]>([]);
  // The overview cards stay where the user left them, across modes, conversations and restarts.
  const [overviewTabOpen, setOverviewTabOpen] = useState(() => {
    try { return window.localStorage.getItem(OVERVIEW_OPEN_KEY) === "1"; } catch { return false; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(OVERVIEW_OPEN_KEY, overviewTabOpen ? "1" : "0"); } catch { /* remembered for this window only */ }
  }, [overviewTabOpen]);
  const [inspectorHidden, setInspectorHidden] = useState(false);
  // The panel's real state: dragging the separator to zero (or End) collapses it while inspectorHidden stays false.
  const [inspectorCollapsed, setInspectorCollapsed] = useState(false);
  const dockGroupRef = useRef<GroupImperativeHandle | null>(null);
  // True while react-resizable-panels reports the dock separator as the active drag (data-separator="active").
  // The library listens on the document and hit-tests an enlarged target, so a press often never reaches the
  // separator element's own handlers; its attribute is the one signal that is always set. It puts the same
  // shield on a loaded browser page that dragging an inspector separator does, so the native view is not re-placed on every move.
  const [dockResizing, setDockResizing] = useState(false);
  useEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    const sync = () => setDockResizing(dock.querySelector('.ff-dock-separator[data-separator="active"]') !== null);
    const observer = new MutationObserver(sync);
    observer.observe(dock, { attributes: true, attributeFilter: ["data-separator"], subtree: true, childList: true });
    sync();
    return () => observer.disconnect();
  }, []);
  const [resultTabIds, setResultTabIds] = useState<string[]>([]);
  /** Run outputs whose changed files are open in their own panel. */
  const [changesTabIds, setChangesTabIds] = useState<string[]>([]);
  const [outputsTabOpen, setOutputsTabOpen] = useState(false);
  const [workspaceRevisionBySession, setWorkspaceRevisionBySession] = useState<Record<string, number>>({});
  const revealWorkspaceResult = useRef(createWorkspaceResultRevealer());
  /** 右侧面板当前激活的标签 ID（files / file:... / diff:... / plan:...），null 时面板取第一个标签 */
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  // 右栏拖宽布局：聊天区 + 右侧面板套 Group/Panel，宽度持久化到 localStorage。
  // onlySaveAfterUserInteractions 保证只记用户拖动结果，不在挂载/程序化布局时写盘。
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: "firefly.chat-page-dock",
    panelIds: ["chat", "inspector"],
    onlySaveAfterUserInteractions: true,
  });
  const [mode, setMode] = useState<ConversationMode>(getInitialMode);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [requiredReadsByScope, setRequiredReadsByScope] = useState<Record<string, boolean>>({});

  const [workspaceNames, setWorkspaceNames] = useState<Partial<Record<ConversationMode, string>>>({});
  const [pendingWorkspaceByMode, setPendingWorkspaceByMode] = useState<
    Partial<Record<ConversationMode, TaskWorkspace>>
  >({});
  // 欢迎页（无会话）暂存的模型选择：ensureSession 建会话后落地（与 pendingWorkspaceByMode 同构）。
  const pendingWorkspaceRef=useRef<Partial<Record<ConversationMode,TaskWorkspace>>>({});
  const workspaceTransferRef=useRef<{sessionId:string;pending:TaskWorkspace}|undefined>(undefined);
  function publishPendingWorkspace(targetMode:ConversationMode,workspace?:TaskWorkspace){
    const next=workspace?{...pendingWorkspaceRef.current,[targetMode]:workspace}:withoutKey(pendingWorkspaceRef.current,targetMode);
    pendingWorkspaceRef.current=next;setPendingWorkspaceByMode(next);
  }
  const [pendingModelProfileByMode, setPendingModelProfileByMode] = useState<
    Partial<Record<ConversationMode, string>>
  >({});
  const [sessionsByMode, setSessionsByMode] = useState<Partial<Record<ConversationMode, ChatSessionMeta[]>>>({});
  const [sessionListErrors, setSessionListErrors] = useState<Partial<Record<ConversationMode, boolean>>>({});
  const [activeSessionIds, setActiveSessionIds] = useState<Partial<Record<ConversationMode, string>>>({});
  const [browserOwner, setBrowserOwner] = useState<{ sessionId: string; mode: ConversationMode; accepted: boolean }>();
  const { activeSessionId, scopeKey, activeModeRef, activeSessionIdsRef, activeScopeRef, sessionSelectionGeneration } = useSessionScope(mode, activeSessionIds);
  // The two interactive panes must disappear in the render that changes ownership,
  // not in a later effect after a stale pane has already received the new parent.
  const sideChatTabOpen = !!sideChatTabScope && sideChatTabScope.sessionId === activeSessionId && sideChatTabScope.mode === mode;
  const terminalTabOpen = !!terminalTabScope && terminalTabScope.sessionId === activeSessionId && terminalTabScope.mode === mode;

  const [modelBusyByMode, setModelBusyByMode] = useState<Partial<Record<ConversationMode, boolean>>>({});
  const [runRegistryVersion, setRunRegistryVersion] = useState(0);
  const [isCompressingContext, setIsCompressingContext] = useState(false);
  const [interactionsBySession, setInteractionsBySession] = useState<SessionInteractionState>({});
  const [stickerSize, setStickerSize] = useState<"small" | "standard" | "large">("standard");

  const [todoStateBySession, setTodoStateBySession] = useState<TodoStateBySession>({});
  // 计划模式（Plan Mode 二期）：会话级计划面板内容与阶段（review → executing → completed）。
  const [planReviewBySession, setPlanReviewBySession] = useState<PlanReviewBySession>({});
  const [planDrawerOpen, setPlanDrawerOpen] = useState(false);
  const [interruptedRun, setInterruptedRun] = useState<(InterruptedRunSummary & { sessionId: string }) | null>(null);
  const checkingRecovery = useRef(new Set<string>());
  // 会话守卫冲突（SESSION_RUN_ACTIVE）：主进程拒绝了并发 run，
  // 等用户决定是否终止旧 run 并接管重开本轮。仅 UX 层；正确性由主进程守卫保证。
  type Takeover = {
    activeRunId: string;
    mode: ConversationMode;
    retry: () => Promise<void>;
    phase: "offered" | "waiting" | "stuck";
    terminalSeen?: boolean;
    retryFinished?: boolean;
  };
  const takeoverBySession = useRef<Record<string, Takeover>>({});
  const [takeoverNotices, setTakeoverNotices] = useState<Record<string, Takeover>>({});
  function updateTakeover(sessionId: string, next?: Takeover) {
    takeoverBySession.current = next
      ? { ...takeoverBySession.current, [sessionId]: next }
      : withoutKey(takeoverBySession.current, sessionId);
    setTakeoverNotices(takeoverBySession.current);
  }
  const activeRunsBySession = useRef<Record<string, { assistantId: string; runId?: string; mode: ConversationMode }>>({});
  const runCheckpointBySessionRef = useRef<Record<string, (status: "running" | "waiting_user") => void>>({});
  // bootstrap 标志：只由 cold-start finally 写入；模式切换 effect 仅检查
  const [bootstrapCompleted, setBootstrapCompleted] = useState(false);
  const observedModeRef = useRef(mode);
  // 长期持有的刷新操作 ref：供 IPC 回调读取当前实现
  const refreshSessionsRef = useRef<
    (targetMode: ConversationMode, selectCurrent: boolean, expectedGeneration?: number) => Promise<void>
  >(async () => {});
  // IPC 切换串行链：保证 Ready 后连续切换按顺序完成
  const reactSessionSwitchChainRef = useRef<Promise<void>>(Promise.resolve());
  const scrollControl = useScrollControl();

  const { messagesBySession, patchMessage: updateMessage, hydrateMessages, replaceSessionMessages,
    appendMessages, patchMessageAttachments: updateMessageAttachments } = useConversationMessages(
    targetMode => activeSessionIdsRef.current[targetMode], () => activeModeRef.current,
  );

  function deliverInteraction(runId: string | undefined, interaction: () => ComposerInteraction, stage: "waiting_permission" | "waiting_user") {
    const sessionId = interactionOwner(activeRunsBySession.current, runId);
    if (!sessionId) return;
    setInteractionForSession(sessionId, interaction());
    const run = activeRunsBySession.current[sessionId];
    if (!run) return;
    updateMessage(sessionId, run.assistantId, { runStage: { kind: stage } });
    runCheckpointBySessionRef.current[sessionId]?.("waiting_user");
  }

  useEffect(() => {
    const settings = settingsApprovalApi();
    if (!settings) return;
    return observePermissionEvents(settings, {
      deliver: deliverInteraction,
      remove: (kind, id) => setInteractionsBySession(current => removeInteractionById(current, kind, id)),
    });
  }, []);

  // pop_quiz 抽查卡片（learn 模式）：与审批流同构的持久监听。
  // 请求按 runId 路由到所属会话；结算广播只清 skipped/cancelled——
  // submitted 时卡片要留在原地切展示态（判分结果 + 解析），等 run 结束统一收卡。
  useEffect(() => {
    const settings = settingsApprovalApi();
    if (!settings) return;
    return observeQuizEvents(settings, {
      deliver: deliverInteraction,
      remove: (kind, id) => setInteractionsBySession(current => removeInteractionById(current, kind, id)),
    });
  }, []);

  useEffect(() => {
    const modelConfig = (window as typeof window & { modelConfig?: ModelConfigApi }).modelConfig;
    return modelConfig ? observeStickerPreference(modelConfig, setStickerSize) : undefined;
  }, []);
  const modelBusyByModeRef = useRef<Partial<Record<ConversationMode, boolean>>>({});
  const activeAguiOffsRef = useRef(new Set<() => void>());
  const cancelRequestedSessionsRef = useRef(new Set<string>());
  const { draft, messages, hasMessages, composerInteraction, interactionBusy, interactionPending,
    attachments, attachmentBusy, isDraggingFiles, chooseFiles, handlePastedImage, handleScreenshot,
    removeAttachment, prepareImageAttachments, clearScopeAttachments, deleteScopeAttachments, transferScopeAttachments, clearSentReferences, dragHandlers } = useComposerScope({
    sessionId: activeSessionId, scopeKey, activeScope: activeScopeRef, drafts,
    messages: messagesBySession, interactions: interactionsBySession, patchAttachments: updateMessageAttachments,
  });

  const [stopNotice, setStopNotice] = useState<"stoppedWrite" | "approvalStale" | "approvalUnknown">();
  const receiptEpoch = useRef(0);
  const pendingStop = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    receiptEpoch.current++;
    setStopNotice(undefined);
    return () => { receiptEpoch.current++; };
  }, [activeSessionId]);
  useLayoutEffect(() => {
    if (composerInteraction) {
      receiptEpoch.current++;
      setStopNotice(undefined);
    }
  }, [composerInteraction?.id]);

  async function rejectAndStop(id: string) {
    const api = settingsApprovalApi();
    const card = composerInteraction;
    if (!activeSessionId || interactionBusy || pendingStop.current === id || card?.kind !== "permission"
      || card.id !== id || !card.canRejectAndStop || !card.runId || !card.toolCallId) return;
    const epoch = receiptEpoch.current;
    pendingStop.current = id;
    setInteractionBusyForSession(activeSessionId, true);
    try {
      const result = await api?.rejectAndStopApproval?.(id, activeSessionId, card.runId, card.toolCallId);
      if (result?.ok === true && result.summary === "write-file") {
        clearInteractionForSession(activeSessionId, id);
        if (epoch === receiptEpoch.current) setStopNotice("stoppedWrite");
      } else if (epoch === receiptEpoch.current) {
        setStopNotice(result?.ok === false ? "approvalStale" : "approvalUnknown");
      }
    } catch {
      if (epoch === receiptEpoch.current) setStopNotice("approvalUnknown");
    } finally {
      if (pendingStop.current === id) pendingStop.current = undefined;
      setInteractionsBySession(current => {
        const active = current[activeSessionId]?.interaction;
        return active?.kind === "permission" && active.id === id
          ? setSessionInteractionBusy(current, activeSessionId, false) : current;
      });
    }
  }

  // 渲染态消息快照 ref：待发队列流程查询消息是否已在视图（刷新恢复时不重复追加）
  const messagesBySessionRef = useRef(messagesBySession);
  messagesBySessionRef.current = messagesBySession;
  const observedRunBusyRef = useRef<Record<string, boolean>>({});
  const observedRunStatusesRef = useRef<Record<string, import("../../../../../shared/run-status").RunStatusItem[]>>({});
  const runStatusObserverRef = useRef<ReturnType<typeof observeSessionRunStatus> | undefined>(undefined);
  const observedSessionRef = useRef<{ sessionId: string; mode: ConversationMode } | undefined>(undefined);
  const backgroundRunWatchersRef = useRef(new Map<string, () => void>());

  const { queues: pendingQueueBySession, queuesRef: pendingQueueBySessionRef, flow: queueFlow } = usePendingQueue({
    getStore: () => chatStore(),
    isSessionBusy: (sessionId) => isSessionBusy(sessionId) || Boolean(takeoverBySession.current[sessionId]),
    hasRenderedMessage: (sessionId, messageId) =>
      (messagesBySessionRef.current[sessionId] ?? []).some((item) => item.id === messageId),
    appendMessages,
    prepareImageAttachments: (sessionId, messageId, attachmentList) => {
      void prepareImageAttachments(sessionId, messageId, attachmentList);
    },
    refreshSessions: (targetMode) => {
      void refreshSessions(targetMode, false);
    },
    startRun: runModel,
    reportError: (message) => feedback.notice({ tone: "error", message }),
  });
  function releaseSettledTakeover(sessionId: string, takeover: Takeover) {
    if (takeover.phase !== "stuck" || !takeover.retryFinished || !takeover.terminalSeen) return;
    updateTakeover(sessionId);
    if (activeModeRef.current === takeover.mode && activeSessionIdsRef.current[takeover.mode] === sessionId) {
      queueFlow.handleRunFinished({ mode: takeover.mode, sessionId, queuePaused: false });
    }
  }
  useEffect(() => aguiApi()?.onEvent((event) => {
    // RUN_ERROR can arrive while Main is still finishing. Only the deferred terminal
    // is a resume signal for a run the renderer did not start.
    if (event.type !== "RUN_FINISHED" || !event.runId || !event.result) return;
    for (const [sessionId, takeover] of Object.entries(takeoverBySession.current)) {
      if (takeover.phase === "offered" || takeover.activeRunId !== event.runId) continue;
      const observed = { ...takeover, terminalSeen: true };
      updateTakeover(sessionId, observed);
      releaseSettledTakeover(sessionId, observed);
    }
  }), [queueFlow]); // eslint-disable-line react-hooks/exhaustive-deps

  async function retryTakeover(sessionId: string) {
    const takeover = takeoverBySession.current[sessionId];
    if (!takeover || takeover.phase === "waiting") return;
    updateTakeover(sessionId, { ...takeover, phase: "waiting", retryFinished: false });
    try { await takeover.retry(); }
    finally {
      const current = takeoverBySession.current[sessionId];
      if (current?.retry === takeover.retry) {
        if (current.phase === "waiting") updateTakeover(sessionId);
        if (current.phase === "stuck") {
          const finished = { ...current, retryFinished: true };
          updateTakeover(sessionId, finished);
          releaseSettledTakeover(sessionId, finished);
        }
      }
    }
  }
  const sessions = sessionsByMode[mode] ?? EMPTY_SESSIONS;
  const [activeSession, setActiveSession] = useState<ChatSession | null>(null);
  const modelSelectionRequest = useRef(0);
  const [pendingModelTarget, setPendingModelTarget] = useState<{ sessionId: string; request: number; page: number }>();
  const workspaceSelectionRequest = useRef(0);
  const [pendingWorkspaceTarget, setPendingWorkspaceTarget] = useState<{ sessionId: string; request: number }>();
  // 会话级最新上下文快照（环形图优先读取点）：run 事件实时写入；
  // 手动压缩后随会话重载从 session.currentContextUsage 初始化（known-issues 问题 3）。
  const [sessionContextUsageBySession, setSessionContextUsageBySession] = useState<Record<string, ContextUsageSnapshot>>({});

  // 缓存用户最后停留的模式，下次打开窗口时恢复
  useEffect(() => {
    try {
      localStorage.setItem(LAST_MODE_STORAGE_KEY, mode);
    } catch {
      // 忽略写入失败
    }
  }, [mode]);

  useEffect(() => () => {
    runStatusObserverRef.current?.dispose();
    for (const stop of [...backgroundRunWatchersRef.current.values()]) stop();
    for (const off of activeAguiOffsRef.current) off();
    activeAguiOffsRef.current.clear();

  }, []);

  useEffect(() => {
    const store = chatStore();
    if (!store) return;
    const insertionReads = new Map<string, symbol>();
    const refresh = () => {
      const targetMode = activeModeRef.current;
      void refreshSessions(targetMode, true).catch((error) => {
        setSessionListErrors((current) => ({ ...current, [targetMode]: true }));
        console.error("[ChatPage] Failed to refresh changed sessions:", error);
      });
      // 队列投影对账：刷新当前各模式活跃会话与所有仍有投影的会话
      // （其他窗口可能入队/删除/认领；会话已删时 pendingList 返回 null 清除投影）
      const sessionIds = new Set<string>(Object.keys(pendingQueueBySessionRef.current));
      for (const activeId of Object.values(activeSessionIdsRef.current)) {
        if (activeId) sessionIds.add(activeId);
      }
      for (const sessionId of sessionIds) void queueFlow.syncProjection(sessionId);
    };
    const off = store.onChanged((notice) => {
      if (!notice?.runInsertionSessionId) {
        refresh();
        return;
      }
      const sessionId = notice.runInsertionSessionId;
      void queueFlow.syncProjection(sessionId);
      const request = Symbol();
      insertionReads.set(sessionId, request);
      void store.get(sessionId).then(session => {
        if (insertionReads.get(sessionId) !== request || session?.id !== sessionId) return;
        if (session.mode === "work" || session.mode === "code") hydrateMessages(sessionId,
          toUiMessages(session, aguiApi()?.getRunStatus ? observedRunStatusesRef.current[sessionId] ?? [] : undefined), true);
      }).catch(error => {
        console.warn("[ChatPage] Failed to refresh run insertions:", error);
      }).finally(() => {
        if (insertionReads.get(sessionId) === request) insertionReads.delete(sessionId);
      });
    });
    return () => { insertionReads.clear(); off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 模式 effect：bootstrap 完成后才刷新；bootstrap 自身由下方合并 effect 接管
  useEffect(() => {
    const previousMode = observedModeRef.current;
    observedModeRef.current = mode;
    if (!bootstrapCompleted || previousMode === mode) return;
    void refreshSessionsRef.current(mode, true).catch((error) => {
      setSessionListErrors((current) => ({ ...current, [mode]: true }));
      console.error("[ChatPage] Failed to refresh sessions after mode change:", error);
    });
  }, [bootstrapCompleted, mode]);

  // 合并 effect：注册 IPC → cold-start → finally 置 bootstrap + 通知 ready
  useEffect(() => {
    const store = chatStore();
    const initialMode = activeModeRef.current;
    if (!store?.onReactSwitchSession) {
      setSessionListErrors((current) => ({ ...current, [initialMode]: true }));
      return;
    }

    let disposed = false;

    const unsubscribe = store.onReactSwitchSession((sessionId) => {
      if (!sessionId) return;
      const generation = ++sessionSelectionGeneration.current;workspaceSelectionRequest.current++;publishPendingWorkspace(activeModeRef.current);
      reactSessionSwitchChainRef.current = reactSessionSwitchChainRef.current
        .then(async () => {
          const opened = await openSessionById(sessionId, generation);
          if (opened.status === "unavailable" && generation === sessionSelectionGeneration.current) {
            await refreshSessionsRef.current(activeModeRef.current, true, generation);
          }
        })
        .catch(async (error) => {
          if (generation !== sessionSelectionGeneration.current) return;
          console.error("[ChatPage] Failed to switch React session:", error);
          await refreshSessionsRef.current(activeModeRef.current, true, generation).catch((fallbackError) => {
            console.error("[ChatPage] Switch fallback failed:", fallbackError);
          });
        });
    });

    const runColdStart = async () => {
      const sessionFromUrl = new URLSearchParams(window.location.search).get("sessionId");
      try {
        await bootstrapReactSession({
          urlSessionId: sessionFromUrl,
          currentMode: activeModeRef.current as ReactSessionMode,
          openSession: openSessionById,
          refreshSessions: (targetMode, selectCurrent) =>
            refreshSessions(targetMode as ConversationMode, selectCurrent).then(() => undefined),
        });
      } catch (error) {
        setSessionListErrors((current) => ({ ...current, [initialMode]: true }));
        console.error("[ChatPage] Failed to bootstrap React session:", error);
      } finally {
        // 冷启动结束后才放行 mode 切换 effect 里的 refreshSessions，
        // 所以不论成败都在这里置位 bootstrapCompleted。
        setBootstrapCompleted(true);
        if (!disposed) store.notifyReactReady?.();
      }
    };
    void runColdStart();

    return () => {
      disposed = true;
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    sharedChatTtsController.ensureSubscribed();
    sharedChatTtsController.setActiveSessionId(activeSessionId ?? null);
  }, [activeSessionId]);

  useEffect(() => {
    sharedChatTtsController.stop();
  }, [mode]);

  useEffect(() => {
    const sessionId = activeSessionId;
    const api = aguiApi();
    if (!sessionId || !api?.getInterruptedRun) {
      setInterruptedRun(null);
      return;
    }
    let active = true;
    void api.getInterruptedRun(sessionId).then((run) => {
      const eligible = desktopRecoveryForMode(run, mode);
      if (active) setInterruptedRun(eligible ? { ...eligible, sessionId } : null);
    }).catch(() => { if (active) setInterruptedRun(null); });
    return () => { active = false; };
  }, [activeSessionId, mode, runRegistryVersion]);

  useEffect(() => {
    const api = window.plugins;
    if (!api) return;
    return attachPluginV2Listeners({
      api,
      confirm: (options) => feedback.confirm(options),
      onBorrowingChange: setPluginBorrowing,
      translate: t,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 计划审阅与批准在 run 结束后发出，必须持久监听。
  // 完成事件由所属 run 控制器校验并处理，不依赖当前会话。
  // 批准后自动发送执行消息（sendMessage 自带 busy 排队机制）。
  useEffect(() => {
    const api = aguiApi();
    if (!api?.onEvent || !shouldListenForDeferredPlanEvents(mode) || !activeSessionId) return;
    const off = api.onEvent((event) => {
      if (event.type !== "CUSTOM" || typeof event.name !== "string") return;
      if (event.name === "firefly.choice") {
        const interaction = normalizeDeferredPlanChoice(event.value, activeSessionId);
        if (interaction) setInteractionForSession(activeSessionId, interaction);
        return;
      }
      if (event.name === "firefly.choice.dismiss") {
        // run 事件闸之外的 dismiss（老版选择卡超时 / run 结束后发出的结算）：
        // 匹配当前 ask 卡时清掉，避免留下点不出结果的僵尸卡。
        setInteractionsBySession((current) => removeSessionInteractionsWhere(
          current,
          activeSessionId,
          (interaction) => interaction.kind === "ask" && shouldDismissAsk(interaction, event.value),
        ));
        return;
      }
      if (!event.name.startsWith("firefly.plan.")) return;
      const value = (event.value ?? null) as { sessionId?: string; planPath?: string; planContent?: string; text?: string } | null;
      if (value?.sessionId && value.sessionId !== activeSessionId) return;
      switch (event.name) {
        case "firefly.plan.review":
          if (value?.sessionId && typeof value.planContent === "string" && value.planContent.trim()) {
            setPlanReviewBySession(planProposed(value.sessionId, value.planContent, value.planPath));
            setPlanDrawerOpen(true);
            setActiveTabId(`plan:${value.sessionId}`);
          }
          break;
        case "firefly.plan.approved":
          if (value?.sessionId) {
            const sessionId = value.sessionId, attemptId = crypto.randomUUID();
            setPlanReviewBySession(planApproved(sessionId, attemptId));
            const dispatchFailed = () => setPlanReviewBySession(planDispatchFailed(sessionId, attemptId));
            void sendMessage(t("chatPage.planApprovedAutoMessage"), undefined, dispatchFailed).catch(dispatchFailed);
          }
          break;
        case "firefly.plan.supplement":
          // 第二段补充卡提交的文本：作为用户消息发给模型修改计划，改完会重新走审批
          if (value?.sessionId && typeof value.text === "string" && value.text.trim()) {
            void sendMessage(value.text);
          }
          break;
      }
    });
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, activeSessionId]);

  function setInteractionForSession(sessionId: string, interaction: ComposerInteraction): void {
    setInteractionsBySession((current) => setSessionInteraction(current, sessionId, interaction));
  }

  function clearInteractionForSession(sessionId: string, interactionId?: string): void {
    setInteractionsBySession((current) => clearSessionInteraction(current, sessionId, interactionId));
  }

  function setInteractionBusyForSession(sessionId: string, busy: boolean): void {
    setInteractionsBySession((current) => setSessionInteractionBusy(current, sessionId, busy));
  }

  function submitInteraction(sessionId: string, id: string, request: () => Promise<{ ok: boolean }>) {
    void resolveInteraction(request, {
      busy: value => setInteractionBusyForSession(sessionId, value),
      clear: () => clearInteractionForSession(sessionId, id),
      resume: () => runCheckpointBySessionRef.current[sessionId]?.("running"),
    });
  }

  function answerInteraction(id: string, answer: unknown) {
    const sessionId = activeSessionId;
    if (!sessionId) return;
    const choice = choiceApi();
    if (choice) submitInteraction(sessionId, id, () => choice.resolve(id, answer));
  }

  /**
   * The page only shows one session, but a run observed after a reload has no controller to resume its queue.
   * When the user leaves such a session while its run is still busy, keep a quiet watcher until it ends and
   * hand the queue over exactly as the foreground observer would.
   */
  function watchObservedRunInBackground(sessionId: string, targetMode: ConversationMode): void {
    const query = aguiApi()?.getRunStatus;
    const store = chatStore();
    const busyTurns = (observedRunStatusesRef.current[sessionId] ?? []).filter(item => item.phase === "running" || item.phase === "settling");
    if (!query || !store || !observedRunBusyRef.current[sessionId] || !busyTurns.length
      || hasActiveRunForSession(activeRunsBySession.current, sessionId)) return;
    backgroundRunWatchersRef.current.get(sessionId)?.();
    let stopped = false;
    const watcher = observeSessionRunStatus({ sessionId,
      candidates: busyTurns.map(item => ({ assistantTurnId: item.assistantTurnId, ...("runId" in item && item.runId ? { runId: item.runId } : {}) })),
      query: request => query(request),
      listen: changed => store.onChanged(() => changed()),
      publish: statuses => {
        if (stopped || statuses.some(item => item.phase === "running" || item.phase === "settling")) return;
        stop();
        observedRunBusyRef.current[sessionId] = false;
        observedRunStatusesRef.current[sessionId] = statuses;
        if (hasActiveRunForSession(activeRunsBySession.current, sessionId)) return;
        queueFlow.handleRunFinished({ mode: targetMode, sessionId,
          queuePaused: busyTurns.some(turn => statuses.find(item => item.assistantTurnId === turn.assistantTurnId)?.phase !== "finished") });
      },
    });
    function stop(): void {
      stopped = true;
      watcher.dispose();
      if (backgroundRunWatchersRef.current.get(sessionId) === stop) backgroundRunWatchersRef.current.delete(sessionId);
    }
    backgroundRunWatchersRef.current.set(sessionId, stop);
  }

  async function selectSession(sessionId: string, targetMode: ConversationMode = mode, expectedGeneration?: number): Promise<SessionSelectionResult> {
    if (sessionId !== activeSessionIdsRef.current[targetMode] || targetMode !== activeModeRef.current) {
      sharedChatTtsController.stop();
    }
    const generation = expectedGeneration ?? ++sessionSelectionGeneration.current;
    if (generation !== sessionSelectionGeneration.current) return "stale";
    const pending=pendingWorkspaceRef.current[targetMode],transfer=workspaceTransferRef.current;
    if(pending&&activeSessionIdsRef.current[targetMode]!==sessionId&&!(transfer?.sessionId===sessionId&&transfer.pending===pending))publishPendingWorkspace(targetMode);
    const store = chatStore();
    if (!store) return "unavailable";
    const session = await store.get(sessionId);
    if (generation !== sessionSelectionGeneration.current) return "stale";
    if (!session) return "unavailable";
    const leaving = observedSessionRef.current;
    runStatusObserverRef.current?.dispose();
    observedSessionRef.current = undefined;
    if (leaving && leaving.sessionId !== sessionId) watchObservedRunInBackground(leaving.sessionId, leaving.mode);
    backgroundRunWatchersRef.current.get(sessionId)?.();
    const api = aguiApi();
    const query = api?.getRunStatus;
    // Keep only the last already observed, still matching Chat failure. This is presentation
    // evidence, never a new run-status candidate, queue guard, or historical lookup.
    const withObservedFailure = (view: ChatSession, statuses: import("../../../../../shared/run-status").RunStatusItem[]) => {
      if (view.mode !== "chat") return statuses;
      const previous = observedRunStatusesRef.current[sessionId]?.findLast(item => item.phase === "finished"
        && item.message.runSnapshot?.terminalStatus === "runtime_error");
      if (!previous || statuses.some(item => item.assistantTurnId === previous.assistantTurnId)) return statuses;
      const stored = view.messages.find(message => message.id === previous.assistantTurnId);
      return stored && isMatchingCanonicalFailure(stored, sessionId, previous) ? [...statuses, previous] : statuses;
    };
    let statusMessages = toUiMessages(session, query ? withObservedFailure(session, []) : undefined);
    let presentationSession = session;
    let unresolvedRunStatus = false;
    const bindActiveSession = async () => {
      setBrowserOwner(current => current?.sessionId === sessionId && current.mode === targetMode ? current : undefined);
      const publish = (accepted: boolean) => {
        if (generation !== sessionSelectionGeneration.current || targetMode !== activeModeRef.current) return;
        setBrowserOwner(current => current?.sessionId === sessionId && current.mode === targetMode && current.accepted === accepted
          ? current : { sessionId, mode: targetMode, accepted });
      };
      try {
        publish((await store.setActiveSession(sessionId, targetMode)) !== false);
      } catch (error) {
        publish(false);
        throw error;
      }
    };
    if (query && targetMode === activeModeRef.current) {
      await bindActiveSession();
      if (generation !== sessionSelectionGeneration.current) return "stale";
      let observerReady = false;
      const observer = observeSessionRunStatus({ sessionId,
        candidates: session.messages.filter(message => isRunStatusCandidate(message, session.activeRunTurnIds)).map(message => ({
          assistantTurnId: message.id, ...(message.runSnapshot?.runId ? { runId: message.runSnapshot.runId } : {}),
        })), query: async request => {
          const statuses = await query(request);
          const latest = await store.get(sessionId);
          if (latest?.id === sessionId) presentationSession = latest;
          return statuses;
        },
        listen: changed => {
          const off = store.onChanged(() => changed());
          const visible = () => { if (document.visibilityState === "visible") changed(); };
          document.addEventListener("visibilitychange", visible);
          return () => { off(); document.removeEventListener("visibilitychange", visible); };
        },
        publish: statuses => {
          if (generation !== sessionSelectionGeneration.current) return;
          unresolvedRunStatus = statuses.some(item => item.phase === "unavailable");
          const wasBusy = Boolean(observedRunBusyRef.current[sessionId]);
          const endingTurns = new Set((observedRunStatusesRef.current[sessionId] ?? [])
            .filter(item => item.phase === "running" || item.phase === "settling").map(item => item.assistantTurnId));
          const busy = statuses.some(item => item.phase === "running" || item.phase === "settling");
          observedRunBusyRef.current[sessionId] = busy;
          const viewStatuses = withObservedFailure(presentationSession, statuses);
          observedRunStatusesRef.current[sessionId] = viewStatuses;
          statusMessages = toUiMessages(presentationSession, viewStatuses);
          if (!hasActiveRunForSession(activeRunsBySession.current, sessionId)) hydrateMessages(sessionId, statusMessages, false);
          else for (const status of statuses) {
            if (status.phase !== "finished") continue;
            const replacement = statusMessages.find(message => message.id === status.assistantTurnId);
            if (replacement) updateMessage(sessionId, replacement.id, replacement);
          }
          // A reload dropped the controller whose onRunFinished would resume the queue; an observed run that
          // ends hands over to the same path. Only the runs that were busy decide: an interrupted or unknown
          // ending pauses the queue, as a failed start does; an older interrupted reply does not.
          if (observerReady && wasBusy && !busy && !hasActiveRunForSession(activeRunsBySession.current, sessionId)) {
            queueFlow.handleRunFinished({ mode: targetMode, sessionId,
              queuePaused: [...endingTurns].some(id => statuses.find(item => item.assistantTurnId === id)?.phase !== "finished") });
          }
        },
      });
      runStatusObserverRef.current = observer;
      observedSessionRef.current = { sessionId, mode: targetMode };
      await observer.ready;
      observerReady = true;
      if (generation !== sessionSelectionGeneration.current) { observer.dispose(); return "stale"; }
    }
    setActiveSession(session);
    // 环形图快照初始化：session 级（压缩后写入）与消息级（最近 run 留下）取最新。
    setSessionContextUsageBySession((current) => {
      const messageLevel = session.messages.findLast((message) => message.contextUsage)?.contextUsage;
      const sessionLevel = session.currentContextUsage;
      const best = sessionLevel && (!messageLevel || sessionLevel.updatedAt >= messageLevel.updatedAt)
        ? sessionLevel
        : messageLevel;
      if (!best || current[sessionId]?.updatedAt === best.updatedAt) return current;
      return { ...current, [sessionId]: best };
    });
    // The host handoff may continue before React commits the render. Publish the
    // selected id to the existing scope ref synchronously, never to a different session.
    const nextIds={...activeSessionIdsRef.current,[targetMode]:sessionId};
    activeSessionIdsRef.current=nextIds;setActiveSessionIds(nextIds);
    if (session.messages.findLast(message => message.runSnapshot)?.runSnapshot?.todos) {
      setTodoStateBySession(current => restoreSessionTodos(current, sessionId, session,
        hasActiveRunForSession(activeRunsBySession.current, sessionId)));
    }
    hydrateMessages(sessionId, statusMessages, hasActiveRunForSession(activeRunsBySession.current, sessionId));
    setWorkspaceNames((current) => ({
      ...current,
      [targetMode]: session.workspaceBinding?.displayName,
    }));
    if (!query && targetMode === activeModeRef.current) void bindActiveSession().catch(error => {
      console.warn("[ChatPage] Unable to register the browser conversation:", error);
    });
    // 切到会话即对账队列投影，并尝试消费队列/恢复残留认领
    // （页面刷新、进程重启后队列消费的恢复入口；会话忙或队列空时内部直接返回）
    void queueFlow.syncProjection(sessionId);
    // Unknown ownership prevents automatic dispatch; an explicit send still reaches Main
    // through its atomic claim and run guard, rather than being frozen by a stale read.
    if (!unresolvedRunStatus) void queueFlow.consume(targetMode, sessionId);
    return "selected";
  }

  /**
   * 通过 ref 暴露给 IPC 切换链和初始化 effect；成功切换后同步写回 URL，
   * 不触发页面重新加载。
   */
  async function openSessionById(sessionId: string, generation = ++sessionSelectionGeneration.current): Promise<OpenSessionResult> {
    const isCurrent = () => generation === sessionSelectionGeneration.current;
    const opened = await openSessionByIdWithDeps({
      sessionId,
      isCurrent,
      getSession: async (id) => {
        const store = chatStore();
        if (!store) return null;
        const result = await store.get(id);
        return (result ?? null) as { mode?: string } | null;
      },
      selectSession: (id, targetMode) => selectSession(id, targetMode, generation),
    });
    if (!isCurrent()) return { status: "stale" };
    if (opened.status === "opened") setMode(opened.mode);
    if (opened.status === "opened" && typeof window !== "undefined") {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("sessionId", sessionId);
        window.history.replaceState(
          null,
          "",
          `${url.pathname}${url.search}${url.hash}`,
        );
      } catch {
        // 忽略 URL 同步失败，不影响会话切换
      }
    }
    return opened;
  }

  async function refreshSessions(targetMode: ConversationMode, selectCurrent: boolean, expectedGeneration?: number) {
    const store = chatStore();
    if (!store) throw new Error("Chat store bridge unavailable");
    await refreshSessionList(targetMode, selectCurrent, expectedGeneration, {
      list: mode => store.list({ mode }),
      generation: () => sessionSelectionGeneration.current,
      active: mode => activeSessionIdsRef.current[mode],
      apply: (mode, listed) => {
        setSessionListErrors(current => current[mode] ? { ...current, [mode]: false } : current);
        setSessionsByMode(current => {
          const existing = current[mode];
          return existing && sameSessionList(existing, listed) ? current : { ...current, [mode]: listed };
        });
      },
      select: selectSession,
      clear: mode => {
        setActiveSessionIds(current => {
          const next = withoutKey(current, mode);
          activeSessionIdsRef.current = next;
          return next;
        });
        setWorkspaceNames(current => ({ ...current, [mode]: undefined }));
        if (mode === activeModeRef.current) {
          setBrowserOwner(undefined);
          void store.setActiveSession(null, mode);
        }
      },
    });
  }

  // 渲染期间同步安装真实实现，保证 mount effect 不会先观察到默认 no-op。
  refreshSessionsRef.current = refreshSessions;

  /**
   * 模型运行入口：组装运行宿主与共享注册表，交给运行控制器执行。
   * run 结束后的会话列表刷新与待发队列消费在 onRunFinished 中协调。
   */
  async function runModel(input: AgentRunInput) {
    let agentBrowserActivity: AgentBrowserActivity | undefined;
    let browserRunId: string | undefined;
    await startAgentRun(input, {
      host: {
        observeMainFailure: status => {
          const active = activeRunsBySession.current[status.sessionId];
          if (input.targetMode !== "chat" || input.sessionId !== status.sessionId || input.assistantId !== status.assistantTurnId
            || active?.assistantId !== status.assistantTurnId || active.runId !== status.runId) return;
          const previous = observedRunStatusesRef.current[status.sessionId] ?? [];
          observedRunStatusesRef.current[status.sessionId] = [...previous.filter(item => item.assistantTurnId !== status.assistantTurnId
            && !(item.phase === "finished" && item.message.runSnapshot?.terminalStatus === "runtime_error")), status];
        },
        patchMessage: (sessionId, messageId, patch) => {
          updateMessage(sessionId, messageId, patch);
          if (!patch.toolExecutions) return;
          const activeRun = activeRunsBySession.current[sessionId];
          if (browserRunId && input.sessionId === sessionId && input.assistantId === messageId
              && activeRun?.runId === browserRunId && activeRun.assistantId === messageId && activeRun.mode === input.targetMode) {
            const update = advanceAgentBrowserActivity(agentBrowserActivity, {
              sessionId, assistantId: messageId, runId: browserRunId, mode: input.targetMode, tools: patch.toolExecutions,
            });
            if (update) {
              agentBrowserActivity = update.activity;
              setBrowserActivityBySession(current => ({ ...current, [sessionId]: update.activity }));
              if (update.focus && activeModeRef.current === input.targetMode && activeSessionIdsRef.current[input.targetMode] === sessionId) {
                setAgentFocusRequest(browserRunId);
                setBrowserTabOpen(true); setActiveTabId("browser"); setInspectorHidden(false);
                inspectorPanelRef.current?.expand();
                return;
              }
            }
          }
          const id = revealWorkspaceResult.current(sessionId, activeRun?.runId,
            patch.toolExecutions, activeSessionIdsRef.current[activeModeRef.current]);
          if (!id) return;
          setResultTabIds(ids => ids.includes(id) ? ids : [...ids, id]);
          setActiveTabId(id); setTasksTabOpen(true); setInspectorHidden(false);
        },
        setInteraction: setInteractionForSession,
        clearInteraction: clearInteractionForSession,
        bindPlanAttempt: (sessionId, assistantId) => setPlanReviewBySession(planClaimedByMessage(sessionId, assistantId)),
        bindPlanRun: (sessionId, runId, resumedFromRunId) => {
          if (input.targetMode !== "chat") {
            browserRunId = runId;
            setBrowserActivityBySession(current => current[sessionId] ? withoutKey(current, sessionId) : current);
          }
          setPlanReviewBySession(resumedFromRunId
            ? planResumeAdmitted(sessionId, resumedFromRunId, input.assistantId, runId)
            : planRunStarted(sessionId, input.assistantId, runId));
        },
        failPlan: (sessionId, runId, phase) => setPlanReviewBySession(planRunEnded(sessionId, input.assistantId, runId, phase)),
        completePlan: (sessionId, planPath, runId) => setPlanReviewBySession(planCompleted(sessionId, planPath, runId)),
        dismissAskIfMatched: (sessionId, value) => {
          setInteractionsBySession((current) => removeSessionInteractionsWhere(
            current,
            sessionId,
            (interaction) => interaction.kind === "ask" && shouldDismissAsk(interaction, value),
          ));
        },
        updateTodos: (_sessionId, updater) => setTodoStateBySession((current) => updater(current)),
        updateContextUsage: (sessionId, snapshot) => setSessionContextUsageBySession((current) => ({
          ...current,
          [sessionId]: snapshot,
        })),
        setCompressingContext: (_sessionId, value) => setIsCompressingContext(value),
        setModeBusy: (targetMode, busy) => {
          modelBusyByModeRef.current = updateModeBusy(modelBusyByModeRef.current, targetMode, busy);
          setModelBusyByMode(current => updateModeBusy(current, targetMode, busy));
        },
        requestTakeover: (sessionId, activeRunId, retry) => updateTakeover(sessionId, { activeRunId, retry, mode: input.targetMode, phase: "offered" }),
        publishWorkCodeTurn: replaceSessionMessages,
        onWorkCodeTurnUnavailable: sessionId => {
          if(activeModeRef.current===input.targetMode&&activeSessionIdsRef.current[input.targetMode]===sessionId)
            feedback.notice({tone:"error",message:t("chatPage.errorWorkCodeTurnNoProof")});
        },
        clearTakeover: (sessionId) => { if (takeoverBySession.current[sessionId]) updateTakeover(sessionId); },
        onTakeoverStuck: (sessionId, activeRunId) => {
          const takeover = takeoverBySession.current[sessionId];
          if (takeover?.phase === "waiting" && takeover.activeRunId === activeRunId) {
            updateTakeover(sessionId, { ...takeover, phase: "stuck" });
          }
        },

        onRunFinished: ({ mode, sessionId, queuePaused }) => {
          if (browserRunId && agentBrowserActivity?.status === "running") {
            setBrowserActivityBySession(current => {
              const activity = current[sessionId];
              return activity?.runId === browserRunId && activity.status === "running"
                ? { ...current, [sessionId]: { ...activity, status: "interrupted" } } : current;
            });
          }
          setWorkspaceRevisionBySession(current => ({ ...current, [sessionId]: (current[sessionId] ?? 0) + 1 }));
          setRunRegistryVersion((version) => version + 1);
          // 刷新列表与队列投影；queuePaused 时暂停消费（先恢复认领再说），否则消费下一条
          queueFlow.handleRunFinished({ mode, sessionId, queuePaused });
        },
      },
      registries: {
        activeRuns: activeRunsBySession,
        checkpointTriggers: runCheckpointBySessionRef,
        cancelRequestedSessions: cancelRequestedSessionsRef,
        eventUnsubscribers: activeAguiOffsRef,
      },
      startRun: runModel,
    });
  }

  function isSessionBusy(sessionId: string): boolean {
    return hasActiveRunForSession(activeRunsBySession.current, sessionId) || Boolean(observedRunBusyRef.current[sessionId]);
  }

  const { edit: editLastChatUserMessage, regenerate: regenerateLastChatResponse, revisionBusy: lastTurnRevisionStarting } = useLastTurnActions({
    mode: () => activeModeRef.current,
    busy: (targetMode, sessionId) => Boolean(modelBusyByModeRef.current[targetMode])
      || targetMode !== "chat" && isSessionBusy(sessionId),
    sessionId: targetMode => activeSessionIdsRef.current[targetMode],
    messages: id => messagesBySessionRef.current[id] ?? [],
    store: chatStore, publish: replaceSessionMessages, start: input => { void runModel(input); },
  });

  async function ensureSession(targetMode:ConversationMode,pending:TaskWorkspace|undefined,authority:"legacy"|"isolated"|undefined) {
    const existing=activeSessionIdsRef.current[targetMode];
    if(existing)return {id:existing};
    const store=chatStore();
    if(!store)throw new Error(t("chatPage.errorChatStoreUnavailable"));
    const generation=sessionSelectionGeneration.current,request=workspaceSelectionRequest.current;
    const current=()=>generation===sessionSelectionGeneration.current&&request===workspaceSelectionRequest.current&&targetMode===activeModeRef.current&&pendingWorkspaceRef.current[targetMode]===pending;
    const session=await store.create({
      identityId:null,mode:targetMode,
      title:targetMode==="work"||targetMode==="code"||pending?t("chatPage.newTaskTitle"):t("chatPage.newChatTitle"),
      ...(authority==="isolated"&&pending?.selectionRef?{workspaceSelectionRef:pending.selectionRef}
        :authority==="isolated"&&pending?.inheritWorkspaceFrom?{inheritWorkspaceFrom:pending.inheritWorkspaceFrom}:{}),
    });
    if(!current())return undefined;
    await applyPendingModelProfile(store,session.id,targetMode);
    await refreshSessions(targetMode,false);
    if(!current())return undefined;
    const transfer=pending?{sessionId:session.id,pending}:undefined;
    workspaceTransferRef.current=transfer;
    try{
      const selected=await selectSession(session.id,targetMode);
      if(selected!=="selected"||request!==workspaceSelectionRequest.current||pendingWorkspaceRef.current[targetMode]!==pending)return undefined;
      return {id:session.id,binding:session.workspaceBinding};
    }finally{if(workspaceTransferRef.current===transfer)workspaceTransferRef.current=undefined;}
  }

  /** 欢迎页暂存的模型选择在新会话落地后清除（问题 2：无会话时选择器曾被静默丢弃）。 */
  async function applyPendingModelProfile(store: NonNullable<ReturnType<typeof chatStore>>, sessionId: string, targetMode: ConversationMode) {
    const pendingModelProfileId = pendingModelProfileByMode[targetMode];
    if (!pendingModelProfileId) return;
    await store.setModelProfile(sessionId, pendingModelProfileId);
    setPendingModelProfileByMode((current) => {
      const next = { ...current };
      delete next[targetMode];
      return next;
    });
  }

  async function workspaceFailure(error?:string){
    await feedback.alert({tone:"error",title:t("chatPage.setWorkspaceFailedTitle"),message:t("chatPage.setWorkspaceFailed",{error:error??t("chatPage.unknownError")})});
  }

  async function chooseWorkspace() {
    const targetMode=mode;if(targetMode==="chat")return;
    const store=chatStore();if(!store)return;
    const activeId=activeSessionIdsRef.current[targetMode],page=sessionSelectionGeneration.current,request=++workspaceSelectionRequest.current;
    const current=()=>workspaceSelectionRequest.current===request&&sessionSelectionGeneration.current===page
      &&activeModeRef.current===targetMode&&activeSessionIdsRef.current[targetMode]===activeId;
    try{
      const authority=await readWorkspaceAuthorityMode(store);if(!current())return;
      if(!authority){await workspaceFailure();return;}
      const picked=authority==="isolated"?await store.pickWorkspaceFolder(activeId?{purpose:"bind-session",mode:targetMode,sessionId:activeId}:{purpose:"new-task",mode:targetMode}):await store.pickWorkspaceFolder();
      if(!current()||!picked.ok||!picked.path)return;
      if(authority==="isolated"&&!picked.selectionRef){await workspaceFailure();return;}
      const workspace:TaskWorkspace={path:picked.path,displayName:picked.displayName??t("chatPage.defaultWorkspaceName"),...(authority==="isolated"?{selectionRef:picked.selectionRef}:{})};
      if(!activeId){
        publishPendingWorkspace(targetMode,workspace);setWorkspaceNames(names=>({...names,[targetMode]:workspace.displayName}));return;
      }
      setPendingWorkspaceTarget({sessionId:activeId,request});
      const result=authority==="isolated"?await store.setWorkspace(activeId,workspace.path,workspace.selectionRef):await store.setWorkspace(activeId,workspace.path);
      if(!current())return;
      if(!result.ok||(authority==="isolated"&&!result.binding?.bindingId)){await workspaceFailure(result.error);return;}
      const binding=authority==="isolated"?result.binding:(await store.get(activeId).catch(()=>null))?.workspaceBinding;
      if(current()&&binding){
        setActiveSession(session=>current()&&session?.id===activeId?{...session,workspaceBinding:binding}:session);
        setWorkspaceNames(names=>current()?{...names,[targetMode]:binding.displayName}:names);
      }
      if(current())await refreshSessions(targetMode,false);
    }catch(error){if(current())await workspaceFailure(String(error));}
    finally{setPendingWorkspaceTarget(previous=>previous?.request===request?undefined:previous);}
  }

  async function createNewTask(workspace?:TaskWorkspace,chosenAuthority?:"legacy"|"isolated") {
    const targetMode=mode,store=chatStore();if(!store)return false;
    const activeId=activeSessionIdsRef.current[targetMode];
    const generation=++sessionSelectionGeneration.current,request=++workspaceSelectionRequest.current;
    const current=()=>sessionSelectionGeneration.current===generation&&workspaceSelectionRequest.current===request&&activeModeRef.current===targetMode&&activeSessionIdsRef.current[targetMode]===activeId;
    const authority=targetMode==="chat"?undefined:chosenAuthority??await readWorkspaceAuthorityMode(store);
    if(!current())return false;
    if(targetMode!=="chat"&&!authority){await workspaceFailure();return false;}
    let activeSession:ChatSession|null;
    try{activeSession=activeId&&!workspace?await store.get(activeId):null;}catch(error){if(current())await workspaceFailure(String(error));return false;}
    if(!current())return false;
    const source=activeSession?.workspaceBinding;
    const sourceBinding=source&&(authority!=="isolated"||source.bindingId)?{...source,...(authority==="isolated"?{sessionId:activeSession!.id}:{})}:undefined;
    const inherited=inheritedTaskWorkspace(workspace,sourceBinding,authority==="isolated"?undefined:pendingWorkspaceRef.current[targetMode]);
    const inheritedWorkspace=inherited?{...inherited}:undefined;
    setBrowserOwner(undefined);
    const next=withoutKey(activeSessionIdsRef.current,targetMode);activeSessionIdsRef.current=next;setActiveSessionIds(next);
    setDrafts(state=>withoutKey(state,`mode:${targetMode}`));deleteScopeAttachments(`mode:${targetMode}`);
    publishPendingWorkspace(targetMode,inheritedWorkspace);
    setWorkspaceNames(names=>({...names,[targetMode]:inheritedWorkspace?.displayName}));
    setActivePanel(null);
    // Main's new-task intent permits this explicit transition into the welcome page.
    await store.setActiveSession(null,targetMode).catch(()=>undefined);
    return sessionSelectionGeneration.current===generation&&workspaceSelectionRequest.current===request&&activeModeRef.current===targetMode&&!activeSessionIdsRef.current[targetMode];
  }

  async function createProjectTask(workspace:TaskWorkspace,intent?:ProjectTaskIntent) {
    const targetMode=mode,store=chatStore();if(!store||targetMode==="chat")return;
    const generation=sessionSelectionGeneration.current,request=++workspaceSelectionRequest.current;
    const current=()=>generation===sessionSelectionGeneration.current&&request===workspaceSelectionRequest.current&&targetMode===activeModeRef.current;
    let pending:TaskWorkspace|undefined,createdId:string|undefined,phasePage=generation,phaseRequest=request;
    const samePage=()=>activeModeRef.current===targetMode&&sessionSelectionGeneration.current===phasePage&&workspaceSelectionRequest.current===phaseRequest
      &&(createdId===undefined||activeSessionIdsRef.current[targetMode]===createdId);
    const stillCurrent=()=>samePage()&&(pending===undefined||pendingWorkspaceRef.current[targetMode]===pending);
    try {
      const authority=await readWorkspaceAuthorityMode(store);if(!current())return;
      if(!authority){await workspaceFailure();return;}
      if(authority==="isolated"){
        if(intent&&"selectionRef" in intent&&intent.selectionRef)workspace={...workspace,selectionRef:intent.selectionRef};
        else if(intent&&"sourceSessionId" in intent){
          const source=await store.get(intent.sourceSessionId);if(!current())return;
          if(source?.mode!==targetMode||!source?.workspaceBinding?.bindingId||source.workspaceBinding.workspaceRoot!==workspace.path){await workspaceFailure();return;}
          workspace={path:source.workspaceBinding.workspaceRoot,displayName:workspace.displayName,inheritWorkspaceFrom:{sessionId:source.id,bindingId:source.workspaceBinding.bindingId}};
        }else{await workspaceFailure();return;}
      }
      if(!await createNewTask(workspace,authority))return;
      pending=pendingWorkspaceRef.current[targetMode];if(!pending)return;
      phasePage=sessionSelectionGeneration.current;phaseRequest=workspaceSelectionRequest.current;
      const created=await ensureSession(targetMode,pending,authority);if(!created)return;
      createdId=created.id;phasePage=sessionSelectionGeneration.current;
      if(!stillCurrent())return;
      let resultBinding:ConversationWorkspaceBinding|undefined=created.binding;
      if(authority==="legacy"||pending.selectionRef){
        const result=authority==="isolated"?await store.setWorkspace(created.id,pending.path,pending.selectionRef):await store.setWorkspace(created.id,pending.path);
        if(!result.ok||(authority==="isolated"&&!result.binding?.bindingId)){if(stillCurrent())await workspaceFailure(result.error);return;}
        resultBinding=authority==="isolated"?result.binding:(await store.get(created.id))?.workspaceBinding;
      }
      if(authority==="isolated"&&!resultBinding?.bindingId){if(stillCurrent())await workspaceFailure();return;}
      if(stillCurrent()){
        const binding=resultBinding;
        if(binding)setActiveSession(session=>samePage()&&session?.id===created.id?{...session,workspaceBinding:binding}:session);
        setWorkspaceNames(names=>samePage()?{...names,[targetMode]:binding?.displayName??pending?.displayName}:names);
        await refreshSessions(targetMode,false);
      }
    }catch(error){if(stillCurrent())await workspaceFailure(String(error));}
    finally{if(pending&&stillCurrent())publishPendingWorkspace(targetMode);}
  }

  const sessionMutations = sessionActions(chatStore, (target, select) => refreshSessionsRef.current(target, select));
  const handleRenameSession = (id: string, title: string) => sessionMutations.rename(mode, id, title);
  const handleDeleteSession = (id: string) => sessionMutations.remove(mode, id);
  const handleTogglePinSession = (id: string, pinned: boolean) => sessionMutations.pin(mode, id, pinned);

  function displayedDesktopRecovery(): InterruptedRunSummary | null {
    return interruptedRun?.sessionId === activeSessionId ? desktopRecoveryForMode(interruptedRun, mode) : null;
  }

  /** Existing desktop control only. Ordinary Work/Code text has no renderer recovery classifier. */
  async function tryLegacyDesktopRecovery(content: string, explicitId?: string): Promise<boolean> {
    const sessionId = activeSessionId, targetMode = mode, candidate = displayedDesktopRecovery();
    const explicit = explicitId !== undefined;
    if (!explicit && (!candidate || !isLegacyDesktopContinue(content) || attachments.length !== 0)) return false;
    if (!sessionId) return explicit;
    const busy = () => isSessionBusy(sessionId) || checkingRecovery.current.has(sessionId);
    if (busy()) {
      feedback.notice({ tone: "info", message: t("chatPage.taskAlreadyRunning") });
      return true;
    }
    // Only the existing desktop action passes an ID. Ordinary tasks continue through explicit user text.
    if (explicit && (candidate?.kind !== "desktop" || candidate.runId !== explicitId)) {
      feedback.notice({ tone: "info", message: t("chatPage.resumeNeedsConfirmation") });
      return true;
    }
    // Normal store broadcasts re-read the same session and advance selectionGeneration.
    // Only an actual navigation/workspace choice retires a live explicit resume.
    const selection = workspaceSelectionRequest.current;
    const samePage = () => activeModeRef.current === targetMode
      && activeSessionIdsRef.current[targetMode] === sessionId
      && workspaceSelectionRequest.current === selection;
    const unavailable = () => feedback.notice({ tone: "info", message: t("chatPage.resumeNeedsConfirmation") });
    checkingRecovery.current.add(sessionId);
    try {
      let fresh: InterruptedRunSummary | null;
      try {
        const query = aguiApi()?.getInterruptedRun;
        if (!query) { unavailable(); return true; }
        fresh = desktopRecoveryForMode(await query(sessionId), targetMode);
      } catch {
        if (samePage()) unavailable();
        return true; // A missing response is not evidence of a fresh, unrelated task.
      }
      if (!samePage()) return true;
      if (isSessionBusy(sessionId)) {
        feedback.notice({ tone: "info", message: t("chatPage.taskAlreadyRunning") });
        return true;
      }
      const expected = explicitId ?? candidate?.runId;
      if (!fresh || (expected !== undefined && fresh.runId !== expected)) {
        setInterruptedRun(fresh ? { ...fresh, sessionId } : null);
        if (expected !== undefined) { unavailable(); return true; }
        return false;
      }
      if (pendingWorkspaceRef.current[targetMode]) { unavailable(); return true; }
      const parsed = parseComposerMessage(targetMode, content);
      const entry = createQueueEntry(parsed, [], crypto.randomUUID(), false, fresh.runId);
      sharedChatTtsController.stop();
      if (!await queueFlow.enqueue(sessionId, targetMode, { ...entry, desktopRecoveryCurrent: samePage })) return true;
      if (!explicit) setDrafts(current => current[scopeKey] === content ? { ...current, [scopeKey]: "" } : current);
      // Do not consume a claimed recovery from a different visible page. The stored resume intent is retained.
      if (samePage()) await queueFlow.consume(targetMode, sessionId);
      return true;
    } finally {
      checkingRecovery.current.delete(sessionId);
    }
  }

  const planEntryPending=useRef(false);
  async function enterComposerPlan(topic?:string):Promise<boolean>{
    if(planEntryPending.current||mode!=="code"||activeModeRef.current!==mode||
      activeSessionIdsRef.current[mode]!==activeSessionId||attachmentBusy||interactionPending)return false;
    planEntryPending.current=true;
    try{return Boolean(await sendMessage(topic??"",undefined,undefined,{draft}));}
    finally{planEntryPending.current=false;}
  }

  async function sendMessage(content: string, resumeFromRunId?: string, onEnqueueFailed?: () => void, plan?: {draft:string}) {
    if (!plan && (resumeFromRunId !== undefined || displayedDesktopRecovery() && isLegacyDesktopContinue(content) && attachments.length === 0)) {
      const selection = workspaceSelectionRequest.current;
      if (await tryLegacyDesktopRecovery(content, resumeFromRunId) || selection !== workspaceSelectionRequest.current
        || activeModeRef.current !== mode || activeSessionIdsRef.current[mode] !== activeSessionId) return;
    }
    const parsedMessage = parseComposerMessage(mode, content);
    const message = parsedMessage.rawContent;
    if (!message && !plan) return;
    if(message)sharedChatTtsController.stop();

    const targetMode = mode;
    const entry = createQueueEntry(parsedMessage, attachments, crypto.randomUUID(),
      (targetMode === "work" || targetMode === "code") && requiredReadsByScope[scopeKey] === true);
    const pendingWorkspace=pendingWorkspaceRef.current[targetMode];
    const planRequest=workspaceSelectionRequest.current;
    const busyForPlan=(id:string)=>isSessionBusy(id)||Boolean(pendingQueueBySessionRef.current[id]?.length);
    if(plan && (!pendingWorkspace && (!activeSessionId||activeSession?.id!==activeSessionId||!activeSession.workspaceBinding?.workspaceRoot)
        || activeSessionId && busyForPlan(activeSessionId)))return;
    const generation=sessionSelectionGeneration.current;
    const authority=targetMode==="chat"||!pendingWorkspace?undefined:await readWorkspaceAuthorityMode(chatStore());
    if(activeModeRef.current!==targetMode||generation!==sessionSelectionGeneration.current||pendingWorkspaceRef.current[targetMode]!==pendingWorkspace)return;
    if(targetMode!=="chat"&&pendingWorkspace&&!authority){await workspaceFailure();return;}
    if(authority==="isolated"&&pendingWorkspace&&!pendingWorkspace.selectionRef&&!pendingWorkspace.inheritWorkspaceFrom){await workspaceFailure();return;}
    let created:Awaited<ReturnType<typeof ensureSession>>;
    try{created=await ensureSession(targetMode,pendingWorkspace,authority);}catch(error){
      if(generation===sessionSelectionGeneration.current&&pendingWorkspaceRef.current[targetMode]===pendingWorkspace){await workspaceFailure(String(error));if(pendingWorkspace&&pendingWorkspaceRef.current[targetMode]===pendingWorkspace)publishPendingWorkspace(targetMode);}return;
    }
    if(!created)return;
    const sessionId=created.id,page=sessionSelectionGeneration.current;
    const planCurrent=()=>workspaceSelectionRequest.current===planRequest&&sessionSelectionGeneration.current===page
      &&activeModeRef.current===targetMode&&activeSessionIdsRef.current[targetMode]===sessionId&&!busyForPlan(sessionId);
    if(plan && !planCurrent())return;
    // A genuine welcome selection establishes a new scope. Carry its draft and attachments
    // into that scope before awaiting Main, including on denial and for a bare /plan.
    if(plan && !activeSessionId){
      setDrafts(current=>{
        if(!current[scopeKey]||current[sessionId])return current;
        const next={...current,[sessionId]:current[scopeKey]};delete next[scopeKey];return next;
      });
      transferScopeAttachments(scopeKey,sessionId);
      setRequiredReadsByScope(current=>current[scopeKey]?{...current,[scopeKey]:false,[sessionId]:true}:current);
    }
    if(pendingWorkspace){
      const request=workspaceSelectionRequest.current;
      const samePage=()=>workspaceSelectionRequest.current===request&&activeModeRef.current===targetMode
        &&activeSessionIdsRef.current[targetMode]===sessionId&&sessionSelectionGeneration.current===page;
      const current=()=>samePage()&&pendingWorkspaceRef.current[targetMode]===pendingWorkspace;
      let committed=created.binding;
      try {
        if(authority==="isolated"&&pendingWorkspace.inheritWorkspaceFrom&&!pendingWorkspace.selectionRef){
          if(!committed?.bindingId){if(current())await workspaceFailure();return;}
        }else{
          const result=await bindPendingWorkspace(sessionId,pendingWorkspace,{store:chatStore,bound:()=>{},clear:()=>{}});
          if(!result?.ok||(authority==="isolated"&&!result.binding?.bindingId)){
            if(current())await workspaceFailure(result?.error);
            if(plan||authority==="isolated")return;
          }
          if(result?.ok)committed=authority==="isolated"?result.binding:(await chatStore()?.get(sessionId))?.workspaceBinding;
        }
        if(current()&&(authority==="legacy"||committed?.bindingId)){
          const binding=committed;
          if(binding)setActiveSession(session=>samePage()&&session?.id===sessionId?{...session,workspaceBinding:binding}:session);
          setWorkspaceNames(names=>samePage()?bindWorkspaceName(names,targetMode,binding?.displayName??pendingWorkspace.displayName??t("chatPage.defaultWorkspaceName")):names);
        }
      }catch(error){if(current())await workspaceFailure(String(error));return;}
      finally{if(current())publishPendingWorkspace(targetMode);}
    }

    if(plan){
      if(!planCurrent())return;
      const response=await settingsApprovalApi()?.setPlanMode?.({conversationId:sessionId,target:"on"});
      if(!response?.ok||response.state!=="PLAN_DISCUSSING"||!planCurrent())return;
      if(!message){
        setDrafts(current=>current[sessionId]===plan.draft?{...current,[sessionId]:""}:current);
        return true;
      }
    }
    const enqueued = await queueFlow.enqueue(sessionId, targetMode, plan?{...entry,planningOnly:true}:entry);
    if (!enqueued) { onEnqueueFailed?.(); return; }
    // 请求期间用户继续输入时不清掉新内容：仅当草稿仍是发送时的文本才清空；
    // 附件同样只清随消息发送的那些（空快照不清任何附件），期间新加的保留
    const submittedScope=plan?sessionId:scopeKey;
    setDrafts(current=>current[submittedScope]===(plan?.draft??content)?{...current,[submittedScope]:""}:current);
    if(plan)clearSentReferences(sessionId,attachments);else clearScopeAttachments(entry.attachments);
    setRequiredReadsByScope((current) => ({ ...current, [submittedScope]: false }));
    await queueFlow.consume(targetMode, sessionId);
    return true;
  }

  /**
   * 外部（语音输入租约）向指定会话提交文本：
   * - 使用提交请求冻结的会话与模式，不读取当前页面状态；
   * - 不清空用户正在编辑的草稿、附件和输入框；
   * - 与手动发送走同一持久队列：入队确认成功（消息已落盘）才返回成功，
   *   绝不能只进页面内存就回执；空闲时随即认领派发，模型运行后台继续。
   */

  async function cancelCurrentRun() {
    sharedChatTtsController.stop();
    const sessionId = activeSessionId;
    if (!sessionId) return;
    const run = activeRunsBySession.current[sessionId];
    if (!run) return;
    await cancelSelectedRun(sessionId, run, {
      patch: updateMessage, pending: cancelRequestedSessionsRef.current,
      cancelUnscoped: () => aguiApi()?.cancel(), cancelRun: id => aguiApi()?.cancel(id),
    });
  }

  const pendingActions = queueActions({
    getStore: chatStore, sync: id => queueFlow.syncProjection(id), edit: queueFlow.editMessage,
    parse: parseComposerMessage,
    error: error => feedback.notice({ tone: "error", message: t("chatPage.errorQueueRemoveFailed", { error: error ?? t("chatPage.unknownError") }) }),
  });

  /** 运行中把当前草稿排进持久队列（composer 加号按钮）：入队成功才清草稿与附件。 */
  async function queueCurrentDraft(value: string) {
    if (!activeSessionId || !value.trim()) return;
    if (displayedDesktopRecovery() && isLegacyDesktopContinue(value) && attachments.length === 0) {
      const selection = workspaceSelectionRequest.current;
      if (await tryLegacyDesktopRecovery(value) || selection !== workspaceSelectionRequest.current
        || activeModeRef.current !== mode || activeSessionIdsRef.current[mode] !== activeSessionId) return;
    }
    const sessionId = activeSessionId;
    const parsedMessage = parseComposerMessage(mode, value);
    if (!parsedMessage.rawContent) return;
    const entry = createQueueEntry(parsedMessage, attachments, crypto.randomUUID(),
      (mode === "work" || mode === "code") && requiredReadsByScope[scopeKey] === true);
    const enqueued = await queueFlow.enqueue(sessionId, mode, entry);
    if (!enqueued) return;
    // 请求期间用户继续输入时不清掉新内容：仅当草稿仍是排队时的文本才清空；
    // 附件同样只清随消息入队的那些（空快照不清任何附件），期间新加的保留
    setDrafts((current) => (current[scopeKey] === value ? { ...current, [scopeKey]: "" } : current));
    clearScopeAttachments(entry.attachments);
    setRequiredReadsByScope((current) => ({ ...current, [scopeKey]: false }));
  }

  const isCurrentScopeRunning = useMemo(
    () => isCurrentRunBusy(activeRunsBySession.current, activeSessionId ?? undefined, Boolean(modelBusyByMode[mode])),
    [activeSessionId, mode, modelBusyByMode, runRegistryVersion],
  );
  const currentPendingQueue = activeSessionId
    ? (pendingQueueBySession[activeSessionId] ?? []).map((item) => ({
      id: item.id,
      content: item.visibleContent || item.rawContent,
      attachmentCount: item.attachments?.length,
      adjustRunId: item.adjustRunId,
    }))
    : [];
  // 工作步骤胶囊：步骤来自 update_todo（firefly.todo → todoStateBySession），文件统计取本轮助手消息的工具变更；
  // 胶囊本身只在运行中且有计划时显示。
  const stepProgress = useMemo(() => {
    const runAssistantId = activeSessionId ? activeRunsBySession.current[activeSessionId]?.assistantId : undefined;
    return buildStepProgressSummary({
      todos: activeSessionId ? todoStateBySession[activeSessionId]?.todos : undefined,
      toolExecutions: messages.find((message) => message.id === runAssistantId)?.toolExecutions,
      running: isCurrentScopeRunning,
    });
  }, [activeSessionId, isCurrentScopeRunning, messages, runRegistryVersion, todoStateBySession]);
  const activePlan = mode === "code" && activeSessionId ? planReviewBySession[activeSessionId] : null;
  // 容量圆环的数据来源：优先用会话级快照（压缩等不新增消息的操作也能立刻刷新）；
  // 没有时回退到最近一条带快照的消息，兼容旧会话；两者都没有就不画圆环。
  const sessionUsage = activeSessionId ? sessionContextUsageBySession[activeSessionId] : undefined;
  const latestContextUsage = sessionUsage ?? messages.findLast((message) => message.contextUsage)?.contextUsage;

  // ── 右侧面板的标签页 ──
  // 切换会话时先清掉与工作区相关的标签，不让上一个会话的文件出现在新会话里
  useEffect(() => {
    setDiffTabs([]);
    setFileTabs([]);
    setResultTabIds([]);
    setChangesTabIds([]);
    setOutputsTabOpen(false);
    setFilesTabOpen(false);
    setTasksTabOpen(mode !== "chat");
    // Permanently forget the previous owner even if the user later selects it again.
    setSideChatTabScope(current => current?.mode === mode && current.sessionId === activeSessionId ? current : undefined);
    setTerminalTabScope(current => current?.mode === mode && current.sessionId === activeSessionId ? current : undefined);
    setInspectorHidden(false);
    setAgentFocusRequest(undefined);
    setActiveTabId(current => current === "browser" ? "browser" : mode !== "chat" ? "tasks" : null);
  }, [activeSessionId, mode]);

  const browserActivity = mode !== "chat" && activeSessionId ? browserActivityBySession[activeSessionId] : undefined;
  const visibleRun = activeSessionId ? activeRunsBySession.current[activeSessionId] : undefined;
  const sessionBrowserActivity = !visibleRun || visibleRun.runId === browserActivity?.runId ? browserActivity : undefined;
  // A cached conversation may be visible before Main acknowledges the mode/session switch.
  const browserOwnerStatus = browserOwner && browserOwner.sessionId === activeSessionId && browserOwner.mode === mode
    ? (browserOwner.accepted ? "ready" : "unavailable") : "pending";
  const workspaceOutputs = useMemo(() => collectWorkspaceOutputs(activeSessionId ?? "", messages), [activeSessionId, messages]);
  const refreshRevision = `${workspaceRevisionBySession[activeSessionId ?? ""] ?? 0}:${workspaceFileRevision(activeSessionId ?? "", messages)}`;
  const resultTabs = workspaceOutputs.filter(output => resultTabIds.includes(output.id));
  const changesTabs = workspaceOutputs.filter(output => changesTabIds.includes(output.id));
  const openChangesTab = (output: WorkspaceRunOutput) => {
    if (output.sessionId !== activeSessionId) return;
    setChangesTabIds(ids => ids.includes(output.id) ? ids : [...ids, output.id]);
    setActiveTabId(changesTabId(output.id)); setInspectorHidden(false);
  };
  const openTaskChanges = () => {
    if (!activeSessionId || activeModeRef.current !== mode || activeSessionIdsRef.current[mode] !== activeSessionId) return false;
    const output = latestTaskChanges(activeSessionId, messages, workspaceOutputs, activeRunsBySession.current[activeSessionId]);
    if (!output) return false;
    openChangesTab(output);
    return true;
  };
  const outputFiles = useMemo(() => summarizeOutputFiles(workspaceOutputs, activeSession?.workspaceBinding?.workspaceRoot), [workspaceOutputs, activeSession?.workspaceBinding?.workspaceRoot]);
  /** A produced file opens the outputs list first and then its preview beside it, which becomes the active tab. */
  const openOutputFile = (relPath: string) => {
    setOutputsTabOpen(true);
    openFileTab(relPath, undefined, { withTree: false });
  };
  const openResultTab = (id: string) => {
    if (!workspaceOutputs.some(output => output.id === id && output.sessionId === activeSessionId)) return;
    setResultTabIds(ids => ids.includes(id) ? ids : [...ids, id]);
    setActiveTabId(id); setInspectorHidden(false);
  };
  const [focusTask, setFocusTask] = useState<{ taskId: string; seq: number }>();
  // A stable object, so the message list does not re-render when the outputs change; the handler always reads the latest outputs.
  const openTaskInRun = (output: WorkspaceRunOutput, taskId: string, childRunId: string) => {
    if (!activeSessionId || output.sessionId !== activeSessionId) return;
    const task = output.tasks.find(item => item.taskId === taskId && item.invocationId === childRunId);
    if (!task) return;
    if (task.status === "running") {
      setSideChatTabScope({sessionId:activeSessionId,mode,task:{taskId,childRunId}});
      setInspectorHidden(false); setActiveTabId("sidechat"); return;
    }
    openResultTab(output.id);
    setFocusTask(current => ({ taskId, seq: (current?.seq ?? 0) + 1 }));
  };
  const openDelegationRef = useRef<NonNullable<ChatInspectorActions["openDelegation"]>>(() => undefined);
  openDelegationRef.current = (taskId, childRunId) => {
    const output = workspaceOutputs.find(item => item.sessionId === activeSessionId
      && item.tasks.some(task => task.taskId === taskId && task.invocationId === childRunId));
    if (output) openTaskInRun(output,taskId,childRunId);
  };
  const inspectorActions = useMemo<ChatInspectorActions>(() => ({ openDelegation: (taskId,childRunId) => openDelegationRef.current(taskId,childRunId) }), []);
  const openResultDiff = (output: WorkspaceRunOutput, file: WorkspaceChangedFile) => {
    if (output.sessionId !== activeSessionId) return;
    const id = `diff:${output.runId}:${file.toolId}:${file.change.file}`;
    const tab = { id, runId: output.runId, fileIndex: 0, filePath: file.change.file, change: file.change };
    setDiffTabs(tabs => tabs.some(item => item.id === id) ? tabs.map(item => item.id === id ? tab : item) : [...tabs, tab]);
    setActiveTabId(id); setInspectorHidden(false);
  };

  /** 打开/激活一个 diff 标签：同 runId + 文件路径已存在则仅激活，不重复开 */
  // 阶段 1B：useCallback 稳定引用——作为 onOpenReviewInspector 进 roles 依赖，每次渲染新建会连锁重建 roles
  const openDiffTab = useCallback((runId: string, fileIndex: number, filePath: string) => {
    setInspectorHidden(false);
    const id = `diff:${runId}:${filePath || `#${fileIndex}`}`;
    setDiffTabs((tabs) =>
      tabs.some((tab) => tab.id === id) ? tabs : [...tabs, { id, runId, fileIndex, filePath }],
    );
    // 点开 diff 时自动带出文件树标签（会话已绑定工作区才有意义）
    if (activeSession?.workspaceBinding) setFilesTabOpen(true);
    setActiveTabId(id);
  }, [activeSession?.workspaceBinding]);

  /** 打开/激活文件树标签 */
  const openFilesTab = () => {
    setInspectorHidden(false);
    setFilesTabOpen(true);
    setActiveTabId("files");
  };

  /** 标题行的面板开关：已打开且可见时关掉它，否则打开。 */
  // The browser closes through the inspector's own path, which revokes its grant and closes the native page first.
  const [browserCloseRequest, setBrowserCloseRequest] = useState(0);
  // Open means actually on screen: a pane dragged shut with the separator keeps inspectorHidden false but is not shown.
  const inspectorShown = !inspectorHidden && !inspectorCollapsed;
  // The visibility effect never reopens a pane the user collapsed, so an explicit reopen expands it itself.
  const revealCollapsedInspector = () => {
    if (!inspectorCollapsed) return;
    try { inspectorPanelRef.current?.expand(); } catch { /* not registered yet; the visibility effect expands it once it is */ }
  };
  const togglePanel = (id: string, open: boolean, openIt: () => void) => {
    if (open && inspectorShown) {
      if (id === "browser") setBrowserCloseRequest(count => count + 1);
      else closeInspectorTab(id);
    } else { openIt(); revealCollapsedInspector(); }
  };

  /** 收起右侧面板并保留标签；再次点击恢复原标签 */
  const collapseInspector = () => setInspectorHidden(true);

  /** 打开/激活一个文件预览标签：同路径只激活不重开；带行号时更新定位并触发滚动 */
  const fileLineSeqRef = useRef(0);
  // 阶段 1B：useCallback 稳定引用——进 fileLinkEnv 依赖，防止 FileLink 消费者全量更新
  const openFileTab = useCallback((relPath: string, line?: number, options?: { withTree?: boolean }) => {
    setInspectorHidden(false);
    const id = `file:${relPath}`;
    setFileTabs(tabs => openFilePreview(tabs, relPath, line, () => ++fileLineSeqRef.current));
    // 文件预览与 diff 一样：打开时自动带出文件树标签（从产出列表打开时，产出列表已经代替了文件树）
    if (activeSession?.workspaceBinding && options?.withTree !== false) setFilesTabOpen(true);
    setActiveTabId(id);
  }, [activeSession?.workspaceBinding]);

  /** 计划标签 ID：会话内唯一（计划内容始终跟随当前会话） */
  const planTabId = `plan:${activeSessionId ?? "session"}`;

  /** 右侧面板标签的固定顺序：页面 → 侧边聊天 → 终端 → 任务 → 文件树 → 文件预览 → Diff → 计划 */
  const inspectorTabIds = [
    ...(pageTabOpen ? ["page"] : []),
    ...(sideChatTabOpen ? ["sidechat"] : []),
    ...(terminalTabOpen ? ["terminal"] : []),
    ...(tasksTabOpen ? ["tasks"] : []),
    ...(filesTabOpen ? ["files"] : []),
    ...(outputsTabOpen ? ["outputs"] : []),
    ...fileTabs.map((tab) => tab.id),
    ...diffTabs.map((tab) => tab.id),
    ...resultTabs.map((tab) => tab.id),
    ...changesTabs.map((tab) => changesTabId(tab.id)),
    ...((activePlan !== null && planDrawerOpen) ? [planTabId] : []),
    ...(browserTabOpen ? ["browser"] : []),
  ];

  /** 关闭右侧面板标签：活动标签关闭后回退到相邻标签（优先左侧） */
  const closeInspectorTab = (id: string) => {
    const index = inspectorTabIds.indexOf(id);
    if (index < 0) return;
    const remaining = inspectorTabIds.filter((tabId) => tabId !== id);
    if (id === "browser") {
      setBrowserTabOpen(false);
      setAgentFocusRequest(undefined);
    } else if (id === "page") {
      setPageTabOpen(false);
    } else if (id === "sidechat") {
      setSideChatTabScope(undefined);
    } else if (id === "terminal") {
      setTerminalTabScope(undefined);
    } else if (id === "tasks") {
      setTasksTabOpen(false);
    } else if (id === "files") {
      setFilesTabOpen(false);
    } else if (id === "outputs") {
      setOutputsTabOpen(false);
    } else if (id.startsWith("file:")) {
      setFileTabs((tabs) => tabs.filter((tab) => tab.id !== id));
    } else if (id.startsWith("results:")) {
      setResultTabIds(ids => ids.filter(item => item !== id));
    } else if (id.startsWith(CHANGES_TAB_PREFIX)) {
      setChangesTabIds(ids => ids.filter(item => changesTabId(item) !== id));
    } else if (id.startsWith("plan:")) {
      setPlanDrawerOpen(false);
    } else {
      setDiffTabs((tabs) => tabs.filter((tab) => tab.id !== id));
    }
    if (activeTabId === id) {
      setActiveTabId(remaining[index - 1] ?? remaining[index] ?? null);
    }
  };

  // Closing the last tab keeps the dock mounted while it collapses like a hidden pane, instead of vanishing in one frame.
  const dockPresence = usePresence(inspectorTabIds.length > 0, DOCK_EXIT_MS);
  const inspectorVisible = !activePanel && !inspectorHidden && !dockPresence.leaving;
  const { panelRef: inspectorPanelRef, onLayoutChange: onInspectorLayoutChange } = useInspectorPanelVisibility(inspectorVisible, dockGroupRef, `${inspectorTabIds.length}:${compactDock}`);
  // Whatever opens or closes the pane (its toggle, the last tab closing, a feature page taking over), the dock carries the
  // motion flag for the width transition. The pane body has its own flag, but it renders nothing once no tab is left.
  // Set in a layout effect so it is in place before the collapse/expand effect runs.
  const lastInspectorVisible = useRef(inspectorVisible);
  useLayoutEffect(() => {
    if (lastInspectorVisible.current === inspectorVisible) return;
    lastInspectorVisible.current = inspectorVisible;
    const dock = dockRef.current;
    if (!dock || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    dock.setAttribute("data-dock-motion", "");
    const settle = setTimeout(() => dock.removeAttribute("data-dock-motion"), DOCK_EXIT_MS);
    return () => clearTimeout(settle);
  }, [inspectorVisible]);

  // The conversation keeps a readable width: the dock separator cannot squeeze it below this, and it grows by the
  // overview card column (272px + its 8px inset) while that column is shown.
  const chatCardsShown = overviewTabOpen && !activePanel;
  // The overview cards slide in and out instead of popping; they stay mounted while they slide out.
  const cardsPresence = usePresence(overviewTabOpen, CARDS_EXIT_MS);
  // On a narrow page the right panel keeps its own 280px minimum, so the conversation yields first.
  const chatMinWidth = Math.min(CHAT_MIN_WIDTH + (chatCardsShown ? CHAT_CARDS_WIDTH : 0),
    dockWidth > 0 ? Math.max(300, dockWidth - INSPECTOR_MIN_WIDTH - 12) : Number.POSITIVE_INFINITY);

  const inspectorPanelCount = inspectorTabIds.length;
  const lastInspectorPanelCount = useRef(inspectorPanelCount);
  // Panels sit side by side, so the right dock widens to give each opened panel room, up to 70% of the page and never into
  // the conversation's minimum width. Closing one of several panels gives its share back: the dock narrows by that panel's
  // part of its width, never below the pane minimum. The resize is programmatic, so it is not saved as the user's own drag width.
  useEffect(() => {
    const previousCount = lastInspectorPanelCount.current;
    if (compactDock || !inspectorVisible || inspectorPanelCount === 0) { lastInspectorPanelCount.current = inspectorPanelCount; return; }
    const frame = requestAnimationFrame(() => {
      // Recorded once the frame runs, so an effect that is cleaned up and re-run still sees the count it changed from.
      lastInspectorPanelCount.current = inspectorPanelCount;
      const panel = inspectorPanelRef.current;
      const dockWidth = dockRef.current?.offsetWidth ?? 0;
      // A panel the user collapsed with the separator stays collapsed.
      if (!panel || dockWidth === 0 || panel.isCollapsed()) return;
      const current = panel.getSize().inPixels;
      const closed = inspectorPanelCount < previousCount;
      const wanted = closed
        ? Math.max(INSPECTOR_MIN_WIDTH, current * inspectorPanelCount / previousCount)
        : Math.min(inspectorPanelCount * 360, dockWidth * 0.7, dockWidth - chatMinWidth - 12);
      if (closed ? current <= wanted + 1 : current >= wanted - 1) return;
      // Resize with the same 220ms width motion as opening and closing the pane, instead of jumping in one frame.
      const dock = dockRef.current;
      dock?.setAttribute("data-dock-motion", "");
      panel.resize(Math.round(wanted));
      settle = setTimeout(() => { settle = undefined; dock?.removeAttribute("data-dock-motion"); }, DOCK_WIDEN_MS);
    });
    let settle: ReturnType<typeof setTimeout> | undefined;
    // Only take the flag down if this resize put it up; an open or close in the same commit has set its own.
    return () => { cancelAnimationFrame(frame); if (settle) { clearTimeout(settle); dockRef.current?.removeAttribute("data-dock-motion"); } };
  }, [inspectorPanelCount, inspectorVisible, compactDock, inspectorPanelRef, chatMinWidth]);

  // Sessions with a run in flight, for the sidebar spinner. The registry is a ref: a run starting flips the busy state,
  // a run finishing bumps the registry version, and either recomputes the list.
  const needsInputSessionIds = useMemo(() => sessionsNeedingInput(interactionsBySession, planReviewBySession), [interactionsBySession, planReviewBySession]);
  const runningSessionIds = useMemo(() => Object.keys(activeRunsBySession.current), [runRegistryVersion, modelBusyByMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 阶段 1A：导航 props 引用稳定化 ──
  // 下方 6 个动作函数读取大量页面状态、内部调用链每次渲染都产生新引用，
  // 属"需读最新状态且引用不能变"的场景：用 ref 转发当次渲染的最新实现，
  // 外层回调引用恒定，配合 React.memo 让导航/侧栏子树在流式期间保持命中。
  const navActionsRef = useRef<NavActions>({
    createNewTask: () => Promise.resolve(false),
    createProjectTask: () => Promise.resolve(),
    selectSession: () => Promise.resolve("unavailable"),
    handleRenameSession: () => Promise.resolve(),
    handleDeleteSession: () => Promise.resolve(),
    handleTogglePinSession: () => Promise.resolve(),
    openProject: () => undefined,
  });
  // 渲染期同步最新实现（函数声明在组件体内提升，此处可安全引用）
  const openProjectFolder = (workspaceRoot: string) => {
    void chatStore()?.openWorkspace(workspaceRoot).then((result) => {
      if (result.ok) return;
      // 失败只给一条不打断操作的轻提示
      const reason = result.error ?? t("chatPage.unknownError");
      feedback.notice({ tone: "error", message: t("chatPage.openProjectFolderFailed", { error: reason }) });
    });
  };
  navActionsRef.current = {
    openProject: openProjectFolder,
    selectSession,
    handleTogglePinSession,
    handleDeleteSession,
    handleRenameSession,
    createProjectTask,
    createNewTask,
  };

  const navToggleCollapsed = useCallback(() => setCollapsed((value) => !value), []);
  const navModeChange = useCallback((nextMode: string) => {
    if (isConversationMode(nextMode)) {
      sessionSelectionGeneration.current++;workspaceSelectionRequest.current++;
      if (nextMode !== activeModeRef.current) { publishPendingWorkspace(activeModeRef.current);setBrowserOwner(undefined); }
      setMode(nextMode);
    }
  }, []);
  const navNewTask = useCallback(() => {
    void navActionsRef.current.createNewTask();
  }, []);
  const navNewProjectTask = useCallback((path: string, displayName?: string, intent?:ProjectTaskIntent) => {
    void navActionsRef.current.createProjectTask({ path, displayName },intent);
  }, []);
  const navTogglePanel = useCallback((panel: ChatPagePanel) => {
    setActivePanel((current) => current === panel ? null : panel);
  }, []);
  const navSelectSession = useCallback((sessionId: string) => {
    workspaceSelectionRequest.current++;publishPendingWorkspace(activeModeRef.current);
    setActivePanel(null);
    void navActionsRef.current.selectSession(sessionId);
  }, []);
  const { openProject: navOpenProject, rename: navRenameSession, remove: navDeleteSession,
    pin: navTogglePinSession } = useNavigationForwarders(navActionsRef);
  const navExportSession = useCallback((sessionId: string) => {
    void chatStore()?.exportWorkMarkdown(sessionId).then((result) => {
      if (result && !result.ok && !result.canceled) {
        feedback.notice({ tone: "error", message: t("sidebar.exportFailed") });
      }
    });
  }, [feedback, t]);
  // Back / forward through the conversations and panels already visited.
  const navHistory = useNavigationHistory({
    current: { mode, sessionId: activeSessionId, panel: activePanel },
    go: (location) => {
      setActivePanel((location.panel as ChatPagePanel | null) ?? null);
      // The place may be in another mode: show that mode first, then (for a conversation) open it there.
      if (location.mode !== mode) navModeChange(location.mode);
      if (location.panel === null && location.sessionId) {
        void navActionsRef.current.selectSession(location.sessionId, location.mode as ConversationMode);
      }
    },
    isAvailable: (location) => location.panel !== null || (sessionsByMode[location.mode as ConversationMode] ?? []).some(session => session.id === location.sessionId),
  });
  // One stable object: the navigation is memoised, so a fresh one per render would re-render it on every streamed token.
  const navHistoryProp = useMemo(
    () => ({ canBack: navHistory.canBack, canForward: navHistory.canForward, onBack: navHistory.back, onForward: navHistory.forward }),
    [navHistory.canBack, navHistory.canForward, navHistory.back, navHistory.forward],
  );
  const navMinimize = useCallback(() => window.chat?.minimize(), []);
  useMaximizedWindowDrag();
  const navMaximize = useCallback(() => window.chat?.toggleMaximize(), []);
  const navCloseWindow = useCallback(() => window.chat?.close(), []);
  const navOpenSettings = useCallback(() => sidebarApi()?.openSettings("general"), []);
  const navOpenApiSettings = useCallback(() => sidebarApi()?.openSettings("api"), []);
  const activeSessionTitle = sessions.find(session => session.id === activeSessionId)?.title
    || (activeSession && activeSession.id === activeSessionId ? activeSession.title : "")
    || (mode === "chat" ? t("chatPage.newChatTitle") : t("chatPage.newTaskTitle"));
  const selectedModelProfileId = activeSession?.id === activeSessionId && activeSession
    ? activeSession.modelProfileId : pendingModelProfileByMode[mode];

  return (
    <div className={`ff-page ${collapsed ? "is-collapsed" : ""}`}>
      <ChatPageNavigation
        collapsed={collapsed}
        runningSessionIds={runningSessionIds}
        needsInputSessionIds={needsInputSessionIds}
        activePanel={activePanel}
        onPanelSlot={setPanelSlot}
        navHistory={navHistoryProp}
        mode={mode}
        sessions={sessions}
        sessionListStatus={sessionListErrors[mode] ? "error" : sessionsByMode[mode] === undefined ? "loading" : "ready"}
        activeSessionId={activeSessionId}
        activeModelProfileId={selectedModelProfileId}
        onToggleCollapsed={navToggleCollapsed}
        onModeChange={navModeChange}
        onNewTask={navNewTask}
        onNewProjectTask={navNewProjectTask}
        onTogglePanel={navTogglePanel}
        onSelectSession={navSelectSession}
        onOpenProject={navOpenProject}
        onRenameSession={navRenameSession}
        onDeleteSession={navDeleteSession}
        onTogglePinSession={navTogglePinSession}
        onExportSession={navExportSession}
        onMinimize={navMinimize}
        onMaximize={navMaximize}
        onCloseWindow={navCloseWindow}
        onOpenSettings={navOpenSettings}
        onOpenApiSettings={navOpenApiSettings}
      />
      {/* 右栏可拖宽布局：聊天区 Panel 常驻（保证内容不重挂载），右侧面板按需挂载 */}
      <Group
        elementRef={dockRef}
        groupRef={dockGroupRef}
        orientation={compactDock ? "vertical" : "horizontal"}
        className={`ff-page-dock ${compactDock ? "is-compact" : ""}${inspectorTabIds.length > 0 && inspectorVisible && !compactDock && !inspectorCollapsed ? " has-inspector" : ""}${dockResizing ? " is-resizing" : ""}`}
        defaultLayout={compactDock ? undefined : defaultLayout}
        onLayoutChange={layout => { onInspectorLayoutChange(layout); setInspectorCollapsed(Object.hasOwn(layout, "inspector") && layout.inspector < 0.5); }}
        onLayoutChanged={compactDock ? undefined : onLayoutChanged}
        // 拖动条命中区外溢到两侧（视觉条只有 12px，命中区鼠标 24px / 触屏 33px）
        resizeTargetMinimumSize={{ coarse: 33, fine: 24 }}
      >
        <Panel id="chat" minSize={compactDock ? "60%" : chatMinWidth} className="ff-dock-body">
      <main
        className={`ff-page-main ff-workspace ${hasMessages ? "has-messages" : "is-empty"} ${isDraggingFiles ? "is-dragging-files" : ""}`}
        onDragEnter={dragHandlers.onDragEnter}
        onDragOver={dragHandlers.onDragOver}
        onDragLeave={dragHandlers.onDragLeave}
        onDrop={dragHandlers.onDrop}
      >
        <FileDropOverlay visible={isDraggingFiles} />
        {/* 标题与工具独立占一行，正文和输入区不再用空白避让浮动按钮。 */}
        {!activePanel && (
          <header className="ff-workspace-header">
            <h1 className="ff-workspace-header__title" title={activeSessionTitle}>{activeSessionTitle}</h1>
            <div className="ff-workspace-header__actions">
              {activeSession?.workspaceBinding && activeSessionId && (
                <>
                  <OpenWorkspaceMenu sessionId={activeSessionId} />
                  <span className="ff-inspector-toggle-divider" aria-hidden="true" />
                </>
              )}
              {/* 面板开关：打开时按下高亮，再点一次关掉对应面板（面板本身在右侧一列里上下叠放）。 */}
              <button type="button" className="ff-inspector-toggle" aria-label={t("browserWorkspace.open")}
                title={t("browserWorkspace.open")} aria-expanded={browserTabOpen && inspectorShown} aria-pressed={browserTabOpen && inspectorShown}
                onClick={() => togglePanel("browser", browserTabOpen, () => { setAgentFocusRequest(undefined); setBrowserTabOpen(true); setInspectorHidden(false); setActiveTabId("browser"); })}>
                <GlobalOutlined aria-hidden="true" />
              </button>
              <button type="button" className="ff-inspector-toggle" aria-label={t("fileTree.title")}
                title={t("fileTree.title")} aria-expanded={filesTabOpen && inspectorShown} aria-pressed={filesTabOpen && inspectorShown}
                onClick={() => togglePanel("files", filesTabOpen, openFilesTab)}><FolderOpenOutlined aria-hidden="true" /></button>
              <button type="button" className="ff-inspector-toggle"
                aria-label={t("sessionOverview.open")} title={t("sessionOverview.open")}
                aria-expanded={overviewTabOpen} aria-pressed={overviewTabOpen}
                onClick={() => setOverviewTabOpen(open => !open)}>
                <ProfileOutlined aria-hidden="true" /></button>
              {(mode !== "chat" || workspaceOutputs.length > 0) && <button type="button" className="ff-inspector-toggle"
                aria-label={t("workspace.tasks")} title={t("workspace.tasks")}
                aria-expanded={tasksTabOpen && inspectorShown} aria-pressed={tasksTabOpen && inspectorShown}
                onClick={() => togglePanel("tasks", tasksTabOpen, () => { setTasksTabOpen(true); setInspectorHidden(false); setActiveTabId("tasks"); })}>
                <UnorderedListOutlined aria-hidden="true" /></button>}
              <InspectorToggle
                open={inspectorTabIds.length > 0 && inspectorShown}
                onToggle={() => {
                  if (inspectorTabIds.length > 0 && inspectorShown) collapseInspector();
                  else if (inspectorTabIds.length > 0) { setInspectorHidden(false); revealCollapsedInspector(); }
                  else openFilesTab();
                }}
              />
            </div>
          </header>
        )}
        {activePanel ? (
          <PanelSidebarSlotContext.Provider value={panelSlot}><ChatPagePanelHost panel={activePanel} /></PanelSidebarSlotContext.Provider>
        ) : (
        <div className="ff-workspace-body">
        <div className="ff-workspace-content">
        <RunRecoveryNotices
          interruptedRun={displayedDesktopRecovery()}
          sessionTakeover={activeSessionId ? takeoverNotices[activeSessionId] : undefined}
          isRunning={isCurrentScopeRunning}
          onResume={(runId) => void sendMessage(t("chatPage.resumeLastTaskMessage"), runId)}
          onTakeover={() => { if (activeSessionId) void retryTakeover(activeSessionId); }}
        />
        {hasMessages && (
          <ChatInspectorActionsContext.Provider value={inspectorActions}>
          <ChatMessageList
            messages={messages}
            conversationId={activeSessionId}
            mode={mode}
            preferredAddress={preferredAddress}
            stickerSize={stickerSize}
            revisionBusy={Boolean(modelBusyByMode[mode]) || mode !== "chat" && isCurrentScopeRunning || lastTurnRevisionStarting}
            onEditLastUserMessage={mode === "chat" ? editLastChatUserMessage : activeSession?.workspaceBinding ? async (messageId, value, expectedAssistantId) => {
              const accepted = await editLastChatUserMessage(messageId, value, expectedAssistantId);
              if (!accepted) feedback.notice({ tone: "error", message: t("lastTurn.taskEditNotStarted") });
              return accepted;
            } : undefined}
            onRegenerateLastResponse={mode === "chat" ? regenerateLastChatResponse : undefined}

            onScrollToBottomVisibilityChange={scrollControl.setVisible}
            onRegisterScrollToBottom={scrollControl.register}
            onOpenReviewInspector={openDiffTab}
            workspaceRoot={activeSession?.workspaceBinding?.workspaceRoot}
            onOpenFileLink={openFileTab}
          />
          </ChatInspectorActionsContext.Provider>
        )}
        <PluginBorrowingBanner
          entries={pluginBorrowing}
          onStop={(id) => void window.plugins?.stopV2Borrowing?.({ id })}
        />
        <ContextCompressionNotice visible={isCompressingContext} />
        {!hasMessages && <EmptyGreeting mode={mode} onPick={(text) => {
          // Only fills the composer: the user reads it, edits it if they like, and sends it themselves.
          setDrafts((current) => ({ ...current, [scopeKey]: text }));
          requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".ff-workspace-composer textarea")?.focus());
        }} />}
        <div className="ff-workspace-composer">
          {scrollControl.visible && (
            <button
              type="button"
              className="ff-workspace-composer__scroll-to-bottom"
              onClick={scrollControl.scroll}
              aria-label={t("chatPage.scrollToBottom")}
              title={t("chatPage.scrollToBottom")}
            >
              <DownOutlined />
            </button>
          )}
          <FloatingComposer floating={hasMessages} attention={Boolean(composerInteraction || stopNotice)}>
          {stopNotice && <div role="status">
            {t(`interaction.${stopNotice}`)}
            <button type="button" onClick={() => setStopNotice(undefined)}>{t("interaction.closeReceipt")}</button>
          </div>}
          <ComposerSlot
            composer={<ChatComposer
            value={draft}
            mode={mode}
            docked={hasMessages}
            onNewTask={navNewTask}
            onOpenChanges={mode !== "chat" && activeSessionId ? openTaskChanges : undefined}
            onPlan={mode==="code" && (activeSession?.id===activeSessionId&&activeSession?.workspaceBinding?.workspaceRoot||pendingWorkspaceByMode.code)
              ? enterComposerPlan : undefined}
            onNotice={(message, tone) => feedback.notice({ tone, message })}
            conversationId={activeSessionId ?? undefined}
            workspaceName={workspaceNames[mode]}
            workspaceRoot={activeSession?.id === activeSessionId ? activeSession?.workspaceBinding?.workspaceRoot : undefined}
            workspaceBindingKey={activeSession?.id === activeSessionId && activeSession?.workspaceBinding ?
              activeSession.workspaceBinding.bindingId ?? `legacy-${activeSession.workspaceBinding.boundAt}` : undefined}
            permissionWorkspaceLabel={activeSession?.id === activeSessionId ? activeSession?.workspaceBinding?.displayName : undefined}
            projectTargetPending={(pendingModelTarget?.sessionId === activeSessionId && pendingModelTarget?.page === sessionSelectionGeneration.current)
              || (pendingWorkspaceTarget !== undefined && pendingWorkspaceTarget.sessionId === activeSessionId)}
            attachments={attachments}
            requireDocumentRead={requiredReadsByScope[scopeKey] === true}
            onRequireDocumentReadChange={(value) => setRequiredReadsByScope((current) => ({ ...current, [scopeKey]: value }))}
            attachmentBusy={attachmentBusy}
            modelBusy={isCurrentScopeRunning}
            pendingQueue={currentPendingQueue}
            onChange={(value) => setDrafts((current) => ({ ...current, [scopeKey]: value }))}
            onSubmit={(value) => void sendMessage(value)}
            onCancel={() => void cancelCurrentRun()}
            onQueueMessage={(value) => void queueCurrentDraft(value)}
            onRemoveQueuedMessage={(id) => activeSessionId && void pendingActions.remove(activeSessionId, id)}
            onEditQueuedMessage={(id, content) => activeSessionId
              ? pendingActions.edit(activeSessionId, mode, id, content)
              : Promise.resolve(false)}
            onUnmarkQueuedMessage={(id) => activeSessionId ? queueFlow.unmarkMessage(activeSessionId, id) : Promise.resolve(false)}
            onAdjustQueuedMessage={(id) => activeSessionId
              ? queueFlow.adjustMessage(activeSessionId, id)
              : Promise.resolve(false)}
            onChooseWorkspace={() => void chooseWorkspace()}
            onChooseFiles={(files) => void chooseFiles(files)}
            onRemoveAttachment={removeAttachment}
            onScreenshot={() => void handleScreenshot()}
            onPasteImage={(file) => void handlePastedImage(file)}
            onChooseSticker={(id) => {
              const separator = draft && !draft.endsWith(" ") ? " " : "";
              setDrafts((current) => ({ ...current, [scopeKey]: `${draft}${separator}[sticker:${id}]` }));
            }}
            activeModelProfileId={selectedModelProfileId}
            contextUsage={latestContextUsage}
            harnessTier={activeSession?.id === activeSessionId ? activeSession?.harnessTier : undefined}
            onTierChange={activeSessionId ? async tier => {
              if (!await chatStore()?.setHarnessTier?.(activeSessionId,tier ?? "auto")) return false;
              setActiveSession(current => current?.id === activeSessionId ? {...current,harnessTier:tier ?? undefined} : current);
              return true;
            } : undefined}
            stepProgress={stepProgress}
            onSelectModelProfile={(modelProfileId) => {
              // 欢迎页（无会话）：暂存选择，ensureSession 建会话后落地；不再静默丢弃。
              if (!activeSessionId) {
                setPendingModelProfileByMode((current) => ({ ...current, [mode]: modelProfileId }));
                return;
              }
              const store = chatStore();
              if (!store) return;
              const sessionId = activeSessionId, page = sessionSelectionGeneration.current;
              const request = ++modelSelectionRequest.current;
              setPendingModelTarget({ sessionId, request, page });
              const isCurrent = () => modelSelectionRequest.current === request && sessionSelectionGeneration.current === page
                && activeModeRef.current === mode && activeSessionIdsRef.current[mode] === sessionId;
              void store.setModelProfile(sessionId, modelProfileId).then(confirmed => {
                if (!isCurrent() || confirmed?.id !== sessionId || confirmed.modelProfileId !== modelProfileId) return;
                // Only the model selection was written; a late full session payload
                // must not resurrect an earlier workspace or overwrite new messages.
                setActiveSession(current => isCurrent() && current?.id === sessionId
                  ? { ...current, modelProfileId: confirmed.modelProfileId } : current);
              }).catch(() => { /* Keep the last confirmed selection. */ }).finally(() => {
                setPendingModelTarget(current => current?.request === request ? undefined : current);
              });
            }}
            />}
            interaction={composerInteraction}
            interactionBusy={interactionBusy}
            interactionPending={interactionPending}
            onAnswer={answerInteraction}
            onIgnore={(id) => answerInteraction(id, "")}
            onPermissionDecision={(id, allowed) => {
              if (allowed === "reject-and-stop") { void rejectAndStop(id); return; }
              if (!activeSessionId) return;
              const settings = settingsApprovalApi();
              if (!settings) return;
              submitInteraction(activeSessionId, id, () => settings.resolvePermissionApproval(id, allowed));
            }}
            onQuizSubmit={(submission) => {
              const settings = settingsApprovalApi();
              if (!settings) return Promise.resolve({ ok: false, error: "E_QUIZ_NO_BRIDGE" });
              // 展示态切换由卡片组件处理，这里只透传判分结果
              return settings.resolvePopQuiz(submission).then((result) => {
                // 判分后的抽查卡留在屏上等 run 终态收卡，但不能再挡住之后到达的审批和提问。
                if (result.ok) setInteractionsBySession((current) => markInteractionResolved(current, "quiz", submission.quizId));
                return result;
              });
            }}
            onQuizSkip={(quizId) => {
              const settings = settingsApprovalApi();
              if (!settings) return Promise.resolve({ ok: false, error: "E_QUIZ_NO_BRIDGE" });
              return settings.skipPopQuiz(quizId);
            }}
          />
          </FloatingComposer>
        </div>
        </div>
        {/* The overview cards live in the conversation panel, on the outer side of the dialog. */}
        {cardsPresence.mounted && (
          <aside className={`ff-chat-cards${cardsPresence.leaving ? " is-leaving" : ""}`} aria-label={t("sessionOverview.title")} inert={cardsPresence.leaving || undefined}>
            <SessionOverviewPanel usage={latestContextUsage} outputs={workspaceOutputs} onOpenChange={openResultDiff} onOpenTask={openTaskInRun}
              environment={{ mode, workspaceName: activeSession?.workspaceBinding?.displayName }}
              onOpenEnvironment={activeSession?.workspaceBinding ? openFilesTab : mode !== "chat" ? () => void chooseWorkspace() : undefined}
              onOpenConnectors={() => sidebarApi()?.openSettings("mcp")}
              onOpenOutputFile={openOutputFile} workspaceRoot={activeSession?.workspaceBinding?.workspaceRoot}
              sessionId={activeSessionId} busy={isCurrentScopeRunning} />
          </aside>
        )}
        </div>
        )}
      </main>
        </Panel>
        {/* 右侧面板打开时才挂载 Panel + 拖动条；默认 40% 宽，最小 280px，最大 70% */}
        {dockPresence.mounted && (
          <>
            {inspectorVisible && <Separator className="ff-dock-separator" onKeyDown={event => {
              if (compactDock || !event.defaultPrevented
                || !["ArrowLeft", "ArrowRight", "Home", "End", "Enter"].includes(event.key)) return;
              // v4 defers onLayoutChanged while a document pointer is active, even
              // after a cancelled sidebar drag. Its native separator key handler
              // has already committed the layout before this React bubble handler.
              // Persist only that explicit keyboard action, never mount/expand.
              const layout = dockGroupRef.current?.getLayout();
              if (layout && Object.hasOwn(layout, "inspector")) onLayoutChanged(layout, { isUserInteraction: true });
            }} />}
            <Panel id="inspector" panelRef={inspectorPanelRef} collapsible collapsedSize={0} defaultSize={compactDock ? "30%" : "40%"} minSize={compactDock ? "15%" : INSPECTOR_MIN_WIDTH} maxSize={compactDock ? "40%" : "70%"} className="ff-dock-body">
              <ChatInspectorActionsContext.Provider value={{openLiveTask:inspectorActions.openDelegation}}>
              <ChatPageInspector
                sessionId={activeSessionId}
                mode={mode}
                workspaceBindingKey={activeSession?.id === activeSessionId ? activeSession?.workspaceBinding?.bindingId : undefined}
                visible={inspectorVisible}
                refreshRevision={refreshRevision}
                resultTabs={resultTabs}
                runNumberOf={output => workspaceOutputs.indexOf(output) + 1}
                changesTabs={changesTabs}
                onOpenChanges={openChangesTab}
                focusTask={focusTask}
                onOpenResultDiff={openResultDiff}
                workspaceRoot={activeSession?.workspaceBinding?.workspaceRoot}
                filesTabOpen={filesTabOpen}
                outputFiles={outputsTabOpen ? outputFiles : undefined}
                browserCloseRequest={browserCloseRequest}
                browserTabOpen={browserTabOpen}
                browserOwnerStatus={browserOwnerStatus}
                browserActivity={sessionBrowserActivity}
                agentFocusRequest={sessionBrowserActivity?.runId === agentFocusRequest ? agentFocusRequest : undefined}
                tasksTabOpen={tasksTabOpen}
                onOpenFilesTab={openFilesTab}
                onOpenTasksTab={mode !== "chat" || workspaceOutputs.length > 0
                  ? () => { setTasksTabOpen(true); setInspectorHidden(false); setActiveTabId("tasks"); } : undefined}
                onOpenOverviewTab={() => setOverviewTabOpen(true)}
                onOpenPageTab={() => { setPageTabOpen(true); setInspectorHidden(false); setActiveTabId("page"); }}
                onOpenSideChatTab={() => { setSideChatTabScope({sessionId:activeSessionId,mode}); setInspectorHidden(false); setActiveTabId("sidechat"); }}
                onOpenTerminalTab={() => { setTerminalTabScope({sessionId:activeSessionId,mode}); setInspectorHidden(false); setActiveTabId("terminal"); }}
                pageTabOpen={pageTabOpen}
                sideChatTabOpen={sideChatTabOpen}
                sideTask={sideChatTabOpen ? sideChatTabScope?.task : undefined}
                terminalTabOpen={terminalTabOpen}
                overviewOpen={overviewTabOpen}
                workspaceOutputs={workspaceOutputs}
                onOpenTask={openTaskInRun}
                pendingWorkspaceName={pendingWorkspaceByMode[mode]?.displayName}
                onChooseWorkspace={mode !== "chat" ? () => void chooseWorkspace() : undefined}
                taskPanel={<div className="ff-workspace-task-panel">{mode === "work"
                  ? null
                  : mode === "code" && activeSessionId
                    ? <CodeGitPanel docked expanded sessionId={activeSessionId} projectName={workspaceNames.code}
                        todoState={todoStateBySession[activeSessionId] ?? null}
                        planPhase={planReviewBySession[activeSessionId]?.phase}
                        onOpenPlan={() => { setPlanDrawerOpen(true); setActiveTabId(planTabId); }} />
                    : <div className="ff-workspace-empty"><p>{t("workspace.chooseProject")}</p>
                        {mode !== "chat" && <button type="button" className="ff-btn ff-btn--secondary ff-btn--sm" onClick={() => void chooseWorkspace()}>{t("workspace.chooseFolder")}</button>}</div>}
                  <WorkspaceResultsIndex outputs={workspaceOutputs} workspaceRoot={activeSession?.workspaceBinding?.workspaceRoot}
                    onOpenFile={openFileTab} onOpenDiff={openResultDiff} onOpenChanges={openChangesTab} />
                </div>}
                fileTabs={fileTabs}
                diffTabs={diffTabs}
                activePlan={activePlan}
                planDrawerOpen={planDrawerOpen}
                planTabId={planTabId}
                activeTabId={activeTabId}
                onTabChange={setActiveTabId}
                onCloseTab={closeInspectorTab}
                onOpenFile={openFileTab}
              />
              </ChatInspectorActionsContext.Provider>
            </Panel>
          </>
        )}
      </Group>
    </div>
  );
}
