// ChatPageInspector — 把 ChatPage 的标签状态组装成 RightInspector 的标签列表。
// 标签固定顺序：文件树（files）→ 文件预览（file:<路径>）→ Diff（diff:<run>:<路径>）→ 计划（plan:<会话>）。

import type { SideTaskIdentity } from "../../../../../shared/side-chat";
import type { ConversationMode, ToolFileChange } from "../../../../../shared/chat-types";
import { WorkspaceChangeDiff, WorkspaceChangedFiles, WorkspaceOutputFiles, WorkspaceRunResults, type WorkspaceOutputFile } from "../workspace/WorkspaceRunResults";
import { workspaceRelativePath, changesTabId, type WorkspaceChangedFile, type WorkspaceRunOutput } from "../workspace/workspace-artifacts";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FileText, FolderTree, MessageSquarePlus, SquareTerminal } from "lucide-react";
import { useTranslation } from "../../../i18n";
import { FileTreePanel, FileTreeUnboundState, FilePreviewContent, type FileTreeChangedItem } from "./FileTreePanel";
import { requestWorkspaceEditorClose, workspaceEditorKey, useWorkspaceEditorState } from "./WorkspaceTextEditor";
import { PlanContent, planTabDotClass, planTabLabel, type PlanReviewPhase } from "./PlanReviewPanel";
import { ReviewDiffContent } from "./ReviewInspector";
import { RightInspector, type InspectorTab } from "./RightInspector";
import { ScratchPagePanel } from "./ScratchPagePanel";
import { SideChatPanel } from "./SideChatPanel";
import { TerminalWorkspacePanel } from "./TerminalWorkspacePanel";
import type { ManualBrowserTabHandle } from "../workspace/ManualBrowserTab";
import { BrowserWorkspaceTabs, type BrowserSessionOwnerStatus } from "../workspace/BrowserWorkspaceTabs";
import type { AgentBrowserActivity } from "../workspace/agent-browser-activity";
import { BrowserNewTabActivityContext, BrowserNewTabToolsContext, type BrowserNewTabActivity, type BrowserNewTabTool } from "../workspace/BrowserNewTab";
import "./ChatPageInspector.css";

/** Open and close length of the docked pane. ChatPageInspector.css animates the width for the same time. */
const MOTION_MS = 220;

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch { return false; }
}

/**
 * CSS animates the panel width. This reports only whether that width is moving: while it is, the native
 * browser stays detached (its bounds are not animated) and reattaches once the pane has settled.
 * The state is adjusted during render, so the first commit after a toggle already reports the motion.
 */
