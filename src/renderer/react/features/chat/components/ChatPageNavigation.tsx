import { resolveAsset } from "../../../../../shared/renderer-base";
import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "../../../i18n";
import type { ProjectTaskIntent } from "../pages/new-task-state";
import type { ChatSessionMeta, ConversationMode } from "../../../../../shared/chat-types";
import { ModeMenu } from "../../../components/ui/ModeMenu";
import { NavigationArrows } from "../../../components/ui/NavigationArrows";
import { SidebarToggle } from "../../../components/ui/SidebarToggle";
import { WindowControls } from "../../../components/ui/WindowControls";
import { AppUpdateEntry } from "./AppUpdateEntry";
import { ConversationSidebar } from "./ConversationSidebar";
import { SidebarSearchDialog } from "./SidebarSearchDialog";
import { SidebarNavActions } from "./SidebarNavActions";
import { SidebarUserRow } from "./SidebarUserRow";
import { ModelConnectionIndicator } from "./ModelConnectionIndicator";
import { useSidebarWidth } from "../pages/useSidebarWidth";
import { useSidebarFold } from "./use-sidebar-fold";
import { reportChatPerfRender } from "./chat-perf-probe";

export type ChatPagePanel = "tool" | "skill" | "model" | "plugin" | "scheduled";

