import { useEffect, useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { Bot, ChevronDown, CircleAlert, Globe, Hand, Info, ShieldAlert, ShieldCheck } from "lucide-react";
import { type BrowserTaskEntryDto, type BrowserPermissionScope, type BrowserOwnedPageDto, type BrowserOwnedPermissionDto, type ManualBrowserApi, type BrowserReply, type ManualBrowserCommand } from "../../../../../shared/manual-browser";
import { MANUAL_SEARCH_ENGINES, type ManualSearchEngine, type ManualSearchChoice, manualBrowserTarget, parseLocalAuthority, resolveAddressInput } from "../../../../../shared/local-network-target";
import { useTranslation } from "../../../i18n";
import { Button } from "../../../components/ui/Button";
import { RUN_AVATAR_URLS } from "../../../run-avatar";
import { BrowserWorkspacePanel, type BrowserWorkspaceLabels } from "./BrowserWorkspacePanel";
import { BrowserNewTab, rememberVisitedSite } from "./BrowserNewTab";
import { ManualSearchTemplateField } from "./ManualSearchTemplateField";
import { readManualSearchEngine, rememberManualSearchEngine } from "./manual-search-preference";
import { useBrowserChrome } from "./useBrowserChrome";
import { createBrowserPageState, type BrowserPageState } from "./browser-page-state";

type ViewApi = Omit<ManualBrowserApi, "getPermission" | "requestPermission" | "revokePermission" | "execute" | "onChanged"> & {
  getPermission(): Promise<BrowserReply<BrowserOwnedPermissionDto>>;
  requestPermission(scope: BrowserPermissionScope): Promise<BrowserReply<BrowserOwnedPermissionDto>>;
  revokePermission(identity?: string): Promise<BrowserReply<BrowserOwnedPermissionDto>>;
  execute(command: ManualBrowserCommand): Promise<BrowserReply<BrowserOwnedPageDto | null>>;
  onChanged(listener: (page: BrowserOwnedPageDto) => void): () => void;
};
function belongs(scope: Scope, dto: BrowserOwnedPageDto | BrowserOwnedPermissionDto) {
  return scope.workspaceId ? dto.conversationId === null && dto.workspaceId === scope.workspaceId && dto.tabId === scope.tabId
    : !!scope.sessionId && dto.conversationId === scope.sessionId;
}
function emptyPage(sessionId?: string, workspaceId?: string, tabId?: string): BrowserPageState {
  return workspaceId ? { ...createBrowserPageState(null, ""), workspaceId, tabId } : createBrowserPageState(sessionId ?? "", "");
}
interface Scope {
  sessionId?: string; workspaceId?: string; tabId?: string; ownerKey?: string; api?: ViewApi; disposed: boolean; closed: boolean; opening: boolean;
  commandRevision: number; permissionRevision: number; preserveAddress: boolean; permissionBusy: boolean; permission: BrowserOwnedPermissionDto | null;
  addressDirty: boolean; addressRevision: number; commandPending: boolean; agentTogglePending: boolean; closing: boolean; cleaned: boolean; cleanupFailed: boolean;
  refresh(): void;
  page: BrowserOwnedPageDto | null; accept(page: BrowserOwnedPageDto): void;
  acceptPermission(permission: BrowserOwnedPermissionDto): void;
}
export interface ManualBrowserTabHandle { close(): Promise<boolean> }

/** Main owns the active conversation, permission decisions and guest. DTOs are presentation only. */
export function ManualBrowserTab({ sessionId, workspaceId, tabId, active = true, isAgentTab, onAgentControlChanged, taskEntry, onTaskEntry, isTabRemoved, testFixtureApi, onClose, ref }: { /** Historical safety fixtures only; never a product bridge. */ testFixtureApi?: ManualBrowserApi; sessionId?: string; workspaceId?: string; tabId?: string; active?: boolean; isAgentTab?: boolean; onAgentControlChanged?: () => void; taskEntry?: BrowserTaskEntryDto; onTaskEntry?(id: string, allow: boolean): void; isTabRemoved?(): boolean; onClose(): void; ref?: Ref<ManualBrowserTabHandle> }) {
  const ownerSessionId = workspaceId ? undefined : sessionId;
  const ownerKey = workspaceId && tabId ? workspaceId : ownerSessionId;
  const { t } = useTranslation();
  const [address, setAddress] = useState("");
  const [pendingSearch, setPendingSearch] = useState<string | null>(null);
  const [agentSites, setAgentSites] = useState(""), [agentResources, setAgentResources] = useState("");
  const [commandPending, setCommandPending] = useState(false), [closing, setClosing] = useState(false);
  const [stateFailure, setStateFailure] = useState(false), [stateBusy, setStateBusy] = useState(false);
  const [available, setAvailable] = useState(false), [checked, setChecked] = useState(false);
  const [permission, setPermission] = useState<BrowserOwnedPermissionDto | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [page, setPage] = useState<BrowserPageState>(() => emptyPage(ownerSessionId, workspaceId, tabId));
  const [selectedResources, setSelectedResources] = useState<{ browserId: string; requestId: number; hosts: string[] }>({ browserId: "", requestId: 0, hosts: [] });
  const [scopeReloaded, setScopeReloaded] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [pausedByUser, setPausedByUser] = useState(false);
  const [agentControlled, setAgentControlled] = useState(false);
  const [agentTogglePending, setAgentTogglePending] = useState(false);
  const [takeoverConfirmOpen, setTakeoverConfirmOpen] = useState(false);
  const [confirmSnapshot, setConfirmSnapshot] = useState<string | null>(null);
  const [agentBlockedReason, setAgentBlockedReason] = useState<"observe_required" | null>(null);
  const prevIsAgentTab = useRef<boolean | undefined>(isAgentTab);
  const takeoverTriggerRef = useRef<HTMLButtonElement>(null);
  const takeoverConfirmRef = useRef<HTMLDivElement>(null);
  // Which parts of the consent panel are unfolded; the scope details follow the grant until the user toggles them.
  const [unfolded, setUnfolded] = useState<{ details?: boolean; agentSites?: boolean; agentScope?: boolean }>({});
  const detailsId = useId();
  const grantedNow = permission?.status === "granted";
  useEffect(() => { setUnfolded(value => value.details === undefined ? value : { ...value, details: undefined }); }, [grantedNow]);
  const viewport = useRef<HTMLDivElement>(null), scopeRef = useRef<Scope | null>(null);
  const relayout = useRef<(() => void) | undefined>(undefined);
  // Window tabs on ordinary browsing get the tools (menu, find, downloads, settings). The native page stays detached while one covers it.
  const chrome = useBrowserChrome({ tabId: workspaceId && tabId ? tabId : undefined,
    enabled: active && permission?.status === "granted" && permission.scope.mode === "manual" && permission.scope.web === true,
    pageLoaded: !!page.url && !page.closed, navigate: url => { setAddress(url); navigate(url); },
    reload: () => { const id = scopeRef.current?.page?.browserId; if (id) void command({ kind: "history", browserId: id, action: "reload" }); } });
  const pendingEntry=active && taskEntry?.tabId===tabId && onTaskEntry ? taskEntry : undefined;
  const overlayOpen = chrome.overlayOpen || takeoverConfirmOpen || pendingSearch !== null;
  useEffect(() => { if (!active) setPendingSearch(null); }, [active]);
  useEffect(() => {
    const workspace = window.manualBrowserWorkspace;
    const api: ViewApi | undefined = workspaceId && tabId ? workspace && {
      getAvailability: () => workspace.getAvailability(), getPermission: () => workspace.getPermission(tabId),
      requestPermission: proposal => workspace.requestPermission(proposal, tabId),
      revokePermission: () => workspace.revokePermission(workspaceId, tabId),
      execute: input => workspace.execute(input, tabId), onChanged: callback => workspace.onChanged(callback),
    } : import.meta.env.MODE === "test" ? testFixtureApi : undefined;
    const scope: Scope = {
      sessionId: ownerSessionId, workspaceId, tabId, ownerKey, api, disposed: false, closed: false, opening: false, commandRevision: 0, permissionRevision: 0, preserveAddress: false, permissionBusy: false, permission: null, page: null,
      addressDirty: false, addressRevision: 0, commandPending: false, agentTogglePending: false, closing: false, cleaned: false, cleanupFailed: false, refresh() {},
      acceptPermission(dto) {
        if (scope.disposed || scope.closed || !belongs(scope, dto)) return;
        scope.permission = dto; setPermission(dto);
        if (scope.workspaceId) setAgentControlled(dto.agentControlled === true);
      },
      accept(dto) {
        if (scope.disposed || scope.closed || !scope.ownerKey || !belongs(scope, dto)) return;
        const current = scope.page;
        // Main filters expired owner generations. Within a page, requests are monotonic and close is terminal.
        // A new Main page may follow the previous page's close; a late get never displaces a newer event.
        if (current && (dto.browserId === current.browserId
          ? dto.requestId < current.requestId || (current.closed && !dto.closed)
          : !current.closed)) return;
        scope.page = dto;
        // Action-only status is ephemeral, not an additional browser visit.
        const feedbackOnly = current && dto.browserId === current.browserId && dto.requestId === current.requestId
          && dto.url === current.url && dto.loading === current.loading && dto.error === current.error
          && (dto.agentAction !== undefined || current.agentAction !== undefined);
        if (!feedbackOnly && !dto.closed && !dto.loading && dto.url && !dto.error) rememberVisitedSite(dto.url);
        if (dto.closed && scope.permission?.scope.mode === "manual") {
          setPage(emptyPage(scope.sessionId, scope.workspaceId, scope.tabId));
        } else setPage({ ...dto, error: dto.error === null ? null : dto.error === "blocked_url" || dto.error === "network_unavailable" ? "blocked" : "load_failed" });
        setPausedByUser(!dto.closed && dto.pausedByUser === true);
        if (scope.workspaceId && dto.agentControlled !== undefined) setAgentControlled(!dto.closed && dto.agentControlled === true);
        setAgentBlockedReason(dto.closed ? null : dto.agentBlockedReason ?? null);
        if (dto.error === "cleanup_failed") { failCleanup(scope); return; }
        setFailure(dto.error);
        if (!dto.closed && !dto.loading && dto.url && !scope.permissionBusy && !scope.preserveAddress && !scope.addressDirty && !scope.commandPending) setAddress(dto.url);
      },
    };
    setPendingSearch(null); scopeRef.current = scope; setAvailable(false); setChecked(false); setAddress(""); setAgentSites(""); setAgentResources(""); setFailure(null); setAgentBlockedReason(null); setPermission(null); setPermissionBusy(false); setSelectedResources({ browserId: "", requestId: 0, hosts: [] }); setScopeReloaded(false);
    setPausedByUser(false); setAgentControlled(false); setTakeoverConfirmOpen(false); setConfirmSnapshot(null);
    setPage(emptyPage(ownerSessionId, workspaceId, tabId));
    setCommandPending(false); setAgentTogglePending(false); setClosing(false); setStateFailure(false); setStateBusy(false);
    const readPermission = (includePage = false) => {
      if (!api || scope.disposed || scope.closed || scope.permissionBusy) return;
      const revision = ++scope.permissionRevision;
      const isCurrent = () => !scope.disposed && !scope.closed && scope.permissionRevision === revision && !scope.permissionBusy;
      setStateBusy(true);
      void Promise.all([api.getPermission(), includePage ? api.execute({ kind: "get" }) : Promise.resolve(null)]).then(([reply, pageReply]) => {
        if (!isCurrent()) return;
        if (!reply.ok || !belongs(scope, reply.value) || (pageReply && !pageReply.ok)) throw new Error("state unavailable");
        scope.acceptPermission(reply.value);
        if (pageReply?.ok && pageReply.value && !scope.page) scope.accept(pageReply.value);
        setStateFailure(false);
      }).catch(() => { if (isCurrent()) setStateFailure(true); })
        .finally(() => { if (isCurrent()) setStateBusy(false); });
    };
    scope.refresh = () => readPermission(true);
    const off = api?.onChanged?.(dto => {
      scope.accept(dto);
      if (belongs(scope, dto) && !scope.disposed && !scope.closed && !scope.permissionBusy) {
        readPermission();
      }
    });
    void Promise.resolve().then(() => api?.getAvailability()).catch(() => undefined).then(result => {
      if (scope.disposed) return;
      const ready = result?.available === true && !!api?.execute && !!api?.onChanged && !!api?.getPermission && !!api?.requestPermission && !!api?.revokePermission;
      setAvailable(ready); setChecked(true);
      if (!ready || !ownerKey) return;
      readPermission(true);
    });
    return () => {
      scope.disposed = true; scope.commandRevision++; scope.permissionRevision++; off?.();
      if (scopeRef.current === scope) scopeRef.current = null;
      // Conversation-scoped tabs must NOT revoke on passive unmount (session switch / sidebar collapse);
      // only explicit close (×) or revoke buttons revoke conversation grants and run leases.
      // Window-owned manual workspace tabs still revoke their own tab on real unmount.
      if (scope.workspaceId && !scope.cleaned && !scope.cleanupFailed) queueMicrotask(() => {
        if (scopeRef.current?.ownerKey === scope.ownerKey && scopeRef.current?.tabId === scope.tabId) return;
        // The window may have already awaited Main cleanup before removing this tab.
        if (isTabRemoved?.()) return;
        if (scope.ownerKey) void api?.revokePermission(scope.sessionId).catch(() => {});
      });
    };
  }, [ownerSessionId, workspaceId, tabId]);

  function failCleanup(scope: Scope) {
    // Main caches failed native cleanup. A second revoke cannot recover this scope.
    scope.cleanupFailed = true; scope.closed = true; scope.commandRevision++; scope.permissionRevision++;
    scope.commandPending = false; scope.permissionBusy = false; scope.opening = false;
    setCommandPending(false); setPermissionBusy(false); setStateBusy(false);
    setPage(current => ({ ...current, closed: true, loading: false }));
    setFailure("cleanup_failed");
  }
  function clearManualPage(scope: Scope) {
    // Main clears the native session/history before showing new-scope consent.
    // Keep a closed tombstone so late events from the previous page cannot revive it.
    if (scope.page) scope.page = { ...scope.page, closed: true, loading: false, canGoBack: false, canGoForward: false };
    setPage(emptyPage(scope.sessionId, scope.workspaceId, scope.tabId));
    setSelectedResources({ browserId: "", requestId: 0, hosts: [] });
  }
  async function recoverPermission(scope: Scope, isCurrent: () => boolean, code: string) {
    // A rejected scope can fail before or after Main closes the previous page.
    // Recover the real state; never turn an old presentation DTO into authority.
    try {
      const [permissionReply, pageReply] = await Promise.all([scope.api!.getPermission(), scope.api!.execute({ kind: "get" })]);
      if (!isCurrent()) return;
      if (!permissionReply.ok || !pageReply.ok) throw new Error("recovery unavailable");
      scope.acceptPermission(permissionReply.value);
      scope.page = null;
      if (pageReply.value) scope.accept(pageReply.value);
      else setPage(emptyPage(scope.sessionId, scope.workspaceId, scope.tabId));
    } catch {
      if (!isCurrent()) return;
      const revoked = await scope.api!.revokePermission(scope.sessionId).catch(() => null);
      if (!isCurrent()) return;
      if (revoked?.ok) { scope.acceptPermission(revoked.value); clearManualPage(scope); }
      else { failCleanup(scope); return; }
    }
    if (isCurrent()) setFailure(code);
  }
  async function changePermission(revoke = false, requested?: BrowserPermissionScope) {
    const scope = scopeRef.current;
    if (!scope?.api || !scope.ownerKey || scope.disposed || scope.closed || !available || (!revoke && scope.permissionBusy)) return;
    const revision = ++scope.permissionRevision;
    scope.commandRevision++; scope.commandPending = false; setCommandPending(false); setStateBusy(false);
    scope.permissionBusy = true; scope.opening = false; setPermissionBusy(true); setFailure(null);
    if (scope.permission?.scope.mode === "manual") clearManualPage(scope);
    const isCurrent = () => !scope.disposed && !scope.closed && scope.permissionRevision === revision;
    try {
      const reply = await (revoke ? scope.api.revokePermission(scope.sessionId) : scope.api.requestPermission(requested ?? scope.permission!.scope));
      if (!isCurrent()) return;
      if (reply.ok) {
        scope.acceptPermission(reply.value);
        if (belongs(scope, reply.value) && reply.value.status === "granted" && scope.page?.closed) {
          scope.page = null; setPage(emptyPage(scope.sessionId, scope.workspaceId, scope.tabId));
        }
      } else await recoverPermission(scope, isCurrent, reply.code);
    } catch { if (isCurrent()) await recoverPermission(scope, isCurrent, "permission_denied"); }
    finally { if (isCurrent()) { scope.permissionBusy = false; setPermissionBusy(false); } }
  }
  function normalizeHostTokens(value: string): string[] {
    const out: string[] = [];
    for (const raw of value.split(/[\s,]+/).filter(Boolean)) {
      let token = raw.trim().toLowerCase();
      if (/^https?:\/\//i.test(token)) {
        try { token = new URL(token).hostname.toLowerCase(); } catch { /* pass through for Main validation */ }
      } else if (token.includes("/")) {
        token = token.split("/")[0];
      }
      if (token && !out.includes(token)) out.push(token);
    }
    return out;
  }
  function authorizeAgentSites() {
    const current = scopeRef.current?.permission;
    if (!current?.agentSiteSelection || !current.agentScope || workspaceId) return;
    const hosts = normalizeHostTokens(agentSites);
    const resourceHosts = normalizeHostTokens(agentResources);
    setAgentSites(hosts.join(", "));
    setUnfolded(value => ({ ...value, details: false }));
    void changePermission(false, { mode: "agent", site: true, hosts, resourceHosts, actions: current.agentScope.actions });
  }
  function addBlockedHostToAgent(url: string) {
    const current = scopeRef.current?.permission;
    if (!current?.agentSiteSelection || !current.agentScope || workspaceId) return;
    let host = "";
    try { host = new URL(url).hostname.toLowerCase(); } catch { return; }
    if (!host) return;
    const nextHosts = [...new Set([...current.scope.hosts, host])];
    setAgentSites(nextHosts.join(", "));
    setUnfolded(value => ({ ...value, details: false }));
    void changePermission(false, {
      mode: "agent", site: true, hosts: nextHosts,
      resourceHosts: [...(current.scope.resourceHosts ?? [])], actions: current.agentScope.actions,
    });
  }
  function rejectAddress(scope: Scope) {
    scope.commandRevision++; scope.commandPending = false; setCommandPending(false);
    if (scope.permissionBusy || scope.opening || scope.permission?.status === "pending") {
      const revision = ++scope.permissionRevision;
      scope.permissionBusy = false; scope.opening = false; setPermissionBusy(false);
      if (scope.permission) scope.acceptPermission({ ...scope.permission, status: "required", requestId: null });
      void scope.api?.revokePermission(scope.sessionId).then(reply => {
        if (reply.ok && scope.permissionRevision === revision) scope.acceptPermission(reply.value);
      }).catch(() => {});
    }
    setFailure("blocked_url"); setPage(current => ({ ...current, loading: false, error: "blocked" }));
  }
  async function proposeSite(url: string, requested?: BrowserPermissionScope, preserveAddress = false) {
    const scope = scopeRef.current;
    if (!scope?.api || !scope.ownerKey || scope.disposed || scope.closed || !available || scope.permission?.scope.mode !== "manual") return;
    // Syntax for a proposal only. Main remains the network/security authority for public and private targets.
    const target = manualBrowserTarget(url);
    if (!target) { rejectAddress(scope); return; }
    const addressRevision = scope.addressRevision;
    // The window workspace browses the public web as one ordinary grant; only private networks name an authority.
    const proposal: BrowserPermissionScope = requested ?? (target.network === "public" && scope.workspaceId
      ? { mode: "manual", web: true, hosts: [], resourceHosts: [], actions: ["navigate"] }
      : { mode: "manual", hosts: [target.key], resourceHosts: [], actions: ["navigate"] });
    const revision = ++scope.permissionRevision;
    scope.commandRevision++; scope.commandPending = false; setCommandPending(false); setStateBusy(false); scope.opening = false; scope.permissionBusy = true;
    setPermissionBusy(true); setFailure(null); setScopeReloaded(false);
    if (!preserveAddress) setAddress(url);
    clearManualPage(scope);
    scope.acceptPermission({ ...scope.permission, status: "pending", scope: proposal, requestId: null });
    const isCurrent = () => !scope.disposed && !scope.closed && scope.permissionRevision === revision;
    try {
      const reply = await scope.api.requestPermission(proposal);
      if (!isCurrent()) return;
      if (!reply.ok) { await recoverPermission(scope, isCurrent, reply.code); return; }
      if (!belongs(scope, reply.value)) return;
      scope.acceptPermission(reply.value);
      if (reply.value.status !== "granted") return;
      scope.page = null; scope.permissionBusy = false; setPermissionBusy(false);
      if (preserveAddress) setScopeReloaded(true);
      await command({ kind: "open", url }, preserveAddress || scope.addressRevision !== addressRevision);
    } catch { if (isCurrent()) await recoverPermission(scope, isCurrent, "permission_denied"); }
    finally { if (isCurrent()) { scope.permissionBusy = false; setPermissionBusy(false); } }
  }
  function navigate(typed: string, engine?: ManualSearchChoice) {
    const scope = scopeRef.current;
    if (!active || !scope || scope.closed || scope.disposed) return;
    const url = resolveAddressInput(typed, engine ?? readManualSearchEngine());
    if (url === null) {
      setPendingSearch(typed);
      return;
    }
    setPendingSearch(null);
    if (scope?.permission?.scope.mode === "manual") {
      const target = manualBrowserTarget(url);
      if (!target) { rejectAddress(scope); return; }
      const covered = scope.permission.scope.hosts.includes(target.key) || (target.network === "public" && scope.permission.scope.web === true);
      if (scope.permissionBusy || scope.permission.status !== "granted" || !covered) {
        void proposeSite(url); return;
      }
    }
    void command(scope?.page && !scope.page.closed ? { kind: "navigate", browserId: scope.page.browserId, url } : { kind: "open", url });
  }
  function approveResources() {
    const scope = scopeRef.current, current = scope?.page, grant = scope?.permission;
    if (!scope || !current || current.closed || current.loading || scope.permissionBusy || grant?.status !== "granted" || grant.scope.mode !== "manual") return;
    const chosen = selectedResources.browserId === current.browserId && selectedResources.requestId === current.requestId
      ? selectedResources.hosts.filter(host => current.blockedResourceHosts?.includes(host)) : [];
    if (!chosen.length || !current.url) return;
    void proposeSite(current.url, { mode: grant.scope.mode, hosts: grant.scope.hosts, actions: grant.scope.actions,
      resourceHosts: [...new Set([...(grant.scope.resourceHosts ?? []), ...chosen])], sourceBrowserId: current.browserId, sourceRequestId: current.requestId }, true);
  }
  function closeTakeoverConfirm(restoreFocus = false) {
    setTakeoverConfirmOpen(false);
    setConfirmSnapshot(null);
    if (restoreFocus) takeoverTriggerRef.current?.focus();
  }
  useEffect(() => {
    if (!takeoverConfirmOpen && !pendingEntry) return;
    takeoverConfirmRef.current?.querySelector<HTMLButtonElement>(pendingEntry ? "[data-browser-cancel-agent]" : "[data-browser-confirm-agent]")?.focus({ preventScroll: true });
  }, [takeoverConfirmOpen, pendingEntry?.id, available, permission?.status]);
  useEffect(() => {
    if (!active || agentControlled) {
      setTakeoverConfirmOpen(false);
      setConfirmSnapshot(null);
    }
  }, [active, agentControlled]);
  async function openTakeoverConfirm() {
    if (takeoverConfirmOpen) { closeTakeoverConfirm(); return; }
    let image: string | null = null;
    if (workspaceId && tabId && page.url && !page.closed && window.manualBrowserWorkspace?.tool) {
      try {
        const reply = await window.manualBrowserWorkspace.tool({ tool: "snapshot" }, tabId);
        if (reply.ok) image = reply.value.image;
      } catch { /* fall back to popover without stand-in picture */ }
    }
    if (scopeRef.current?.disposed || scopeRef.current?.closed) return;
    setConfirmSnapshot(image);
    setTakeoverConfirmOpen(true);
  }
  useEffect(() => {
    const previous = prevIsAgentTab.current;
    prevIsAgentTab.current = isAgentTab;
    if (workspaceId && previous === true && isAgentTab === false && agentControlled) {
      scopeRef.current?.refresh();
    }
  }, [workspaceId, isAgentTab, agentControlled]);
  async function toggleAgentControl(enable: boolean) {
    const scope = scopeRef.current;
    if (!scope?.api || !scope.workspaceId || !scope.ownerKey || scope.disposed || scope.closed || !available || scope.agentTogglePending) return;
    const revision = ++scope.commandRevision;
    scope.agentTogglePending = true; setAgentTogglePending(true); setFailure(null);
    const isCurrent = () => !scope.disposed && !scope.closed && scope.commandRevision === revision;
    try {
      const reply = await scope.api.execute({ kind: enable ? "enable-agent" : "disable-agent" });
      if (isCurrent()) { scope.agentTogglePending = false; setAgentTogglePending(false); }
      if (!isCurrent()) return;
      if (reply.ok) {
        if (reply.value) scope.accept(reply.value);
        setAgentControlled(enable);
        if (!enable) setPausedByUser(false);
        scope.refresh();
        onAgentControlChanged?.();
      } else if (reply.code !== "cancelled") {
        setFailure(reply.code);
      }
    } catch {
      if (isCurrent()) setFailure("permission_denied");
    } finally {
      if (isCurrent()) { scope.agentTogglePending = false; setAgentTogglePending(false); }
    }
  }
  async function command(input: ManualBrowserCommand, preserveAddress = false) {
    const scope = scopeRef.current;
    if (!scope?.api || scope.disposed || scope.closed || !available || !scope.ownerKey || scope.permissionBusy || scope.permission?.status !== "granted") return;
    if (input.kind === "open") { if (scope.opening) return; scope.opening = true; }
    // Responses can settle out of order. Only the latest manual command may
    // change presentation, including failures that do not carry a Main request ID.
    // https://react.dev/reference/react/useEffect#fetching-data-with-effects
    const revision = ++scope.commandRevision;
    scope.preserveAddress = preserveAddress;
    if (!preserveAddress && input.kind !== "stop") scope.addressDirty = false;
    scope.commandPending = true; setCommandPending(true); setFailure(null);
    const isCurrent = () => !scope.disposed && !scope.closed && scope.commandRevision === revision;
    try {
      const reply = await scope.api.execute(input);
      if (isCurrent()) { scope.commandPending = false; setCommandPending(false); }
      if (reply.ok && reply.value) {
        if (input.kind !== "resume-agent" && (scope.disposed || scope.closed) && !reply.value.closed) {
          void scope.api.execute({ kind: "close", browserId: reply.value.browserId }).catch(() => {});
        } else if (isCurrent()) scope.accept(reply.value);
      } else if (!reply.ok && isCurrent()) {
        if (reply.code === "cleanup_failed") { failCleanup(scope); return; }
        setFailure(reply.code); setPage(current => ({ ...current, loading: false, error: reply.code === "blocked_url" ? "blocked" : "load_failed" }));
      }
    } catch { if (isCurrent()) { setFailure("load_failed"); setPage(current => ({ ...current, loading: false, error: "load_failed" })); } }
    finally { if (isCurrent()) { scope.commandPending = false; setCommandPending(false); scope.preserveAddress = false; if (input.kind === "open") scope.opening = false; } }
  }
  useEffect(() => {
    const scope = scopeRef.current, node = viewport.current, id = page.browserId;
    if (!scope?.api || !id || page.closed) return;
    const layout = () => {
      if (scope.disposed) return;
      const rect = node?.getBoundingClientRect();
      const bounds = active && !overlayOpen && !scope.closed && !scope.permissionBusy && scope.permission?.status === "granted" && !stateFailure && document.visibilityState !== "hidden" && rect && rect.width > 0 && rect.height > 0
        ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height } : null;
      void scope.api!.execute({ kind: "layout", browserId: id, bounds }).catch(() => {});
    };
    relayout.current = layout;
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(layout) : undefined;
    if (node) { observer?.observe(node); if (node.parentElement) observer?.observe(node.parentElement); }
    window.addEventListener("resize", layout); window.addEventListener("focus", layout); document.addEventListener("visibilitychange", layout);
    layout();
    return () => {
      observer?.disconnect(); window.removeEventListener("resize", layout); window.removeEventListener("focus", layout); document.removeEventListener("visibilitychange", layout);
      if (relayout.current === layout) relayout.current = undefined;
      if (!scope.disposed && !scope.closed) void scope.api!.execute({ kind: "layout", browserId: id, bounds: null }).catch(() => {});
    };
  }, [page.browserId, page.closed, active, overlayOpen, permission?.status, permissionBusy, stateFailure]);
  // The loading and error notices move the viewport without resizing it. Re-send its position only: detaching
  // here would count as leaving the page and cancel the agent navigation that caused the loading state.
  useEffect(() => { relayout.current?.(); }, [page.loading, page.error, agentControlled, pausedByUser, agentBlockedReason, pendingEntry?.id]);
  async function close(): Promise<boolean> {
    const scope = scopeRef.current;
    if (!scope || scope.cleaned) { onClose(); return true; }
    if (scope.closing || scope.cleanupFailed) return false;
    scope.closed = true; scope.closing = true; scope.commandRevision++; scope.permissionRevision++;
    scope.commandPending = false; setCommandPending(false); setClosing(true); setFailure(null);
    setPage(current => ({ ...current, closed: true, loading: false }));
    if (scope.page && !scope.page.closed) void scope.api?.execute({ kind: "layout", browserId: scope.page.browserId, bounds: null }).catch(() => {});
    try {
      // Main's revoke clears the grant, cancels pending consent and awaits cleanup
      // of every owned page. A second simultaneous close would only race that cleanup.
      if (scope.api?.revokePermission && scope.ownerKey) {
        const reply = await scope.api.revokePermission(scope.sessionId);
        if (!reply.ok) throw new Error(reply.code);
      }
      scope.cleaned = true;
      if (!scope.disposed) onClose();
      return true;
    } catch { if (!scope.disposed) failCleanup(scope); return false; }
    finally { scope.closing = false; if (!scope.disposed) setClosing(false); }
  }
  useImperativeHandle(ref, () => ({ close }));
  function editAddress(value: string) {
    setPendingSearch(null);
    const scope = scopeRef.current;
    if (scope) { scope.addressDirty = true; scope.addressRevision++; }
    setAddress(value);
  }
  function resetAddress() {
    setPendingSearch(null);
    const scope = scopeRef.current;
    if (scope) { scope.addressDirty = false; scope.addressRevision++; setAddress(scope.page?.url ?? ""); }
  }
  const granted = permission?.status === "granted";
  const manual = permission?.scope.mode === "manual";
  const candidates = manual && !scopeRef.current?.page?.closed ? scopeRef.current?.page?.blockedResourceHosts ?? [] : [];
  const selected = selectedResources.browserId === page.browserId && selectedResources.requestId === page.requestId ? selectedResources.hosts.filter(host => candidates.includes(host)) : [];
  const blockedNavigationUrl = !scopeRef.current?.page?.closed ? scopeRef.current?.page?.blockedNavigationUrl : undefined;
  // The window browser behaves like an ordinary browser: the public web needs no consent panel at all.
  // Only a private-network grant, a pending or failed request, or an actionable block earns screen space.
  const compact = !!workspaceId && manual;
  const localHost = compact ? permission?.scope.hosts.find(host => parseLocalAuthority(host) !== null) : undefined;
  const canEnableAgent = !!workspaceId && available && !!ownerKey && !stateFailure && !localHost && (!permission || permission.scope.mode === "manual") && (!permission?.scope.hosts.length || permission.scope.web === true);
  const workspacePageId = workspaceId && scopeRef.current?.page && !scopeRef.current.page.closed ? scopeRef.current.page.browserId : undefined;
  const hasLiveWorkspacePage = !!workspacePageId && !!page.url && !page.error;
  const actionFeedback = active && isAgentTab && agentControlled && !pausedByUser && !page.closed ? page.agentAction : undefined;
  // Handback asks for a new observation. Keep that instruction in the existing
  // slim bar: adding/removing a flex row after observe would resize the guest
  // and immediately invalidate the newly earned snapshot.
  const workspaceNeedsObserve = !pausedByUser && agentBlockedReason === "observe_required";
  const workspaceFeedbackKey = pausedByUser ? "browserWorkspace.agentTakeover.paused"
    : actionFeedback ? "browserWorkspace.agentFeedback." + actionFeedback.kind + "." + actionFeedback.phase
    : workspaceNeedsObserve ? "browserWorkspace.agentTakeover.observeRequired" : "browserWorkspace.agentTakeover.active";
  const workspaceTakeoverBar = !!workspaceId && agentControlled && !scopeRef.current?.closed && (
    <div className="ff-browser-agent-bar ff-browser-agent-bar--workspace" data-state={pausedByUser ? "paused" : "granted"}>
      {pausedByUser
        ? <span className="ff-browser-agent-bar__dot" aria-hidden="true" />
        : <img className="ff-browser-agent-bar__avatar" src={RUN_AVATAR_URLS.working} alt="" aria-hidden="true" draggable={false} />}
      <span className="ff-browser-agent-bar__label" role="status"
        title={workspaceNeedsObserve && !actionFeedback ? t("browserWorkspace.observeRequired") : actionFeedback ? t(workspaceFeedbackKey) : undefined}>
        {t(workspaceFeedbackKey)}
      </span>
      {pausedByUser ? (
        <Button size="sm" variant="primary" data-browser-resume-agent disabled={commandPending || !workspacePageId}
          onClick={() => { if (workspacePageId) void command({ kind: "resume-agent", browserId: workspacePageId }, true); }}>
          {t("browserWorkspace.agentTakeover.resume")}
        </Button>
      ) : hasLiveWorkspacePage ? (
        <Button size="sm" variant="secondary" data-browser-take-over disabled={commandPending}
          onClick={() => { if (workspacePageId) void command({ kind: "take-over-agent", browserId: workspacePageId }, true); }}>
          {t("browserWorkspace.agentTakeover.takeOver")}
        </Button>
      ) : null}
      <Button size="sm" variant="ghost" data-browser-disable-agent disabled={commandPending || agentTogglePending}
        onClick={() => void toggleAgentControl(false)}>
        {t("browserWorkspace.agentTakeover.stop")}
      </Button>
    </div>
  );
  const takeoverTrigger = canEnableAgent ? (
    <button ref={takeoverTriggerRef} type="button" className="ff-browser-takeover-trigger"
      data-browser-enable-agent={!agentControlled || undefined}
      data-browser-agent-active={agentControlled ? "true" : undefined}
      aria-pressed={agentControlled}
      aria-expanded={!agentControlled ? takeoverConfirmOpen : undefined}
      aria-haspopup={!agentControlled ? "dialog" : undefined}
      aria-label={t(agentControlled ? "browserWorkspace.agentTakeover.activeTitle" : "browserWorkspace.agentTakeover.enableTitle")}
      title={t(agentControlled ? "browserWorkspace.agentTakeover.activeTitle" : "browserWorkspace.agentTakeover.enableTitle")}
      disabled={agentTogglePending || permissionBusy}
      onClick={() => agentControlled ? void toggleAgentControl(false) : void openTakeoverConfirm()}>
      <img className="ff-browser-takeover-trigger__avatar" src={agentControlled ? RUN_AVATAR_URLS.working : RUN_AVATAR_URLS.done} alt="" aria-hidden="true" draggable={false} />
    </button>
  ) : null;
  function answerTakeover(allow: boolean,restoreFocus: boolean) {
    if (pendingEntry) {onTaskEntry?.(pendingEntry.id,allow); return;}
    closeTakeoverConfirm(restoreFocus);
    if(allow) void toggleAgentControl(true);
  }
  const takeoverConfirmOverlay = (takeoverConfirmOpen || !!pendingEntry) && canEnableAgent && !agentControlled ? (
    <div className={pendingEntry ? "ff-browser-task-entry" : "ff-browser-layer ff-browser-layer--scrim"} data-browser-layer="takeover-confirm"
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); answerTakeover(false,true); } }}>
      {!pendingEntry && <div className="ff-browser-layer__backdrop" onMouseDown={() => answerTakeover(false,false)} />}
      <div ref={takeoverConfirmRef} className="ff-browser-popover ff-browser-takeover-confirm" role="dialog" aria-label={t("browserWorkspace.agentTakeover.confirmTitle")}>
        <div className="ff-browser-takeover-confirm__head">
          <div className="ff-browser-takeover-confirm__badge">
            <img className="ff-browser-takeover-confirm__avatar" src={RUN_AVATAR_URLS.done} alt="" aria-hidden="true" draggable={false} />
          </div>
          <div className="ff-browser-takeover-confirm__titles">
            <h3>{t("browserWorkspace.agentTakeover.confirmTitle")}</h3>
            <p>{t("browserWorkspace.agentTakeover.confirmSubtitle")}</p>
            {pendingEntry && <p>{t("browserWorkspace.agentTakeover.taskOrigin")} <bdi>{pendingEntry.origin ?? t("browserWorkspace.agentTakeover.currentTab")}</bdi></p>}
          </div>
        </div>
        <div className="ff-browser-takeover-confirm__rules">
          <div className="ff-browser-takeover-confirm__rule">
            <ShieldCheck size={15} aria-hidden="true" />
            <span>{t("browserWorkspace.agentTakeover.ruleSafe")}</span>
          </div>
          <div className="ff-browser-takeover-confirm__rule">
            <Hand size={15} aria-hidden="true" />
            <span>{t("browserWorkspace.agentTakeover.rulePause")}</span>
          </div>
        </div>
        <div className="ff-browser-takeover-confirm__actions">
          <Button size="sm" variant="ghost" data-browser-cancel-agent onClick={() => answerTakeover(false,true)}>{t("browserWorkspace.agentTakeover.cancel")}</Button>
          <Button size="sm" variant="primary" data-browser-confirm-agent disabled={agentTogglePending}
            onClick={() => answerTakeover(true,false)}>
            {t("browserWorkspace.agentTakeover.confirm")}
          </Button>
        </div>
      </div>
    </div>
  ) : null;
  const attention = !compact || !!localHost || permission?.status === "pending" || permission?.status === "denied" || permissionBusy
    || failure === "permission_denied" || failure === "cancelled" || failure === "cleanup_failed" || scopeReloaded
    || !!candidates.length || !!blockedNavigationUrl;
  const status = permissionBusy || permission?.status === "pending" ? "pending" : permission?.status ?? "required";
  const hosts = permission?.scope.hosts ?? [];
  // Agent scope is read before enabling, so it starts unfolded; manual browsing gets the full terms in the native dialog.
  // The Agent page keeps its range editor folded: one site field is enough for the common case.
  // Only the Main-advertised exact-site Agent flow gets the slim bar; older bridges keep the classic consent panel.
  const agentView = !workspaceId && !!permission?.agentSiteSelection;
  const agentMode = permission?.scope.mode === "agent";
  const hasPage = !!page.url && !page.closed;
  const showGuide = agentView && available && !!ownerKey && !!permission && !stateFailure && !granted && !permissionBusy
    && permission.status !== "pending" && !hasPage && !scopeRef.current?.closed;
  const detailsOpen = unfolded.details ?? (!granted && !manual && !agentView);
  const agentPageId = scopeRef.current?.page && !scopeRef.current.page.closed ? scopeRef.current.page.browserId : undefined;
  const hasLiveAgentPage = !!agentPageId && !!page.url && !page.error;
  const canTakeOver = agentView && granted && agentMode && hasLiveAgentPage && !pausedByUser;
  const agentBarState = pausedByUser ? "paused" : (granted && agentMode && hasLiveAgentPage) ? "granted" : status;
  const agentBarLabel = pausedByUser
    ? "browserWorkspace.agentBar.paused"
    : granted
      ? (manual ? "browserWorkspace.manualGrantActive" : hasLiveAgentPage ? "browserWorkspace.agentBar.active" : "browserWorkspace.agentBar.ready")
      : `browserWorkspace.status.${status}`;
  const agentBar = <div className="ff-browser-agent-bar" data-state={agentBarState}>
    <span className="ff-browser-agent-bar__dot" aria-hidden="true" />
    <span className="ff-browser-agent-bar__label">
      {t(agentBarLabel)}
      {hosts.length ? ` · ${hosts[0]}${hosts.length > 1 ? ` +${hosts.length - 1}` : ""}` : ""}
    </span>
    {canTakeOver && <Button size="sm" variant="secondary" data-browser-take-over disabled={commandPending}
      onClick={() => { if (agentPageId) void command({ kind: "take-over-agent", browserId: agentPageId }, true); }}>{t("browserWorkspace.agentBar.takeOver")}</Button>}
    {manual && granted && !!permission?.agentScope && <Button size="sm" variant="secondary" data-browser-authorize-agent
      disabled={permissionBusy || !!scopeRef.current?.closed || failure === "cleanup_failed"}
      onClick={() => void changePermission(false, permission.agentScope)}>{t("browserWorkspace.authorizeAgent")}</Button>}
    {(granted || permissionBusy || permission?.status === "pending") && <Button size="sm" variant="secondary" data-browser-revoke
      onClick={() => void changePermission(true)}>{t(permissionBusy || permission?.status === "pending" ? "browserWorkspace.cancelPermission" : "browserWorkspace.revoke")}</Button>}
    {!!permission?.agentSiteSelection && <button type="button" className="ff-browser-agent-bar__more" aria-expanded={detailsOpen} aria-controls={detailsId}
      onClick={() => setUnfolded(value => ({ ...value, details: !detailsOpen }))}>{t("browserWorkspace.agentBar.advanced")}<ChevronDown aria-hidden="true" /></button>}
  </div>;
  const guide = showGuide && permission && <section className="ff-browser-agent-empty" aria-label={t("browserWorkspace.agentEmpty.title")}>
    <Bot aria-hidden="true" />
    <h3>{t("browserWorkspace.agentEmpty.title")}</h3>
    <p>{t(permission.status === "denied" ? "browserWorkspace.permissionDenied" : "browserWorkspace.agentEmpty.body")}</p>
    {permission.agentSiteSelection
      ? <div className="ff-browser-agent-empty__form">
        <textarea data-browser-agent-sites rows={1} value={agentSites} placeholder={t("browserWorkspace.agentEmpty.sitePlaceholder")}
          aria-label={t("browserWorkspace.agentSites")} onChange={event => setAgentSites(event.currentTarget.value)} />
        <Button size="sm" variant="primary" data-browser-authorize-agent-sites disabled={permissionBusy || !agentSites.trim() || failure === "cleanup_failed"}
          onClick={authorizeAgentSites}>{t("browserWorkspace.agentEmpty.authorizeSite")}</Button>
      </div>
      : !!permission.agentScope && <Button size="sm" variant="primary" data-browser-authorize-agent disabled={permissionBusy || failure === "cleanup_failed"}
        onClick={() => void changePermission(false, permission.agentScope)}>{t("browserWorkspace.authorizeAgent")}</Button>}
    {permission.agentSiteSelection && <details className="ff-browser-agent-empty__advanced">
      <summary>{t("browserWorkspace.agentEmpty.advanced")}</summary>
      <p>{t("browserWorkspace.agentExactSitesHelp")}</p>
      <label>{t("browserWorkspace.agentResources")}<textarea data-browser-agent-resources value={agentResources} onChange={event => setAgentResources(event.currentTarget.value)} /></label>
    </details>}
  </section>;
  const labels: BrowserWorkspaceLabels = {
    panel: t("browserWorkspace.title"), address: t("browserWorkspace.address"), go: t("browserWorkspace.go"),
    back: t("browserWorkspace.back"), forward: t("browserWorkspace.forward"), reload: t("browserWorkspace.reload"), stop: t("browserWorkspace.stop"),
    loading: t("browserWorkspace.loading"), blocked: t(available ? "browserWorkspace.blocked" : checked ? "browserWorkspace.unavailable" : "browserWorkspace.checking"),
    loadFailed: t(failure === "restricted_address" ? "browserWorkspace.restrictedAddress" : failure === "dns_failed" ? "browserWorkspace.dnsFailed" : failure === "dns_timeout" ? "browserWorkspace.dnsTimeout" : failure === "connection_failed" ? "browserWorkspace.connectionFailed" : "browserWorkspace.loadFailed"), closed: t(closing ? "browserWorkspace.closing" : failure === "cleanup_failed" ? "browserWorkspace.cleanupFailed" : "browserWorkspace.closed"),
    committedUrl: t("browserWorkspace.currentPage"), addressHint: t("browserWorkspace.addressHint"), addressPlaceholder: t("browserWorkspace.addressPlaceholder"),
    viewport: t("browserWorkspace.viewport"), empty: t(ownerKey ? "browserWorkspace.ready" : "browserWorkspace.sessionRequired"),
  };
  return <div className="ff-browser-tab">
    {pendingEntry && takeoverConfirmOverlay}
    {available && ownerKey && (!permission || stateFailure) && <div className="ff-browser-workspace__state" role={stateFailure ? "alert" : "status"}>
      <p>{t(stateFailure ? "browserWorkspace.stateUnavailable" : "browserWorkspace.checking")}</p>
      {stateFailure && <button type="button" data-browser-retry-state disabled={stateBusy} onClick={() => scopeRef.current?.refresh()}>{t("browserWorkspace.retryState")}</button>}
    </div>}
    {available && ownerKey && permission && !scopeRef.current?.closed && attention && !showGuide && <section className={`ff-browser-permission${compact ? " ff-browser-permission--compact" : ""}${agentView ? " ff-browser-permission--agent" : ""}`} aria-label={t("browserWorkspace.permission")}>
      {compact ? localHost && <div className="ff-browser-chip">
        <span className="ff-browser-permission__mode">{t("browserWorkspace.localBadge")}</span><code>{localHost}</code>
        {!!permission?.scope.resourceHosts?.length && <span className="ff-browser-chip__extra">+{permission.scope.resourceHosts.length}</span>}
      </div> : agentView ? agentBar : <>
        {/* One line: mode, status, what is in scope, the details toggle and the main action. */}
        <div className="ff-browser-permission__head">
          <span className="ff-browser-permission__mode">{manual ? <Globe aria-hidden="true" /> : <Bot aria-hidden="true" />}{t(manual ? "browserWorkspace.manualMode" : "browserWorkspace.agentMode")}</span>
          <span className="ff-browser-permission__status" data-status={status}><span aria-hidden="true" />{t(`browserWorkspace.status.${status}`)}</span>
          <span className="ff-browser-permission__hint">{hosts.length ? `${hosts[0]}${hosts.length > 1 ? ` +${hosts.length - 1}` : ""}` : t(granted ? "browserWorkspace.permissionGranted" : "browserWorkspace.permissionRequired")}</span>
          <button type="button" className="ff-browser-permission__toggle" aria-expanded={detailsOpen} aria-controls={detailsId}
            onClick={() => setUnfolded(value => ({ ...value, details: !detailsOpen }))}>{t("browserWorkspace.details")}<ChevronDown aria-hidden="true" /></button>
          {(granted || permissionBusy || permission?.status === "pending" || !manual) && <Button size="sm" variant={!granted && !manual && !permissionBusy && permission?.status !== "pending" ? "primary" : "secondary"}
            data-browser-enable={!granted && !permissionBusy || undefined} data-browser-revoke={granted || permissionBusy || permission?.status === "pending" || undefined}
            data-browser-manual={!manual && granted && !!permission?.agentScope || undefined}
            disabled={!manual && (permissionBusy || permission?.status === "pending")} onClick={() => void changePermission(granted || permissionBusy || permission?.status === "pending")}>
            {t(manual && (permissionBusy || permission?.status === "pending") ? "browserWorkspace.cancelPermission" : permissionBusy || permission?.status === "pending" ? "browserWorkspace.permissionPending" : granted ? !manual && permission?.agentScope ? "browserWorkspace.switchToManual" : "browserWorkspace.revoke" : "browserWorkspace.enable")}
          </Button>}
        </div>
        <div id={detailsId} className="ff-browser-permission__details" hidden={!detailsOpen}>
          <p>{t(manual ? "browserWorkspace.manualScope" : "browserWorkspace.permissionScope")}</p>
          <ScopeList label={t("browserWorkspace.scopeHosts")} hosts={hosts} />
          <ScopeList label={t("browserWorkspace.scopeActions")} actions={permission?.scope.actions.map(action => t(`browserWorkspace.actions.${action}`))} />
          {manual && !!permission?.scope.resourceHosts?.length && <ScopeList label={t("browserWorkspace.approvedResources")} hosts={permission.scope.resourceHosts} />}
          <Note tone="info">{t(manual ? "browserWorkspace.manualLimits" : "browserWorkspace.agentScope")}</Note>
        </div>
      </>}
      {permission?.status === "denied" && <Note tone="warning" role="status">{t("browserWorkspace.permissionDenied")}</Note>}
      {(failure === "permission_denied" || failure === "cancelled") && <Note tone="error" role="alert">{t(manual ? "browserWorkspace.permissionRequestFailed" : "browserWorkspace.permissionFailed")}</Note>}
      {compact && (granted || permissionBusy || permission?.status === "pending") && <button type="button" data-browser-enable={!granted && !permissionBusy || undefined} data-browser-revoke
        onClick={() => void changePermission(true)}>
        {t(permissionBusy || permission?.status === "pending" ? "browserWorkspace.cancelPermission" : "browserWorkspace.revoke")}
      </button>}
      {agentView && permission?.agentSiteSelection && detailsOpen && <div id={detailsId} className="ff-browser-agent-drawer">
        <div className="ff-browser-agent-drawer__row">
          <textarea data-browser-agent-sites rows={1} value={agentSites} placeholder={t("browserWorkspace.agentEmpty.sitePlaceholder")}
            aria-label={t("browserWorkspace.agentSites")} onChange={event => setAgentSites(event.currentTarget.value)} />
          <Button size="sm" variant="primary" data-browser-authorize-agent-sites disabled={permissionBusy || !agentSites.trim() || failure === "cleanup_failed"}
            onClick={authorizeAgentSites}>{t("browserWorkspace.agentBar.updateScope")}</Button>
        </div>
        <details className="ff-browser-agent-drawer__extra">
          <summary>{t("browserWorkspace.agentEmpty.advanced")}</summary>
          <textarea data-browser-agent-resources rows={1} value={agentResources} placeholder={t("browserWorkspace.agentResources")}
            aria-label={t("browserWorkspace.agentResources")} onChange={event => setAgentResources(event.currentTarget.value)} />
          {!!scopeRef.current?.page?.blockedResourceHosts?.length && <ScopeList label={t("browserWorkspace.blockedResources")} hosts={scopeRef.current.page.blockedResourceHosts} />}
        </details>
      </div>}
      {manual && !agentView && permission?.agentScope && <ConsentCard className="ff-browser-agent-consent" icon={<Bot aria-hidden="true" />} title={t("browserWorkspace.separateAgent")}
        open={!!unfolded.agentScope} onToggle={() => setUnfolded(value => ({ ...value, agentScope: !value.agentScope }))}
        action={<Button size="sm" variant="primary" data-browser-authorize-agent disabled={permissionBusy || permission.status === "pending" || !!scopeRef.current?.closed || failure === "cleanup_failed"}
          onClick={() => void changePermission(false, permission.agentScope)}>{t("browserWorkspace.authorizeAgent")}</Button>}>
        <p>{t("browserWorkspace.agentScope")}</p>
        <ScopeList label={t("browserWorkspace.scopeHosts")} hosts={permission.agentScope.hosts} />
        <ScopeList label={t("browserWorkspace.scopeActions")} actions={permission.agentScope.actions.map(action => t(`browserWorkspace.actions.${action}`))} />
      </ConsentCard>}
      {manual && (permissionBusy || permission?.status === "pending") && <Note tone="info" role="status">{t("browserWorkspace.permissionPending")}</Note>}
      {manual && !scopeRef.current?.page?.closed && scopeRef.current?.page?.blockedRequest && <Note tone="error" role="status">{t("browserWorkspace.blockedRequest")}</Note>}
      {manual && failure === "cleanup_failed" && <Note tone="error" role="alert">{t("browserWorkspace.cleanupFailed")}</Note>}
      {scopeReloaded && <Note tone="info" role="status">{t("browserWorkspace.scopeReloaded")}</Note>}
      {!!candidates.length && <fieldset className="ff-browser-card ff-browser-resource-consent" disabled={permissionBusy || !granted || page.loading}>
        <legend><ShieldAlert aria-hidden="true" />{t("browserWorkspace.blockedResources")}</legend>
        <p>{t("browserWorkspace.resourceScope")}</p>
        {candidates.map(host => <label key={host}>
          <input type="checkbox" checked={selected.includes(host)} onChange={event => {
            const next = event.currentTarget.checked ? [...selected, host] : selected.filter(value => value !== host);
            setSelectedResources({ browserId: page.browserId, requestId: page.requestId, hosts: next });
          }} />{host}
        </label>)}
        <div className="ff-browser-card__actions">
          <Button size="sm" variant="primary" data-browser-authorize-resources disabled={permissionBusy || !granted || page.loading || !selected.length} onClick={approveResources}>
            {t("browserWorkspace.authorizeResources")}
          </Button>
        </div>
      </fieldset>}
      {blockedNavigationUrl && <div className="ff-browser-note ff-browser-site-consent" data-tone="warning">
        <CircleAlert aria-hidden="true" />
        <p>{t("browserWorkspace.blockedNavigation")} <code>{blockedNavigationUrl}</code></p>
        <Button size="sm" data-browser-authorize-site disabled={permissionBusy}
          onClick={() => agentMode ? addBlockedHostToAgent(blockedNavigationUrl) : void proposeSite(blockedNavigationUrl)}>
          {t("browserWorkspace.authorizeSite")}
        </Button>
      </div>}
    </section>}
    {guide}
    {!showGuide && <BrowserWorkspacePanel page={!available ? { ...page, error: "blocked" } : page}
      address={address} labels={labels} navigationAvailable={available && granted && !permissionBusy && !stateFailure && !!ownerKey && !page.closed}
      addressAvailable={manual ? available && !!ownerKey && !scopeRef.current?.closed && !stateFailure && failure !== "cleanup_failed" : undefined}
      emptyContent={agentView ? <p className="ff-browser-agent-hint">{t("browserWorkspace.agentHint")}</p> : <BrowserNewTab available={available && !!ownerKey && !stateFailure} onOpen={url => { setAddress(url); navigate(url); }} />}
      viewportRef={viewport} onAddressChange={editAddress} onAddressReset={resetAddress} onNavigate={navigate}
      toolbarEnd={<>{takeoverTrigger}{chrome.toolbarEnd}</>}
      belowToolbar={<>
        {active && pendingSearch !== null && <ManualSearchChoicePicker onCancel={() => setPendingSearch(null)} onChoose={choice => {
          if (!rememberManualSearchEngine(choice)) return false;
          navigate(pendingSearch, choice);
          return true;
        }} />}
        {workspaceTakeoverBar}
        {chrome.belowToolbar}
        {/* Conversation-scoped legacy tabs */}
        {!workspaceId && !page.closed && page.browserId && pausedByUser && (
          <Note tone="info" role="status">
            {t("browserWorkspace.pausedByUser")}
            <button type="button" disabled={commandPending} onClick={() => { if (page.browserId) void command({ kind: "resume-agent", browserId: page.browserId }, true); }}>
              {t("browserWorkspace.resumeAgent")}
            </button>
          </Note>
        )}
        {!workspaceId && !page.closed && !pausedByUser && agentBlockedReason === "observe_required" && <Note tone="info" role="status">{t("browserWorkspace.observeRequired")}</Note>}
      </>}
      overlay={chrome.overlay ?? (pendingEntry ? null : takeoverConfirmOverlay)} snapshot={chrome.snapshot ?? confirmSnapshot}
      commandPending={commandPending}
      onCommand={action => { const id = scopeRef.current?.page?.browserId; if (id) void command(action === "stop" ? { kind: "stop", browserId: id } : { kind: "history", browserId: id, action }); }} />}
  </div>;
}