function useInspectorMotion(visible: boolean): boolean {
  const [seen, setSeen] = useState(visible);
  const [motion, setMotion] = useState(() => ({ moving: visible && !prefersReducedMotion(), id: 0 }));
  if (seen !== visible) {
    setSeen(visible);
    setMotion(current => ({ moving: !prefersReducedMotion(), id: current.id + 1 }));
  }
  useEffect(() => {
    if (!motion.moving) return;
    const timer = window.setTimeout(() => setMotion(current => current.id === motion.id
      ? { ...current, moving: false } : current), MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [motion]);
  return motion.moving;
}

function FileDraftMarker({ editorKey }: { editorKey: string }) {
  const { t } = useTranslation();
  const draft = useWorkspaceEditorState(editorKey)?.draft;
  if (!draft || (!draft.saving && draft.text === draft.original)) return null;
  return <span className="ff-right-inspector__dirty" data-inspector-dirty="true" role="status"
    aria-label={t(draft.saving ? "fileTree.saving" : "fileTree.unsaved")}
    title={t(draft.saving ? "fileTree.saving" : "fileTree.unsaved")} />;
}

/** 取路径的最末一段作为标签标题；同时识别 / 与 \ 两种分隔符。 */
function fileBaseName(filePath: string): string {
  const segments = filePath.split(/[\\/]/);
  return segments[segments.length - 1];
}

export type ChatPageInspectorDiffTab = {
  change?: ToolFileChange;
  filePath: string;
  fileIndex: number;
  runId: string;
  id: string;
};

export type ChatPageInspectorFileTab = {
  /** 定位序号：同一个标签重复点击不同行时，靠它触发重新滚动。 */
  lineSeq?: number;
  /** 从消息链接跳转过来时携带的定位行，从 1 开始计数。 */
  line?: number;
  relPath: string;
  id: string;
};

export interface ChatPageInspectorProps {
  sessionId?: string;
  mode?: ConversationMode;
  workspaceBindingKey?: string;
  visible?: boolean;
  refreshRevision?: number | string;
  resultTabs?: WorkspaceRunOutput[];
  /** Which run of the session a result is (1-based), so its tab reads "第 3 次运行结果" even when it is the only one open. */
  runNumberOf?: (output: WorkspaceRunOutput) => number;
  /** Runs whose changed files are open in a panel of their own (tab id `changes:<run output id>`). */
  changesTabs?: WorkspaceRunOutput[];
  onOpenChanges?: (output: WorkspaceRunOutput) => void;
  /** Delegated task whose result the chat asked to reveal inside its run result tab. */
  focusTask?: { taskId: string; seq: number };
  onOpenResultDiff?: (output: WorkspaceRunOutput, file: WorkspaceChangedFile) => void;
  /** 工作区根路径（未绑定时为空，文件树显示引导态） */
  workspaceRoot?: string;
  filesTabOpen: boolean;
  /** The session's produced files, listed in their own tab (opened from the overview's 产出 card). */
  outputFiles?: readonly WorkspaceOutputFile[];
  browserTabOpen?: boolean;
  browserOwnerStatus?: BrowserSessionOwnerStatus;
  browserActivity?: AgentBrowserActivity;
  agentFocusRequest?: string;
  tasksTabOpen?: boolean;
  taskPanel?: ReactNode;
  /** Entry points offered on the browser new-tab page; omit one to hide it. */
  onOpenFilesTab?: () => void;
  onOpenTasksTab?: () => void;
  onOpenOverviewTab?: () => void;
  onOpenPageTab?: () => void;
  onOpenSideChatTab?: () => void;
  onOpenTerminalTab?: () => void;
  pageTabOpen?: boolean;
  sideChatTabOpen?: boolean;
  sideTask?: SideTaskIdentity;
  terminalTabOpen?: boolean;
  overviewOpen?: boolean;
  workspaceOutputs?: readonly WorkspaceRunOutput[];
  onOpenTask?: (output: WorkspaceRunOutput, taskId: string, childRunId: string) => void;
  pendingWorkspaceName?: string;
  onChooseWorkspace?: () => void;
  /** 文件树里点击文件时，会打开或激活对应的预览标签。 */
  onOpenFile: (relPath: string) => void;
  /** 由页面递增来关闭浏览器：走它自己的清理流程（权限撤销、原生页面关闭都会走这里）。 */
  browserCloseRequest?: number;
  onCloseTab: (id: string) => void;
  onTabChange: (id: string) => void;
  activeTabId: string | null;
  /** 计划标签 ID（plan:<会话>），由 ChatPage 统一算出。 */
  planTabId: string;
  planDrawerOpen: boolean;
  activePlan: { content: string; phase: PlanReviewPhase } | null;
  diffTabs: ChatPageInspectorDiffTab[];
  fileTabs: ChatPageInspectorFileTab[];
}

export function ChatPageInspector({
  sessionId,
  mode,
  workspaceBindingKey,
  visible = true,
  refreshRevision,
  resultTabs = [],
  runNumberOf,
  changesTabs = [],
  onOpenChanges,
  focusTask,
  onOpenResultDiff,
  workspaceRoot,
  filesTabOpen,
  outputFiles,
  browserTabOpen = false,
  browserOwnerStatus,
  browserActivity,
  agentFocusRequest,
  tasksTabOpen = false,
  taskPanel,
  onOpenFilesTab,
  onOpenTasksTab,
  onOpenOverviewTab: _onOpenOverviewTab,
  onOpenPageTab,
  onOpenSideChatTab,
  onOpenTerminalTab,
  pageTabOpen = false,
  sideChatTabOpen = false,
  sideTask,
  terminalTabOpen = false,
  overviewOpen: _overviewOpen = false,
  workspaceOutputs = [],
  onOpenTask,
  pendingWorkspaceName,
  onChooseWorkspace,
  browserCloseRequest = 0,
  onOpenFile,
  onCloseTab,
  onTabChange,
  activeTabId,
  planTabId,
  planDrawerOpen,
  activePlan,
  diffTabs,
  fileTabs,
}: ChatPageInspectorProps) {
  const { t } = useTranslation();
  const browserRef = useRef<ManualBrowserTabHandle>(null);
  useEffect(() => {
    if (browserCloseRequest === 0) return;
    if (browserRef.current) browserRef.current.close();
    else onCloseTab("browser");
  }, [browserCloseRequest]); // eslint-disable-line react-hooks/exhaustive-deps
  const moving = useInspectorMotion(visible);
  // Existing Main active-target acknowledgement is shared by the document-bound backends.
  const hostedSessionId = browserOwnerStatus === "ready" ? sessionId : undefined;
  const terminalMode = mode === "work" || mode === "code" ? mode : undefined;
  const terminalSessionId = terminalMode && workspaceBindingKey ? hostedSessionId : undefined;
  const terminalRoot = terminalSessionId ? workspaceRoot : undefined;
  const terminalScope = terminalSessionId && terminalRoot
    ? JSON.stringify([terminalSessionId, terminalMode, workspaceBindingKey, terminalRoot]) : undefined;
  const [terminalIntent, setTerminalIntent] = useState<{ scope: string; claim: () => boolean }>();
  useEffect(() => {
    if (terminalIntent && (!terminalTabOpen || !visible || terminalIntent.scope !== terminalScope)) {
      terminalIntent.claim();
      setTerminalIntent(current => current === terminalIntent ? undefined : current);
    }
  }, [terminalIntent, terminalTabOpen, terminalScope, visible]);
  const newTabTools = useMemo<BrowserNewTabTool[]>(() => [
    ...(onOpenPageTab ? [{ id: "page", label: t("scratchPage.tab"), icon: <FileText size={16} strokeWidth={1.8} />, active: pageTabOpen, onSelect: onOpenPageTab }] : []),
    ...(onOpenSideChatTab ? [{ id: "sidechat", label: t("sideChat.tab"), icon: <MessageSquarePlus size={16} strokeWidth={1.8} />, active: sideChatTabOpen, onSelect: onOpenSideChatTab }] : []),
    ...(onOpenTerminalTab ? [{ id: "terminal", label: t("terminalPanel.tab"), icon: <SquareTerminal size={16} strokeWidth={1.8} />, active: terminalTabOpen, onSelect: () => {
      // Only this explicit selection can create a one-use open intent; restore, visibility
      // changes and late workspace admission do not authorize a shell.
      if (terminalScope && visible) {
        let taken = false;
        setTerminalIntent({ scope: terminalScope, claim: () => {
          if (taken) return false;
          taken = true;
          return true;
        } });
      } else setTerminalIntent(undefined);
      onOpenTerminalTab();
    } }] : []),
    ...(onOpenFilesTab ? [{ id: "files", label: t("fileTree.title"), icon: <FolderTree size={16} strokeWidth={1.8} />, active: filesTabOpen, onSelect: onOpenFilesTab }] : []),
  ], [filesTabOpen, onOpenFilesTab, onOpenPageTab, onOpenSideChatTab, onOpenTerminalTab, pageTabOpen, sideChatTabOpen, t, terminalScope, terminalTabOpen, visible]);

  const newTabActivity = useMemo<BrowserNewTabActivity>(() => {
    const taskItems = workspaceOutputs.flatMap(output =>
      output.tasks.map(task => ({
        id: task.invocationId,
        label: task.description || task.nickname,
        meta: task.nickname,
        status: task.status,
        onSelect: onOpenTask ? () => onOpenTask(output, task.taskId, task.invocationId) : undefined,
      })),
    ).reverse();
    const seenFiles = new Set<string>();
    const changeItems: NonNullable<BrowserNewTabActivity["changes"]>[number][] = [];
    for (let i = workspaceOutputs.length - 1; i >= 0; i--) {
      const output = workspaceOutputs[i]!;
      for (const file of output.files) {
        if (seenFiles.has(file.change.file)) continue;
        seenFiles.add(file.change.file);
        changeItems.push({
          id: `${output.id}:${file.toolId}:${file.change.file}`,
          name: fileBaseName(file.change.file),
          path: file.change.file,
          insertions: file.change.insertions,
          deletions: file.change.deletions,
          onSelect: onOpenResultDiff ? () => onOpenResultDiff(output, file) : undefined,
        });
      }
    }
    return {
      tasks: taskItems,
      changes: changeItems,
      onViewAllTasks: onOpenTasksTab,
    };
  }, [onOpenResultDiff, onOpenTask, onOpenTasksTab, workspaceOutputs]);
  const tabs: InspectorTab[] = [];

  if (pageTabOpen) {
    tabs.push({ id: "page", kind: "page", label: t("scratchPage.tab"), content: <ScratchPagePanel sessionId={sessionId} /> });
  }
  if (sideChatTabOpen) {
    tabs.push({ id: "sidechat", kind: "sidechat", label: t(sideTask ? "sideChat.child" : "sideChat.tab"), content: <SideChatPanel workspaceBindingKey={workspaceBindingKey} task={sideTask} onBackToChat={onOpenSideChatTab} key={JSON.stringify([sessionId, mode])} sessionId={hostedSessionId} hasMainSession={!!sessionId} mainSessionPending={browserOwnerStatus === "pending"} /> });
  }
  if (terminalTabOpen) {
    tabs.push({
      id: "terminal",
      kind: "terminal",
      label: t("terminalPanel.tab"),
      content: <TerminalWorkspacePanel key={JSON.stringify([sessionId, mode, workspaceBindingKey])} sessionId={terminalSessionId} workspaceRoot={terminalRoot} mode={terminalMode}
        claimOpen={visible && terminalIntent?.scope === terminalScope ? terminalIntent?.claim : undefined} />,
    });
  }

  if (tasksTabOpen) {
    tabs.push({ id: "tasks", kind: "tasks", label: t("workspace.tasks"), content: taskPanel });
  }
  const changedFileItems = useMemo<FileTreeChangedItem[]>(() => {
    if (!workspaceRoot) return [];
    const seen = new Set<string>();
    const items: FileTreeChangedItem[] = [];
    for (let i = workspaceOutputs.length - 1; i >= 0; i--) {
      const output = workspaceOutputs[i]!;
      for (const file of output.files) {
        const rel = workspaceRelativePath(file.change.file, workspaceRoot);
        if (!rel || seen.has(rel)) continue;
        seen.add(rel);
        items.push({ relPath: rel, runId: output.runId, change: file.change });
      }
    }
    return items;
  }, [workspaceOutputs, workspaceRoot]);
  const changedByRelPath = useMemo(() => new Map(changedFileItems.map(item => [item.relPath, item])), [changedFileItems]);

  if (filesTabOpen) {
    tabs.push({
      id: "files",
      kind: "files",
      label: t("fileTree.title"),
      content: (
        sessionId && workspaceRoot ? <FileTreePanel
          sessionId={sessionId}
          workspaceRoot={workspaceRoot}
          refreshRevision={refreshRevision}
          onOpenFile={onOpenFile}
          onChooseWorkspace={onChooseWorkspace}
          changedFiles={changedFileItems}
          inlinePreview
        /> : pendingWorkspaceName ? <div className="ff-workspace-empty">
          <p>{t("workspace.pendingFiles", { name: pendingWorkspaceName })}</p>
          {onChooseWorkspace && <button type="button" className="ff-btn ff-btn--secondary ff-btn--sm" data-workspace-choose="true"
            onClick={onChooseWorkspace}>{t("workspace.chooseFolder")}</button>}
        </div> : <FileTreeUnboundState onChooseWorkspace={onChooseWorkspace} />
      ),
    });
  }
  if (outputFiles) {
    tabs.push({ id: "outputs", kind: "outputs", label: t("sessionOverview.outputs"),
      content: <WorkspaceOutputFiles files={outputFiles} workspaceRoot={workspaceRoot} onOpenFile={onOpenFile}
        onOpenDiff={(result, file) => onOpenResultDiff?.(result, file)} /> });
  }
  for (const tab of fileTabs) {
    const preview = sessionId
      ? <FilePreviewContent sessionId={sessionId} workspaceRoot={workspaceRoot} relPath={tab.relPath} refreshRevision={refreshRevision} scrollToLine={tab.line} lineSeq={tab.lineSeq} diffChange={changedByRelPath.get(tab.relPath)} />
      : null;
    tabs.push({
      kind: "file",
      title: tab.relPath,
      label: fileBaseName(tab.relPath),
      status: sessionId ? <FileDraftMarker editorKey={workspaceEditorKey(sessionId, workspaceRoot, tab.relPath)} /> : undefined,
      content: preview,
      id: tab.id,
    });
  }
  for (const tab of diffTabs) {
    tabs.push({
      id: tab.id,
      label: tab.filePath ? fileBaseName(tab.filePath) : "Diff",
      title: `Diff · ${tab.filePath}`,
      kind: "diff",
      content: tab.change ? <WorkspaceChangeDiff change={tab.change} runId={tab.runId} workspaceRoot={workspaceRoot} /> : <ReviewDiffContent runId={tab.runId} fileIndex={tab.fileIndex} />,
    });
  }
  for (const [index, output] of resultTabs.entries()) {
    if (output.sessionId !== sessionId) continue;
    // A run with a single delegated task is named after that task, like a file tab.
    const label = output.tasks.length === 1 && output.tasks[0].description.trim()
      ? output.tasks[0].description.trim().slice(0, 24) : t("workspace.runResult", { index: runNumberOf?.(output) ?? index + 1 });
    tabs.push({ id: output.id, kind: "result", label, title: output.tasks.length === 1 ? output.tasks[0].description : undefined,
      content: <WorkspaceRunResults output={output} workspaceRoot={workspaceRoot} focusTask={focusTask} onOpenFile={onOpenFile}
        onOpenDiff={(result, file) => onOpenResultDiff?.(result, file)} onOpenChanges={onOpenChanges} /> });
  }
  for (const output of changesTabs) {
    if (output.sessionId !== sessionId) continue;
    tabs.push({ id: changesTabId(output.id), kind: "changes", label: `${t("workspace.changedFiles")} ${output.files.length}`,
      content: <WorkspaceChangedFiles output={output} workspaceRoot={workspaceRoot} onOpenFile={onOpenFile}
        onOpenDiff={(result, file) => onOpenResultDiff?.(result, file)} /> });
  }
  if (activePlan && planDrawerOpen) {
    tabs.push({
      id: planTabId,
      kind: "plan",
      label: planTabLabel(activePlan.phase),
      dotClass: planTabDotClass(activePlan.phase),
      content: <PlanContent content={activePlan.content} phase={activePlan.phase} />,
    });
  }
  if (browserTabOpen) {
    // The browser is appended last, so it is the only inspector tab exactly when nothing else was added.
    const soleTab = tabs.length === 0;
    tabs.push({
      id: "browser",
      kind: "browser",
      label: t("browserWorkspace.title"),
      content: <BrowserNewTabToolsContext.Provider value={newTabTools}>
        <BrowserNewTabActivityContext.Provider value={newTabActivity}>
        <BrowserWorkspaceTabs ref={browserRef} sessionId={sessionId} ownerStatus={browserOwnerStatus} paneClose={soleTab}
          browserActivity={browserActivity} agentFocusRequest={agentFocusRequest}
          // Tiled panels are all on screen at once: the page stays attached while the panel is shown, whichever panel has focus.
          // A panel hidden by another one's enlarge has no size, and the browser detaches its page for that on its own.
          active={visible && !moving}
          onClose={() => onCloseTab("browser")} />
        </BrowserNewTabActivityContext.Provider>
      </BrowserNewTabToolsContext.Provider>,
    });
  }
  if (tabs.length === 0) return null;

  const browserOnly = tabs.length === 1 && tabs[0].id === "browser";
  return (
    <div className={`ff-chat-inspector${browserOnly ? " is-browser-only" : ""}${visible ? "" : " is-closed"}`}
      data-dock-motion={moving || undefined} inert={!visible || undefined}>
      <RightInspector
        tabs={tabs}
        visible={visible}
        activeTabId={activeTabId}
        onTabChange={onTabChange}
        onCloseTab={id => {
          if (id === "browser" && browserRef.current) { onTabChange(id); browserRef.current.close(); return; }
          const file = fileTabs.find(tab => tab.id === id);
          if (file && sessionId && !requestWorkspaceEditorClose(workspaceEditorKey(sessionId, workspaceRoot, file.relPath), () => onCloseTab(id))) {
            onTabChange(id);
            return;
          }
          onCloseTab(id);
        }}
      />
    </div>
  );
}