export interface ChatPageNavigationProps {
  collapsed: boolean;
  activePanel: ChatPagePanel | null;
  mode: ConversationMode;
  sessions: ChatSessionMeta[];
  sessionListStatus: "loading" | "error" | "ready";
  activeSessionId?: string;
  activeModelProfileId?: string;
  onToggleCollapsed: () => void;
  onModeChange: (mode: string) => void;
  onNewTask: () => void;
  /** Start a new conversation inside the given project folder. */
  onNewProjectTask?: (workspaceRoot: string, displayName?: string, intent?: ProjectTaskIntent) => void;
  /** 仅 Chat 模式显示；缺省则不渲染入口。 */
  onNewTemporaryChat?: () => void;
  /** Sessions with a run in flight, shown with a spinner in the list. */
  runningSessionIds?: readonly string[];
  /** Sessions waiting on the user (approval, question or plan review). */
  needsInputSessionIds?: readonly string[];
  onTogglePanel: (panel: ChatPagePanel) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenProject: (workspaceRoot: string) => void;
  onRenameSession: (sessionId: string, newTitle: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onTogglePinSession: (sessionId: string, pinned: boolean) => void;
  onExportSession: (sessionId: string) => void;
  onMinimize: () => void;
  onMaximize: () => void;
  onCloseWindow: () => void;
  onOpenSettings: () => void;
  onOpenApiSettings?: () => void;
  /** Receives the element a full-page feature portals its own sidebar into (shown instead of the conversations while a panel is open). */
  onPanelSlot?: (element: HTMLElement | null) => void;
  /** Back / forward through visited conversations and panels; the arrows are left out when absent. */
  navHistory?: { canBack: boolean; canForward: boolean; onBack: () => void; onForward: () => void };
}

// 阶段 1A：memo 隔离——ChatPage 流式重渲染时，只要 props 引用稳定（sessions/回调由父级保证），
// 导航子树（含内嵌的 ConversationSidebar）整体跳过执行，流式期间执行次数应为 0（探针验收）。
export const ChatPageNavigation = React.memo(function ChatPageNavigation({
  collapsed,
  activePanel,
  mode,
  sessions,
  sessionListStatus,
  activeSessionId,
  activeModelProfileId,
  onToggleCollapsed,
  onModeChange,
  onNewTask,
  onNewProjectTask,
  onNewTemporaryChat,
  runningSessionIds,
  needsInputSessionIds,
  onTogglePanel,
  onSelectSession,
  onOpenProject,
  onRenameSession,
  onDeleteSession,
  onTogglePinSession,
  onExportSession,
  onMinimize,
  onMaximize,
  onCloseWindow,
  onOpenSettings,
  onOpenApiSettings,
  onPanelSlot,
  navHistory,
}: ChatPageNavigationProps) {
  // 性能探针：perf harness 注册后统计导航子树执行次数（阶段 1A 验收：流式期间应为 0）
  reportChatPerfRender("navigationRenders");
  const sidebar = useSidebarWidth(collapsed);
  // Docked until it has slid out of the row; see useSidebarFold.
  const fold = useSidebarFold(collapsed);
  const floating = fold === "floating";
  const folding = fold === "closing" || fold === "opening";
  const { t } = useTranslation();
  // The thin strip along the left window edge is what brings the folded sidebar back on hover.
  const edgeRef = useRef<HTMLElement>(null);
  const contextRef = useRef<HTMLElement>(null);
  const [peeking, setPeeking] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const pointerWithin = useRef(false);
  const keyboardInteraction = useRef(false);
  const owns = (target: EventTarget | null) => target instanceof Node &&
    Boolean(edgeRef.current?.contains(target) || contextRef.current?.contains(target));
  const holdFocus = () => owns(document.activeElement) &&
    (keyboardInteraction.current || Boolean(document.activeElement?.closest('[role="menu"], .ant-popover')));
  const enter = () => { pointerWithin.current = true; if (collapsed) setPeeking(true); };
  const leave = (event: React.PointerEvent) => {
    if (owns(event.relatedTarget)) return;
    pointerWithin.current = false;
    if (!sidebar.isResizing && !holdFocus()) setPeeking(false);
  };
  useEffect(() => { setPeeking(false); }, [collapsed]);
  useEffect(() => {
    const focus = (event: FocusEvent) => {
      if (collapsed && owns(event.target)) setPeeking(true);
      else if (!pointerWithin.current) setPeeking(false);
    };
    const pointerDown = () => { keyboardInteraction.current = false; };
    const pointerMove = (event: globalThis.PointerEvent) => {
      if (owns(event.target)) return;
      pointerWithin.current = false;
      if (!sidebar.isResizing && !holdFocus()) setPeeking(false);
    };
    const shortcut = (event: KeyboardEvent) => {
      keyboardInteraction.current = true;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "s" && !event.repeat) {
        event.preventDefault(); onToggleCollapsed();
      } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault(); setSearchOpen(true);
      }
    };
    const blur = () => { pointerWithin.current = false; setPeeking(false); };
    document.addEventListener("focusin", focus);
    document.addEventListener("pointerdown", pointerDown);
    document.addEventListener("pointermove", pointerMove);
    window.addEventListener("keydown", shortcut);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("focusin", focus);
      document.removeEventListener("pointerdown", pointerDown);
      document.removeEventListener("pointermove", pointerMove);
      window.removeEventListener("keydown", shortcut);
      window.removeEventListener("blur", blur);
    };
  }, [collapsed, onToggleCollapsed, sidebar.isResizing]);
  useEffect(() => {
    if (!sidebar.isResizing && !pointerWithin.current && !holdFocus()) setPeeking(false);
  }, [sidebar.isResizing]);
  const hidden = collapsed && !peeking && !sidebar.isResizing;
  const resizeHandle = <div className={`ff-sidebar-resizer ${sidebar.isResizing ? "is-resizing" : ""}`} role="separator" tabIndex={0}
        aria-label={t("workspace.resizeSidebar")} aria-orientation="vertical"
        aria-controls="firefly-context-sidebar" aria-valuemin={sidebar.min}
        aria-valuemax={sidebar.max} aria-valuenow={sidebar.width}
        onPointerDown={sidebar.beginResize}
        onKeyDown={(event) => {
          const delta = event.key === "Home" ? sidebar.min - sidebar.width
            : event.key === "End" ? sidebar.max - sidebar.width
              : event.key === "ArrowRight" ? 16 : event.key === "ArrowLeft" ? -16 : null;
          if (delta === null) return;
          event.preventDefault();
          sidebar.resizeBy(delta);
        }} />;

  const dockedWidth = !collapsed && !sidebar.overlay;

  return (
    <>
      <header className="ff-page-titlebar">
        <div className="ff-page-toggle" style={dockedWidth ? { width: sidebar.width } : undefined}>
          <SidebarToggle collapsed={collapsed} onToggle={onToggleCollapsed} />
          {navHistory && <NavigationArrows canBack={navHistory.canBack} canForward={navHistory.canForward} onBack={navHistory.onBack} onForward={navHistory.onForward} />}
          <div className="ff-page-toggle__mode">
            <ModeMenu variant={dockedWidth ? "sidebar" : "compact"} value={mode} onChange={onModeChange} />
          </div>
          <div className="ff-page-role">
            <img className="ff-page-role-avatar" src={resolveAsset("avatars/firefly-avatar.png")} alt="Firefly" draggable={false} />
            <ModelConnectionIndicator activeProfileId={activeModelProfileId} onOpenSettings={onOpenApiSettings ?? onOpenSettings} />
          </div>
        </div>
        <div className="ff-page-windows">
          <WindowControls onMinimize={onMinimize} onMaximize={onMaximize} onClose={onCloseWindow} />
        </div>
      </header>
      {collapsed && <nav ref={edgeRef} onPointerEnter={enter} onPointerLeave={leave} className="ff-page-edge" aria-label={t("ui.navigation")} />}
      <aside ref={contextRef} onPointerEnter={enter} onPointerLeave={leave} id="firefly-context-sidebar" className={`ff-page-sidebar ${floating ? "is-floating" : ""} ${folding ? "is-folding" : ""} ${peeking ? "is-peeking" : ""}`} style={{ width: sidebar.width, ...(folding ? { marginRight: -sidebar.width } : null) }} inert={hidden} aria-hidden={hidden} aria-label={t("ui.contextSidebar")}>
        {collapsed && <span className="ff-sidebar-hover-corridor" aria-hidden="true" />}
        <SidebarNavActions
          mode={mode}
          activePanel={activePanel}
          onNewTask={onNewTask}
          onNewTemporaryChat={onNewTemporaryChat}
          onOpenSearch={() => setSearchOpen(true)}
          onTogglePanel={onTogglePanel}
        />
        {/* A feature page owns the list area while it is open; the conversations stay mounted underneath so coming back is instant. */}
        <div className="ff-page-panelnav" ref={onPanelSlot} hidden={!activePanel} />
        <div className="ff-page-conversational" hidden={!!activePanel}>
          <div className="ff-page-conversations">
            <ConversationSidebar
              mode={mode}
              sessions={sessions}
              listStatus={sessionListStatus}
              activeSessionId={activeSessionId}
              runningSessionIds={runningSessionIds}
              needsInputSessionIds={needsInputSessionIds}
              onSelect={onSelectSession}
              onOpenProject={onOpenProject}
              onNewProjectTask={onNewProjectTask}
              onRename={onRenameSession}
              onDelete={onDeleteSession}
              onTogglePin={onTogglePinSession}
              onExport={onExportSession}
            />
          </div>
        </div>
        <AppUpdateEntry />
        <SidebarUserRow onOpenSettings={onOpenSettings} />
        {sidebar.overlay && !hidden && resizeHandle}
      </aside>
      {!sidebar.overlay && resizeHandle}
      <SidebarSearchDialog open={searchOpen} sessions={sessions} activeSessionId={activeSessionId}
        onClose={() => setSearchOpen(false)} onSelect={onSelectSession} />
    </>
  );
});