function ManualSearchChoicePicker({ onChoose, onCancel }: { onChoose(choice: ManualSearchChoice): boolean; onCancel(): void }) {
  const { t } = useTranslation();
  const [custom, setCustom] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  return <div className="ff-browser-card" role="dialog" aria-label={t("browserWorkspace.searchChoice.title")} data-search-engine-picker
    onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}>
    <p>{t("browserWorkspace.searchChoice.title")}</p>
    <div className="ff-browser-card__actions">
      {(Object.keys(MANUAL_SEARCH_ENGINES) as ManualSearchEngine[]).map(engine =>
        <Button size="sm" key={engine} data-search-engine={engine} onClick={() => setSaveFailed(!onChoose(engine))}>{MANUAL_SEARCH_ENGINES[engine].label}</Button>)}
      <Button size="sm" data-search-engine="custom" onClick={() => { setCustom(true); setSaveFailed(false); }}>{t("browserWorkspace.searchChoice.custom")}</Button>
      <Button size="sm" data-search-engine-cancel onClick={onCancel}>{t("browserWorkspace.searchChoice.cancel")}</Button>
    </div>
    {custom && <ManualSearchTemplateField onSave={template => onChoose({ engine: "custom", template })} />}
    {saveFailed && <p role="alert">{t("browserWorkspace.searchChoice.saveFailed")}</p>}
  </div>;
}

