import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { BrowserReply, BrowserWorkspaceStateDto } from "../../../../../shared/manual-browser";
import { Globe, Plus, X } from "lucide-react";
import { useTranslation } from "../../../i18n";
import { RUN_AVATAR_URLS } from "../../../run-avatar";
import { ManualBrowserTab, type ManualBrowserTabHandle } from "./ManualBrowserTab";
import type { AgentBrowserActivity } from "./agent-browser-activity";
import "./BrowserWorkspaceTabs.css";

/** A closed tab collapses for this long before Main is asked to remove it. Matches the CSS exit time. */
const TAB_EXIT_MS = 150;

export type BrowserSessionOwnerStatus = "pending" | "ready" | "unavailable";

/** Window tabs stay mounted when conversation or inspector selection changes.
 * Main supplies every workspace/tab ID and owns the cap and native attachment.
 * `paneClose` adds the pane's own close control, used when the browser is the only inspector tab. */
export function BrowserWorkspaceTabs({ sessionId, ownerStatus = "ready", active = true, onClose, paneClose = false, ref, browserActivity, agentFocusRequest }: {
  sessionId?: string;
  ownerStatus?: BrowserSessionOwnerStatus;
  active?: boolean;
  onClose(): void;
  paneClose?: boolean;
  ref?: Ref<ManualBrowserTabHandle>;
  browserActivity?: AgentBrowserActivity;
  agentFocusRequest?: string;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<BrowserWorkspaceStateDto | null>(null);
  const [error, setError] = useState<string | null>(null), [pending, setPending] = useState(false);
  // Keep the selected tab while the visible conversation waits for Main; don't read the outgoing owner's browser.
  const boundSessionId = ownerStatus === "ready" ? sessionId : undefined;
  const scopedActivity = boundSessionId && browserActivity?.sessionId === boundSessionId ? browserActivity : undefined;
  const focusRequest = scopedActivity?.runId === agentFocusRequest ? agentFocusRequest : undefined;
  const [exiting, setExiting] = useState<string | null>(null);
  const current = useRef<BrowserWorkspaceStateDto | null>(null), busy = useRef(false);
  const cleanupFailed = useRef(false);
  const failedTabs = useRef(new Set<string>());
  const hasCleanupFailure = () => cleanupFailed.current || failedTabs.current.size > 0;
  function noteError(code: string | null, closingTab?: string) {
    if (code === "cleanup_failed") {
      if (closingTab) failedTabs.current.add(closingTab);
      else {
        cleanupFailed.current = true;
        for (const tab of current.current?.tabs ?? []) failedTabs.current.add(tab.tabId);
      }
      setError(code);
    } else if (!hasCleanupFailure()) setError(code);
  }
  const scopeRef = useRef<object | null>(null);
  const api = typeof window === "undefined" ? undefined : window.manualBrowserWorkspace;
  function adopt(next: BrowserWorkspaceStateDto) { current.current = next; setState(next); }
  const readGeneration = useRef(0);
  function refreshTabs() {
    const scope = scopeRef.current;
    if (!api || !scope) return;
    const generation = ++readGeneration.current;
    void api.getTabs().then(reply => {
      if (scopeRef.current !== scope || readGeneration.current !== generation) return;
      if (reply.ok) { adopt(reply.value); noteError(null); } else noteError(reply.code);
    }).catch(() => { if (scopeRef.current === scope && readGeneration.current === generation) noteError("network_unavailable"); });
  }
  useEffect(() => {
    const scope = {}; scopeRef.current = scope;
    const offEntry=api?.onTaskEntryChanged?.(refreshTabs);
    const off = api?.onChanged(page => {
      const value = current.current;
      if (scopeRef.current !== scope || !value || page.workspaceId !== value.workspaceId) return;
      const found = value.tabs.find(tab => tab.tabId === page.tabId);
      if (!found || (found.page && found.page.browserId === page.browserId && found.page.requestId > page.requestId)) return;
      adopt({ ...value, tabs: value.tabs.map(tab => tab === found ? { ...tab, page } : tab) });
    });
    refreshTabs();
    if (!api) noteError("network_unavailable");
    return () => { offEntry?.(); off?.(); if (scopeRef.current === scope) scopeRef.current = null; };
  }, [api]);
  useEffect(() => {
    const value = current.current;
    if (!api || !focusRequest || !value?.agentTabId || value.activeTabId === value.agentTabId) return;
    void mutate(() => api.selectTab(value.agentTabId!));
  }, [api, focusRequest]);
  /** Resolves with the adopted state, or null when nothing changed (refused, superseded or failed). */
  async function mutate(action: () => Promise<BrowserReply<BrowserWorkspaceStateDto>>, closingTab?: string): Promise<BrowserWorkspaceStateDto | null> {
    if (busy.current || !scopeRef.current) return null;
    const scope = scopeRef.current; busy.current = true; setPending(true);
    try {
      const reply = await action(); if (scopeRef.current !== scope) return null;
      if (reply.ok) { adopt(reply.value); noteError(null); return reply.value; }
      noteError(reply.code, closingTab);
    } catch { if (scopeRef.current === scope) noteError("network_unavailable"); }
    finally { busy.current = false; if (scopeRef.current === scope) setPending(false); }
    return null;
  }
  async function close(): Promise<boolean> {
    if (hasCleanupFailure()) return false;
    if (!api) { if (current.current) return false; onClose(); return true; }
    if (!current.current) { onClose(); return true; }
    if (busy.current || !scopeRef.current) return false;
    const scope = scopeRef.current;
    busy.current = true; setPending(true);
    try {
      const reply = await api.revokePermission(current.current.workspaceId);
      if (scopeRef.current !== scope) return false;
      if (!reply.ok) { noteError(reply.code); return false; }
      adopt({ ...current.current, activeTabId: null, agentTabId: null, tabs: [] });
      onClose(); return true;
    } catch { if (scopeRef.current === scope) noteError("cleanup_failed"); return false; }
    finally { busy.current = false; if (scopeRef.current) setPending(false); }
  }
  /** Closing plays the tab's exit first and only then asks Main. A refused close brings the tab back.
   * Closing the last tab closes the browser pane too, so no empty pane is left holding the width. */
  function closeTab(tabId: string) {
    const target = api;
    if (!target || exiting || failedTabs.current.has(tabId)) return;
    setExiting(tabId);
    window.setTimeout(() => {
      if (failedTabs.current.has(tabId)) { setExiting(now => now === tabId ? null : now); return; }
      void mutate(() => target.closeTab(tabId), tabId)
        .then(next => { if (next && next.tabs.length === 0) return close(); })
        .finally(() => setExiting(now => now === tabId ? null : now));
    }, TAB_EXIT_MS);
  }
  useImperativeHandle(ref, () => ({ close }));
  const ownerNotice = sessionId && ownerStatus !== "ready"
    ? <p className="ff-browser-workspace__state" role={ownerStatus === "unavailable" ? "alert" : "status"}>
        {t(ownerStatus === "unavailable" ? "browserWorkspace.stateUnavailable" : "browserWorkspace.checking")}
      </p> : null;
  return <div className="ff-browser-window">
    <div className="ff-browser-window__strip">
      <div className="ff-browser-window__tabs" role="tablist" aria-label={t("browserWorkspace.tabs")}>
        {state?.tabs.map((tab, index) => {
          const isAgentTab = !!state.agentTabId && state.agentTabId === tab.tabId;
          return <div className={`ff-browser-window__tab${exiting === tab.tabId ? " is-closing" : ""}${isAgentTab ? " ff-browser-window__tab--agent-active" : ""}`} key={tab.tabId} data-agent-controlled={isAgentTab ? "true" : undefined}>
            <button type="button" role="tab" aria-selected={state.activeTabId === tab.tabId} disabled={pending} data-browser-select-tab={tab.tabId}
              title={tab.page?.url || undefined} onClick={() => api && void mutate(() => api.selectTab(tab.tabId))}>
              {isAgentTab ? <img className="ff-browser-window__tab-avatar" src={RUN_AVATAR_URLS.working} alt="" aria-hidden="true" draggable={false} /> : <Globe size={14} aria-hidden="true" />}
              <span className="ff-browser-window__tab-title">{tab.page?.url ? new URL(tab.page.url).hostname : index === 0 && state.tabs.length === 1 ? t("browserWorkspace.newTabTitle") : `${t("browserWorkspace.newTabTitle")} ${index + 1}`}</span>
            </button>
            <button type="button" aria-label={t("browserWorkspace.closeTab")} disabled={pending || exiting !== null || failedTabs.current.has(tab.tabId)} data-browser-close-tab={tab.tabId}
              onClick={() => closeTab(tab.tabId)}><X size={13} aria-hidden="true" /></button>
          </div>;
        })}
      </div>
      <button type="button" aria-label={t("browserWorkspace.newTab")} title={t("browserWorkspace.newTab")} data-browser-new-tab disabled={pending || !api || !state || state.tabs.length >= 8}
        onClick={() => api && void mutate(() => api.newTab())}><Plus size={15} aria-hidden="true" /></button>
      {paneClose && <button type="button" aria-label={t("browserWorkspace.closePanel")} title={t("browserWorkspace.closePanel")} data-browser-close-pane disabled={pending || hasCleanupFailure()}
        onClick={() => void close()}><X size={15} aria-hidden="true" /></button>}
    </div>
    {!api && ownerNotice}
    {error && <p className="ff-browser-window__alert" role="alert">{t(error === "tab_limit" ? "browserWorkspace.tabLimit" : error === "cleanup_failed" ? "browserWorkspace.cleanupFailed" : "browserWorkspace.stateUnavailable")}</p>}
    {api && state?.tabs.map(tab => {
      const isAgentTab = !!state.agentTabId && state.agentTabId === tab.tabId;
      return <div key={tab.tabId} hidden={state.activeTabId !== tab.tabId} className="ff-browser-window__page">
        <ManualBrowserTab workspaceId={state.workspaceId} tabId={tab.tabId} active={active && state.activeTabId === tab.tabId}
          isAgentTab={isAgentTab} onAgentControlChanged={refreshTabs}
          taskEntry={active && boundSessionId && state.activeTabId === tab.tabId && state.taskEntry?.sessionId === boundSessionId && state.taskEntry.runId === focusRequest ? state.taskEntry : undefined}
          onTaskEntry={api.respondTaskEntry ? (id,allow)=>{void api.respondTaskEntry!(id,tab.tabId,allow).then(refreshTabs,refreshTabs);} : undefined}
          isTabRemoved={() => current.current?.workspaceId === state.workspaceId && !current.current.tabs.some(item => item.tabId === tab.tabId)}
          onClose={() => closeTab(tab.tabId)} />
      </div>;
    })}
  </div>;
}