/** A one-line notice in the consent panel; the tone sets its colour and icon. */
function Note({ tone, role, children }: { tone: "info" | "warning" | "error"; role?: "status" | "alert"; children: ReactNode }) {
  const Icon = tone === "info" ? Info : CircleAlert;
  return <div className="ff-browser-note" data-tone={tone} role={role}><Icon aria-hidden="true" /><p>{children}</p></div>;
}

/** Sites as code chips, or actions as tinted chips, under a small label. */
function ScopeList({ label, hosts, actions }: { label: string; hosts?: readonly string[]; actions?: readonly string[] }) {
  const items = hosts ?? actions ?? [];
  if (!items.length) return null;
  return <div className="ff-browser-permission__scope">
    <span className="ff-browser-permission__label">{label}</span>
    <ul>{items.map(item => <li key={item} className={hosts ? undefined : "is-action"}>{hosts ? <code>{item}</code> : item}</li>)}</ul>
  </div>;
}

/** A foldable card whose action stays in the header, so the button is never scrolled out of the bounded panel. */
function ConsentCard({ className, icon, title, open, onToggle, action, children }: {
  className: string; icon: ReactNode; title: string; open: boolean; onToggle: () => void; action: ReactNode; children: ReactNode;
}) {
  const id = useId();
  return <div className={`ff-browser-card ${className}`}>
    <div className="ff-browser-card__head">
      <button type="button" className="ff-browser-card__toggle" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        {icon}<span>{title}</span><ChevronDown aria-hidden="true" />
      </button>
      {action}
    </div>
    <div id={id} className="ff-browser-card__body" hidden={!open}>{children}</div>
  </div>;
}
