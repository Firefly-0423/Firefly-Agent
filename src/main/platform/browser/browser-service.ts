import { logger, LogTag } from "../../base/logging/logger";
import { adviseCuaRoute } from "../computer-use/cua-route-advisor";
import type { View } from "electron";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { isPublicNetworkAddress, parseConnectAuthority } from "./public-network-target";
import { localAuthorityFromUrl, localAuthorityKey, parseLocalAuthority, parseLocalBrowserUrl, sameLocalHost } from "../../../shared/local-network-target";
import { createBrowserAuthorizationDomainRegistry } from "./browser-authorization-domain";
import { createBrowserNetworkController, type BrowserNetworkBinding, type BrowserNetworkReply } from "./browser-network-binding";
import { isAccountPath } from "../../../shared/browser-account-policy";
import type { BrowserVisualTarget } from "./browser-action-target";
import type { BrowserActionFeedback } from "../../../shared/manual-browser";
import type { BrowserConnectionError } from "../../../shared/manual-browser";
import type { ProxyChallenge } from "./authenticated-connect-proxy";
import type { BrowserDomainContext } from "./browser-authorization-domain";
import type { BrowserGuestTools } from "./browser-guest-tools";
import type { DownloadItemLike } from "./browser-downloads";
import type { BrowserToolErrorCode, BrowserToolReply } from "../../../shared/browser-tools";
import type { BrowserNetworkDependencies, BrowserViewPort } from "./browser-network-binding";
export interface BrowserHostPort {
  webContents: { id: number; mainFrame: object; isDestroyed(): boolean; on(event: string, listener: () => void): unknown; removeListener(event: string, listener: () => void): unknown };
  isDestroyed(): boolean; isVisible(): boolean; isMinimized?(): boolean; isFocused(): boolean; getContentSize(): number[]; contentView: Pick<View, "addChildView" | "removeChildView">;
  on(event: string, listener: () => void): unknown; removeListener(event: string, listener: () => void): unknown;
}
export interface TrustedBrowserOwner { readonly host: BrowserHostPort; readonly topFrame: object; readonly profile: object; readonly conversationId: string | null; readonly workspaceId?: string; readonly ownerSessionId: string; readonly generation: number; readonly signal: AbortSignal }
import type { BrowserBounds, BrowserErrorCode, BrowserOwnedPageDto as BrowserPageDto, BrowserReply, ManualBrowserCommand, BrowserPermissionScope, BrowserOwnedPermissionDto as BrowserPermissionDto, BrowserAction, BrowserDomInput, BrowserObservation, BrowserScrollInput, BrowserScrollReceipt, BrowserWorkspaceCommand } from "../../../shared/manual-browser";
export type { BrowserBounds, BrowserErrorCode, BrowserOwnedPageDto as BrowserPageDto, BrowserReply, ManualBrowserCommand } from "../../../shared/manual-browser";
export interface TrustedBrowserRun { readonly conversationId: string; readonly runId: string; readonly signal: AbortSignal; isCurrent(): boolean }
export interface BrowserRunLease {
  readonly kind: "run";
  readonly leaseId: string;
  readonly conversationId: string;
  readonly runId: string;
  readonly profile: object;
  readonly host: BrowserHostPort;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  revoke?(): void;
}
export interface BrowserInvokeEvent { sender: BrowserHostPort["webContents"]; senderFrame: object | null }
/** Main-only receipt of a particular native start caused by an observed link. */
export type BrowserGuestActionReceipt = { readonly ok: true; readonly navigation: { readonly start: object; readonly url: string } };
export interface BrowserGuestPort<S extends object> extends BrowserViewPort<S> {
  loadURL(url: string): Promise<void>; history(action: "back" | "forward" | "reload"): Promise<void>;
  observe?(hosts?: readonly string[]): Promise<BrowserObservation>; act?(input: BrowserDomInput, visualReceipt?: (target: BrowserVisualTarget) => void): Promise<boolean | BrowserGuestActionReceipt>;
  /** Optional decoration, never an input/permission path. */
  showActionMarker?(kind: "click" | "type", target: BrowserVisualTarget): void;
  clearActionMarker?(): void;
  scroll?(input: BrowserScrollInput): Promise<BrowserScrollReceipt | null>;
  /** Window-browser tools (find, zoom, print...). Offered only for an ordinary-browsing tab; see `useTab`. */
  tools?: BrowserGuestTools;
  snapshot(): { url: string; canGoBack: boolean; canGoForward: boolean };
  stop(): void; attach(host: BrowserHostPort): void; detach(): void; setBounds(bounds: BrowserBounds): void;
  installCallbacks(callbacks: { allowsNavigation(url: string): boolean; started(url: string, redirect?: boolean, start?: object): void; changed(): void; failed(code?: number, url?: string): void; destroyed(): void; manualInput?(): void }): void;
}
export interface BrowserServiceOptions<S extends object> extends Omit<BrowserNetworkDependencies<S>, "createView" | "onDownload"> {
  profile: object; gateOpen?: boolean;
  /** Main composition only. Manual site grants never authorize agent operations. */
  manualBrowsing?: boolean;
  /** Explicit composition capability; legacy grants remain bounded by permissionPolicy. */
  agentSiteSelection?: boolean;
  permissionPolicy?: BrowserPermissionScope;
  /** Main-owned native confirmation; never provided by renderer or a tool. */
  confirmPermission?(owner: TrustedBrowserOwner, scope: BrowserPermissionScope, signal: AbortSignal): Promise<boolean>;
  createView(session: S): BrowserGuestPort<S>; onChanged?(owner: TrustedBrowserOwner, page: BrowserPageDto): void;
  /** Main composition only. Decides which leases are affected when a host window closes. */
  onHostClosed?(host: BrowserHostPort): { revokeAllLeases?: boolean; affectedConversations?: readonly string[] } | void;
  /** Main composition only. Asked once per download, and only for an ordinary-browsing (`web`) manual page that is still current. */
  acceptDownload?(owner: TrustedBrowserOwner, item: DownloadItemLike): boolean;
}
/** What a window-browser tool may touch: the tab's guest tools and its window, nothing else. */
export interface BrowserToolTarget { readonly key: object; readonly tools: BrowserGuestTools; readonly host: BrowserHostPort; readonly url: string }
export function validatePublicBrowserUrl(input: unknown): string | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 8192) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
    const authority = parseConnectAuthority(`${url.hostname}:443`);
    return authority && (!isIP(authority.host) || isPublicNetworkAddress(authority.host)) ? url.href : null;
  } catch { return null; }
}
function parseCommand(value: unknown): ManualBrowserCommand | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (v.kind === "get" || v.kind === "enable-agent" || v.kind === "disable-agent") return { kind: v.kind };
  if (v.kind === "open") return typeof v.url === "string" ? { kind: "open", url: v.url } : null;
  if (typeof v.browserId !== "string" || !v.browserId || v.browserId.length > 128) return null;
  if (v.kind === "close" || v.kind === "stop" || v.kind === "take-over-agent" || v.kind === "resume-agent") return { kind: v.kind, browserId: v.browserId };
  if (v.kind === "navigate") return typeof v.url === "string" ? { kind: "navigate", browserId: v.browserId, url: v.url } : null;
  if (v.kind === "history" && ["back", "forward", "reload"].includes(String(v.action))) return { kind: "history", browserId: v.browserId, action: v.action as "back" | "forward" | "reload" };
  if (v.kind === "layout") {
    if (v.bounds === null) return { kind: "layout", browserId: v.browserId, bounds: null };
    if (!v.bounds || typeof v.bounds !== "object") return null;
    const b = v.bounds as Record<string, unknown>;
    if (![b.x, b.y, b.width, b.height].every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1_000_000)
      || (b.width as number) < 0 || (b.height as number) < 0) return null;
    return { kind: "layout", browserId: v.browserId, bounds: { x: b.x as number, y: b.y as number, width: b.width as number, height: b.height as number } };
  }
  return null;
}
const fail = (code: BrowserErrorCode): BrowserReply<never> => ({ ok: false, code });

/** Main-only owner registry and manual controller. No renderer payload creates an owner/epoch. */
export function createBrowserService<S extends object>(options: BrowserServiceOptions<S>) {
  type Host = { host: BrowserHostPort; resolveOwner(event: BrowserInvokeEvent): TrustedBrowserOwner | null; current?: Owner; transitioning: boolean; lastGeneration: number; detach(): void; overlay: boolean; visible: boolean; minimized: boolean; focused: boolean };
  type PendingPermission = { id: string; scope: BrowserPermissionScope; cancel: AbortController; promise: Promise<BrowserReply<BrowserPermissionDto>> };
  type Owner = { agentFeedback?: BrowserActionFeedback; agentBusy?: boolean; agentControlled?: boolean; agentAbort?: AbortController; agentPending?: { cancel: AbortController; promise: Promise<BrowserReply<BrowserPageDto | null>> }; grant?: BrowserPermissionScope; pending?: PendingPermission; denied?: boolean; value: TrustedBrowserOwner; host: Host; event: BrowserInvokeEvent; retired: boolean; cells: Set<Cell>; lease?: BrowserRunLease; leaseOnAbort?: () => void; validGenerations: Set<number> };
  type LinkClick = { start?: { identity: object; url: string; requestId: number }; invalid?: boolean };
  type Cell = { notifyObserver?: () => void; linkClick?: LinkClick; connectionFailure?: BrowserConnectionError | "load_failed"; attached: boolean; lastBounds?: BrowserBounds; presentationRevision: number; explicitTakeover?: boolean; observation?: { value: BrowserObservation; requestId: number; runId: string; foreground: boolean }; owner: Owner; context: BrowserDomainContext; abort: AbortController; page: BrowserPageDto; preparing?: Promise<BrowserNetworkReply<BrowserNetworkBinding<S>>>; binding?: BrowserNetworkBinding<S>; guest?: BrowserGuestPort<S>; navigation?: AbortController; manualRequestId?: number; closing: boolean; failed: boolean; cleanup?: Promise<BrowserReply<null>>; onAbort(): void };
  const hosts = new Map<BrowserHostPort, Host>(), owners = new WeakMap<TrustedBrowserOwner, Owner>(), retired = new WeakSet<TrustedBrowserOwner>();
  const leasedSlots = new Map<string, Owner>();
  const cells = new Map<string, Cell>(), guests = new WeakMap<S, BrowserGuestPort<S>>(), byContents = new WeakMap<object, Cell>();
  const registered = new WeakSet<object>();
  const gateOpen = options.gateOpen === true;
  const manualBrowsing = options.manualBrowsing === true && !!options.confirmPermission;
  const AGENT_WORKSPACE_TAKEOVER_SCOPE: BrowserPermissionScope = Object.freeze({ mode: "agent", web: true, hosts: Object.freeze([]), resourceHosts: Object.freeze([]), actions: Object.freeze(["navigate", "observe", "click", "type", "scroll"] as BrowserAction[]) });
  const agentPolicy: BrowserPermissionScope | undefined = options.permissionPolicy && options.confirmPermission
    ? Object.freeze({ mode: "agent", hosts: Object.freeze([...options.permissionPolicy.hosts]), actions: Object.freeze([...options.permissionPolicy.actions]) }) : undefined;
  const policy: BrowserPermissionScope | undefined = manualBrowsing
    ? Object.freeze({ mode: "manual", hosts: Object.freeze([]), resourceHosts: Object.freeze([]), actions: Object.freeze(["navigate"] as BrowserAction[]) })
    : agentPolicy;
  function isAgentWorkspaceGrant(owner: Owner): boolean {
    return owner.value.workspaceId !== undefined && owner.grant?.mode === "manual" && owner.grant?.web === true && owner.agentControlled === true;
  }
  function isAgentAuthorized(owner: Owner): boolean {
    return owner.grant?.mode === "agent" || isAgentWorkspaceGrant(owner);
  }
  function clearPermission(owner: Owner): void {
    owner.grant = undefined; owner.denied = false; owner.agentControlled = false;
    clearActionFeedback(owner);
    const agentPending = owner.agentPending; owner.agentPending = undefined; agentPending?.cancel.abort();
    const agentAbort = owner.agentAbort; owner.agentAbort = undefined; agentAbort?.abort();
    const pending = owner.pending; owner.pending = undefined; pending?.cancel.abort();
  }
  function permits(owner: Owner, action: BrowserAction): boolean {
    if (action === "scroll") return isAgentWorkspaceGrant(owner); // Never widen legacy conversation/host grants.
    return gateOpen || owner.grant?.actions.includes(action) === true
      || (isAgentWorkspaceGrant(owner) && AGENT_WORKSPACE_TAKEOVER_SCOPE.actions.includes(action));
  }
  /** Private-network grants are manual-only, name one exact host:port, and are never an Agent scope. */
  function localGrant(owner: Owner): boolean { return owner.grant?.mode === "manual" && parseLocalAuthority(owner.grant.hosts[0]) !== null; }
  function allowedUrl(owner: Owner, input: unknown, forAgent = false): string | null {
    const local = parseLocalBrowserUrl(input);
    if (forAgent) {
      if (local || localGrant(owner)) return null;
      const url = validatePublicBrowserUrl(input); if (!url) return null;
      const parsed = new URL(url);
      let pathname: string; try { pathname = decodeURIComponent(parsed.pathname); } catch { return null; }
      if (isAccountPath(pathname)) return null;
      if (isAgentWorkspaceGrant(owner)) return url;
      return gateOpen || owner.grant?.hosts.includes(parsed.hostname) ? url : null;
    }
    if (local) return owner.grant?.mode === "manual" && owner.grant.hosts.includes(local.key) ? local.url : null;
    if (localGrant(owner)) return null;
    // Ordinary browsing: any public HTTPS page, including sign-in pages. Network class never changes from inside a page.
    if (owner.grant?.mode === "manual" && owner.grant.web === true) return validatePublicBrowserUrl(input);
    const url = validatePublicBrowserUrl(input); if (!url) return null;
    const parsed = new URL(url);
    let pathname: string; try { pathname = decodeURIComponent(parsed.pathname); } catch { return null; }
    // Anonymous workspace: never enter account authentication flows.
    if (isAccountPath(pathname)) return null;
    return gateOpen || owner.grant?.hosts.includes(parsed.hostname) ? url : null;
  }
  function permissionDto(owner: Owner): BrowserPermissionDto {
    return Object.freeze({ conversationId: owner.value.conversationId,
      ...(owner.value.workspaceId === undefined ? {} : { workspaceId: owner.value.workspaceId, agentControlled: isAgentWorkspaceGrant(owner) }),
      status: owner.pending ? "pending" : owner.grant ? "granted" : owner.denied ? "denied" : "required",
      scope: owner.pending?.scope ?? owner.grant ?? policy ?? Object.freeze({ hosts: [], actions: [] }),
      ...(manualBrowsing && agentPolicy && owner.value.workspaceId === undefined ? { agentScope: agentPolicy, ...(options.agentSiteSelection ? { agentSiteSelection: true } : {}) } : {}), requestId: owner.pending?.id ?? null }) as BrowserPermissionDto;
  }
  function parseScope(input: unknown, owner: Owner): BrowserPermissionScope | null {
    if (!policy || !input || typeof input !== "object") return null;
    const value = input as Record<string, unknown>;
    if (value.mode === "manual" && value.site !== undefined) return null;
    if (value.mode === "manual" && value.web === true) {
      // Ordinary browsing belongs to the window workspace only. No lists, no provenance, no Agent action.
      if (!manualBrowsing || owner.value.workspaceId === undefined || value.sourceBrowserId !== undefined || value.sourceRequestId !== undefined
        || !Array.isArray(value.hosts) || value.hosts.length !== 0 || !Array.isArray(value.actions) || value.actions.length !== 1 || value.actions[0] !== "navigate"
        || (value.resourceHosts !== undefined && (!Array.isArray(value.resourceHosts) || value.resourceHosts.length !== 0))) return null;
      return Object.freeze({ mode: "manual", web: true, hosts: Object.freeze([]), resourceHosts: Object.freeze([]), actions: Object.freeze(["navigate"] as BrowserAction[]) });
    }
    if (value.mode === "manual") {
      if (!manualBrowsing || value.web !== undefined || !Array.isArray(value.hosts) || value.hosts.length !== 1
        || !Array.isArray(value.actions) || value.actions.length !== 1 || value.actions[0] !== "navigate"
        || !Array.isArray(value.resourceHosts) || value.resourceHosts.length > 16) return null;
      const validHost = (host: unknown): host is string => {
        if (typeof host !== "string") return false;
        const url = validatePublicBrowserUrl(`https://${host}/`);
        return !!url && new URL(url).hostname === host;
      };
      const primaryLocal = parseLocalAuthority(value.hosts[0]);
      if (primaryLocal) {
        // Private network: one canonical host:port; extra resource ports only on that same host.
        const canonical = localAuthorityKey(primaryLocal);
        if (value.hosts[0] !== canonical || value.resourceHosts.length > 8
          || !value.resourceHosts.every(host => typeof host === "string" && parseLocalAuthority(host) !== null && sameLocalHost(host, canonical) && host === localAuthorityKey(parseLocalAuthority(host)!))) return null;
      } else if (!value.hosts.every(validHost) || !value.resourceHosts.every(validHost)) return null;
      const primary = value.hosts[0] as string;
      const resourceHosts = [...new Set(value.resourceHosts as string[])].filter(host => host !== primary).sort();
      if (resourceHosts.length) {
        const source = typeof value.sourceBrowserId === "string" ? cells.get(value.sourceBrowserId) : undefined;
        if (!source || source.owner !== owner || !usable(source) || value.sourceRequestId !== source.page.requestId
          || owner.grant?.mode !== "manual" || owner.grant.hosts[0] !== primary
          || resourceHosts.some(host => !owner.grant?.resourceHosts?.includes(host) && !source.page.blockedResourceHosts?.includes(host))) return null;
      }
      return Object.freeze({ mode: "manual", hosts: Object.freeze([primary]), resourceHosts: Object.freeze(resourceHosts), actions: Object.freeze(["navigate"] as BrowserAction[]) });
    }
    if (value.site !== undefined) {
      if (value.site !== true || value.mode !== "agent" || !options.agentSiteSelection || !agentPolicy
        || owner.value.workspaceId !== undefined || value.web !== undefined
        || Object.keys(value).some(key => !["mode", "site", "hosts", "resourceHosts", "actions"].includes(key))) return null;
      const validHosts = (input: unknown, maximum: number): input is string[] => Array.isArray(input) && input.length <= maximum
        && input.every(host => typeof host === "string" && host.length <= 253 && !isIP(host)
          && validatePublicBrowserUrl(`https://${host}/`) === `https://${host}/` && new URL(`https://${host}/`).hostname === host
          && host.includes(".") && !host.endsWith("."));
      if (!validHosts(value.hosts, 8) || !value.hosts.length || !validHosts(value.resourceHosts ?? [], 16)
        || !Array.isArray(value.actions) || !value.actions.length || value.actions.length > agentPolicy.actions.length
        || !value.actions.every(action => agentPolicy.actions.includes(action))) return null;
      const hosts = [...new Set(value.hosts)].sort(), resources = [...new Set((value.resourceHosts ?? []) as string[])].filter(host => !hosts.includes(host)).sort();
      return Object.freeze({ mode: "agent", site: true, hosts: Object.freeze(hosts), resourceHosts: Object.freeze(resources),
        actions: Object.freeze(agentPolicy.actions.filter(action => (value.actions as unknown[]).includes(action))) });
    }
    // Legacy untagged proposals still require the explicit native Agent dialog.
    // Never erase a manual tag or reinterpret manual resource provenance as Agent authority.
    if (owner.value.workspaceId !== undefined || !agentPolicy || (value.mode !== undefined && value.mode !== "agent")
      || value.web !== undefined || value.resourceHosts !== undefined || value.sourceBrowserId !== undefined || value.sourceRequestId !== undefined) return null;
    if (!Array.isArray(value.hosts) || !value.hosts.length || value.hosts.length > agentPolicy.hosts.length || !Array.isArray(value.actions) || !value.actions.length || value.actions.length > agentPolicy.actions.length) return null;
    if (!value.hosts.every(host => typeof host === "string" && agentPolicy.hosts.includes(host)) || !value.actions.every(action => agentPolicy.actions.includes(action))) return null;
    const hosts = value.hosts as string[], actions = value.actions as BrowserAction[];
    return Object.freeze({ mode: "agent", hosts: Object.freeze(agentPolicy.hosts.filter(host => hosts.includes(host))), actions: Object.freeze(agentPolicy.actions.filter(action => actions.includes(action))) });
  }
  function equalScope(a: BrowserPermissionScope, b: BrowserPermissionScope): boolean { return JSON.stringify(a) === JSON.stringify(b); }
  let stopping = false;
  let hostClosePolicy: BrowserServiceOptions<S>["onHostClosed"] = options.onHostClosed;
  function validOwner(value: TrustedBrowserOwner, host: Host): boolean {
    try { return value.host === host.host && value.profile === options.profile && value.topFrame === host.host.webContents.mainFrame
      && value.signal instanceof AbortSignal && !value.signal.aborted && !host.host.isDestroyed() && !host.host.webContents.isDestroyed()
      && (value.workspaceId === undefined
        ? typeof value.conversationId === "string" && !!value.conversationId && value.conversationId.length <= 256
        : value.conversationId === null && typeof value.workspaceId === "string" && !!value.workspaceId && value.workspaceId.length <= 256)
      && typeof value.ownerSessionId === "string" && !!value.ownerSessionId && value.ownerSessionId.length <= 256
      && Number.isSafeInteger(value.generation) && value.generation >= 0;
    } catch { return false; }
  }
  function currentPage(owner: Owner): boolean {
    try { return !stopping && !owner.retired && hosts.get(owner.value.host) === owner.host && owner.host.current === owner
      && validOwner(owner.value, owner.host) && owner.host.resolveOwner(owner.event) === owner.value;
    } catch { return false; }
  }
  function hasLiveLease(owner: Owner): boolean {
    try {
      const conversationMatches = owner.value.workspaceId !== undefined
        ? typeof owner.lease?.conversationId === "string" && !!owner.lease.conversationId && isAgentWorkspaceGrant(owner)
        : owner.lease?.conversationId === owner.value.conversationId;
      return !stopping && !owner.retired && !!owner.lease && !owner.lease.signal.aborted
        && conversationMatches
        && owner.lease.profile === options.profile
        && owner.lease.isCurrent() === true;
    } catch { return false; }
  }
  function current(owner: Owner): boolean {
    return currentPage(owner) || hasLiveLease(owner);
  }
  const registry = createBrowserAuthorizationDomainRegistry<S>({ gateOpen,
    isContextAuthorized: context => {
      const owner = owners.get(context.owner as TrustedBrowserOwner);
      return !!owner?.grant && current(owner) && cells.get(context.browserId)?.owner === owner;
    },
    isOwnerCurrent: context => {
      const owner = owners.get(context.owner as TrustedBrowserOwner);
      return !!owner && current(owner) && context.profile === options.profile && context.conversationId === owner.value.conversationId
        && context.workspaceId === owner.value.workspaceId
        && (context.generation === owner.value.generation || owner.validGenerations.has(context.generation))
        && cells.get(context.browserId)?.owner === owner;
    } });
  const network = createBrowserNetworkController(registry, { ...options, onDownload: (context, item) => {
    const cell = cells.get(context.browserId);
    if (!cell || cell.context.signal !== context.signal || !usable(cell) || cell.owner.grant?.mode !== "manual" || cell.owner.grant.web !== true || cell.owner.agentControlled) return false;
    try { return options.acceptDownload?.(cell.owner.value, item) === true; } catch { return false; }
  }, beginConnection: (context, host) => {
    const cell = cells.get(context.browserId);
    if (!cell || cell.context.signal !== context.signal || !usable(cell) || !cell.page.loading || !cell.page.pendingUrl) return;
    const { requestId, pendingUrl } = cell.page;
    if (new URL(pendingUrl).hostname !== host) return;
    return code => {
      if (!usable(cell) || !cell.page.loading || cell.page.requestId !== requestId || cell.page.pendingUrl !== pendingUrl) return;
      cell.connectionFailure = cell.connectionFailure === undefined || cell.connectionFailure === code ? code : "load_failed";
    };
  }, onRequestBlocked: (context, request) => {
    const cell = cells.get(context.browserId);
    if (!cell || cell.context.signal !== context.signal || !usable(cell) || !cell.owner.grant) return;
    if (request.webContentsId !== undefined && request.webContentsId !== cell.guest?.contents.id) return;
    if (cell.owner.grant.web === true) {
      // Every public HTTPS host is already allowed; a block here means an unsupported scheme, port or private target.
      if (!cell.page.blockedRequest) { cell.page = { ...cell.page, blockedRequest: true }; publish(cell); }
      return;
    }
    const privateGrant = localGrant(cell.owner);
    // A private grant is offered only extra ports of its own host; any other destination is refused silently.
    let url: string | null = null, host: string | undefined;
    if (privateGrant) {
      try { host = localAuthorityFromUrl(new URL(request.url)) ?? undefined; } catch { host = undefined; }
      if (host && !sameLocalHost(host, cell.owner.grant.hosts[0])) host = undefined;
      if (['mainFrame', 'subFrame'].includes(request.resourceType)) { blockedNavigation(cell, request.url); return; }
    } else {
      url = validatePublicBrowserUrl(request.url);
      if (url && ['mainFrame', 'subFrame'].includes(request.resourceType)) { blockedNavigation(cell, url); return; }
      host = url ? new URL(url).hostname : undefined;
    }
    const supported = ["stylesheet", "script", "image", "font", "media", "xhr", ...(privateGrant ? ["webSocket"] : [])].includes(request.resourceType);
    if (host && supported && ["GET", "HEAD"].includes(request.method) && !cell.owner.grant.hosts.includes(host)
      && !cell.owner.grant.resourceHosts?.includes(host)) {
      const blocked = cell.page.blockedResourceHosts ?? [];
      if (blocked.includes(host) || blocked.length >= 16) return;
      cell.page = { ...cell.page, blockedResourceHosts: Object.freeze([...blocked, host]) };
    } else { if (cell.page.blockedRequest) return; cell.page = { ...cell.page, blockedRequest: true }; }
    publish(cell);
  }, createView: session => {
    const guest = options.createView(session); guests.set(session, guest); return guest;
  } });
  function loadFailure(cell: Cell): BrowserConnectionError | "load_failed" | null {
    const error = cell.page.error;
    return error === "load_failed" || error === "connection_failed" || error === "dns_failed"
      || error === "dns_timeout" || error === "restricted_address" ? error : null;
  }
  function publish(cell: Cell): void {
    cell.notifyObserver?.();
    const owner = cell.owner;
    if (
      currentPage(owner)
      && owner.value.conversationId === cell.page.conversationId
      && owner.value.generation === owner.host.lastGeneration
    ) {
      try { options.onChanged?.(owner.value, pageDto(cell, true)); } catch { /* presentation callback cannot grant authority */ }
    }
  }
  function canResumePausedCell(cell: Cell): boolean {
    return isAgentAuthorized(cell.owner) && (hasLiveLease(cell.owner) || cell.explicitTakeover === true);
  }
  function clearActionFeedback(owner: Owner): void {
    const previous = owner.agentFeedback;
    owner.agentFeedback = undefined;
    for (const cell of owner.cells) {
      try { cell.guest?.clearActionMarker?.(); } catch { /* visual layer is optional */ }
      if (previous && !cell.closing) publish(cell);
    }
  }
  function displayFeedback(owner: Owner, value: BrowserActionFeedback): void {
    owner.agentFeedback = value;
    for (const cell of owner.cells) if (!cell.closing) publish(cell);
  }
  function pageDto(cell: Cell, presentation = false): BrowserPageDto {
    const extra = {
      ...(cell.owner.value.workspaceId !== undefined ? { agentControlled: isAgentWorkspaceGrant(cell.owner) } : {}),
      ...(cell.page.pausedByUser ? { agentCanResume: canResumePausedCell(cell) } : {}),
      ...(presentation && cell.owner.agentFeedback && isAgentWorkspaceGrant(cell.owner) && !cell.page.closed
        && !cell.page.pausedByUser && hostInteractive(cell.owner) ? { agentAction: cell.owner.agentFeedback } : {}),
    };
    return Object.freeze({ ...cell.page, ...extra });
  }
  function usable(cell: Cell): boolean { return !cell.closing && !cell.abort.signal.aborted && current(cell.owner) && cell.binding?.isCurrent() === true; }
  function hostVisible(owner: Owner): boolean {
    if (!currentPage(owner)) return false;
    const entry = owner.host;
    return !owner.pending && !entry.overlay && entry.visible && !entry.minimized && entry.host.isVisible() && !entry.host.isMinimized?.();
  }
  function hostInteractive(owner: Owner): boolean {
    return hostVisible(owner) && owner.host.focused && owner.host.host.isFocused();
  }
  /** True only when a leased run's page is in one of the three Q1 background states
   * (session switched away, window hidden, or window minimized) — never while visible & merely blurred. */
  function backgroundObserveAllowed(owner: Owner): boolean {
    if (stopping || owner.retired || !hasLiveLease(owner) || owner.pending) return false;
    if (!currentPage(owner)) return true;
    const entry = owner.host;
    try {
      const hidden = !entry.visible || !entry.host.isVisible();
      const minimized = entry.minimized || entry.host.isMinimized?.() === true;
      return hidden || minimized;
    } catch { return false; }
  }
  function invalidateObservation(cell: Cell): void {
    cell.presentationRevision++;
    cell.observation = undefined;
    clearActionFeedback(cell.owner);
    cell.notifyObserver?.();
  }
  function markObserveRequired(cell: Cell): void {
    invalidateObservation(cell);
    if (cell.page.agentBlockedReason !== "observe_required") {
      cell.page = { ...cell.page, agentBlockedReason: "observe_required" };
      publish(cell);
    }
  }
  function pauseForHuman(cell: Cell, explicit = false): boolean {
    if (!usable(cell) || !presented(cell) || !currentPage(cell.owner) || !isAgentAuthorized(cell.owner)) return false;
    if (!explicit && !hasLiveLease(cell.owner) && !cell.owner.agentBusy) return false;
    if (cell.page.pausedByUser) {
      if (explicit && !cell.explicitTakeover) { cell.explicitTakeover = true; publish(cell); }
      return true;
    }
    invalidateObservation(cell);
    if (explicit) cell.explicitTakeover = true;
    cell.page = { ...cell.page, pausedByUser: true, agentBlockedReason: "observe_required" };
    publish(cell);
    return true;
  }
  function presented(cell: Cell): boolean { return cell.attached && hostInteractive(cell.owner); }
  function detach(cell: Cell): void {
    // A later attach must never revive an observation made before the user hid the page.
    // A page that was never shown has no presentation to lose; bumping the revision would cancel its own open.
    if (cell.attached || cell.lastBounds) invalidateObservation(cell); else cell.observation = undefined;
    cell.attached = false;
    cell.guest?.detach();
  }
  function blockedNavigation(cell: Cell, input: string): void {
    if (!usable(cell) || !cell.owner.grant) return;
    if (cell.linkClick) cell.linkClick.invalid = true;
    // Switching between public and private networks is possible only from the address bar,
    // never by a link, redirect or script inside a page. Cross-class attempts only set blockedRequest.
    const url = localGrant(cell.owner) || parseLocalBrowserUrl(input) ? null : validatePublicBrowserUrl(input);
    const origin = url && !cell.owner.grant.hosts.includes(new URL(url).hostname) ? `${new URL(url).origin}/` : undefined;
    if (cell.page.error === "blocked_url" && cell.page.blockedNavigationUrl === origin) return;
    cell.page = { ...cell.page, error: "blocked_url", ...(origin ? { blockedNavigationUrl: origin } : { blockedRequest: true }) }; publish(cell);
  }
  function terminate(cell: Cell): void {
    if (cell.closing) return;
    cell.closing = true; cell.connectionFailure = undefined; cell.navigation?.abort(); cell.abort.abort();
    try { detach(cell); } catch { cell.failed = true; }
    cell.binding?.revoke();
    cell.page = { ...cell.page, requestId: cell.page.requestId + 1, closed: true, loading: false, pendingUrl: null, canGoBack: false, canGoForward: false, error: null };
    publish(cell);
  }
  function cleanup(cell: Cell, signal?: AbortSignal): Promise<BrowserReply<null>> {
    terminate(cell);
    return cell.cleanup ??= (async () => {
      // The controller bounds the preparation barrier as well as native cleanup.
      // Awaiting prepare here would make a hung setProxy block shutdown forever.
      const result = await network.disposeContext(cell.context, signal);
      if (!result.ok) cell.failed = true;
      cell.owner.value.signal.removeEventListener("abort", cell.onAbort);
      if (cell.failed) { cell.page = { ...cell.page, error: "cleanup_failed" }; publish(cell); return fail("cleanup_failed"); }
      cells.delete(cell.page.browserId); cell.owner.cells.delete(cell);
      return { ok: true, value: null };
    })();
  }
  // The exact listener is stored on the cell, never reconstructed during cleanup.
  async function closeOwner(owner: Owner, signal?: AbortSignal): Promise<BrowserReply<null>> {
    const results = await Promise.all([...owner.cells].map(cell => cleanup(cell, signal)));
    return results.every(r => r.ok) ? { ok: true, value: null } : fail("cleanup_failed");
  }
  function detachLeaseFromOwner(owner: Owner, notifyRevoke = false): void {
    clearActionFeedback(owner);
    const lease = owner.lease;
    if (!lease) return;
    if (owner.leaseOnAbort) {
      lease.signal.removeEventListener("abort", owner.leaseOnAbort);
      owner.leaseOnAbort = undefined;
    }
    owner.lease = undefined;
    for (const cell of owner.cells) {
      if (!cell.page.pausedByUser) continue;
      invalidateObservation(cell);
      cell.page = { ...cell.page, pausedByUser: false };
      publish(cell);
    }
    if (owner.value.workspaceId === undefined && owner.value.conversationId && leasedSlots.get(owner.value.conversationId) === owner) {
      leasedSlots.delete(owner.value.conversationId);
    } else if (leasedSlots.get(lease.conversationId) === owner) {
      leasedSlots.delete(lease.conversationId);
    }
    if (notifyRevoke) {
      try { lease.revoke?.(); } catch { /* revocation callback must not block cleanup */ }
    }
  }
  function attachRunLease(ownerValue: TrustedBrowserOwner, lease: BrowserRunLease): boolean {
    if (stopping) return false;
    const owner = owners.get(ownerValue);
    if (!owner || !currentPage(owner) || owner.value !== ownerValue) return false;
    const workspaceAllowed = ownerValue.workspaceId !== undefined && isAgentWorkspaceGrant(owner) && typeof lease.conversationId === "string" && !!lease.conversationId;
    const conversationAllowed = ownerValue.workspaceId === undefined && !!ownerValue.conversationId && lease.conversationId === ownerValue.conversationId;
    if (!workspaceAllowed && !conversationAllowed) return false;
    if (lease.kind !== "run" || lease.profile !== options.profile || lease.signal.aborted) return false;
    try { if (lease.isCurrent() !== true) return false; } catch { return false; }
    if (owner.lease && owner.lease !== lease) {
      if (hasLiveLease(owner)) return false;
      detachLeaseFromOwner(owner);
    }
    const existing = leasedSlots.get(lease.conversationId);
    if (existing && existing !== owner) {
      if (hasLiveLease(existing)) return false;
      leasedSlots.delete(lease.conversationId);
    }
    const onLeaseAbort = () => {
      if (owner.lease !== lease) return;
      detachLeaseFromOwner(owner);
      if (owner.value.workspaceId === undefined && !currentPage(owner)) {
        owner.retired = true;
        clearPermission(owner);
        for (const cell of owner.cells) terminate(cell);
        void closeOwner(owner).catch(() => { for (const cell of owner.cells) cell.failed = true; });
      }
    };
    owner.lease = lease;
    owner.leaseOnAbort = onLeaseAbort;
    leasedSlots.set(lease.conversationId, owner);
    lease.signal.addEventListener("abort", onLeaseAbort, { once: true });
    if (lease.signal.aborted) onLeaseAbort();
    return owner.lease === lease;
  }
  function releaseRunLease(lease: BrowserRunLease): void {
    const owner = leasedSlots.get(lease.conversationId);
    if (!owner || owner.lease !== lease) return;
    detachLeaseFromOwner(owner);
    if (owner.value.workspaceId === undefined && !currentPage(owner)) {
      owner.retired = true;
      clearPermission(owner);
      for (const cell of owner.cells) terminate(cell);
      void closeOwner(owner).catch(() => { for (const cell of owner.cells) cell.failed = true; });
    }
  }
  function detachPageOwner(ownerValue: TrustedBrowserOwner): void {
    const record = owners.get(ownerValue);
    if (!record) return;
    if (hasLiveLease(record)) {
      for (const cell of record.cells) detach(cell);
      if (record.host.current === record) record.host.current = undefined;
      return;
    }
    revoke(ownerValue);
  }
  function revoke(owner: TrustedBrowserOwner): void {
    const record = owners.get(owner); if (!record) return;
    detachLeaseFromOwner(record, true);
    record.retired = true; retired.add(owner); clearPermission(record);
    if (record.host.current === record) record.host.current = undefined;
    for (const cell of record.cells) terminate(cell);
    void closeOwner(record).catch(() => { for (const cell of record.cells) cell.failed = true; });
  }
  function revokeConversation(conversationId: string): void {
    const leased = leasedSlots.get(conversationId);
    if (leased) revoke(leased.value);
    for (const host of hosts.values()) {
      if (host.current?.value.conversationId === conversationId && host.current.value.workspaceId === undefined) {
        revoke(host.current.value);
      }
    }
  }
  function revokeAllLeases(): void {
    for (const owner of [...leasedSlots.values()]) {
      revoke(owner.value);
    }
  }
  function snapshot(cell: Cell): void {
    if (!usable(cell) || !cell.guest || cell.manualRequestId !== undefined) return;
    const native = cell.guest.snapshot(), url = allowedUrl(cell.owner, native.url);
    if (url) cell.page = { ...cell.page, url, loading: false, pendingUrl: null, canGoBack: native.canGoBack, canGoForward: native.canGoForward };
    publish(cell);
  }
  async function navigate(
    cell: Cell,
    url: string,
    action?: "back" | "forward" | "reload",
    awaitGuard?: { stillCurrent(): boolean; samePresentation(presentationRevision: number): boolean },
  ): Promise<BrowserReply<BrowserPageDto>> {
    if (!usable(cell) || !cell.guest) return fail(cell.owner.value.signal.aborted ? "cancelled" : "owner_mismatch");
    cell.observation = undefined; cell.connectionFailure = undefined; cell.navigation?.abort();
    const navigation = new AbortController(); cell.navigation = navigation;
    const owner = cell.owner, grant = owner.grant;
    const requestId = cell.page.requestId + 1;
    cell.manualRequestId = requestId;
    const stop = () => { try { cell.guest?.stop(); } catch { cell.failed = true; } };
    navigation.signal.addEventListener("abort", stop, { once: true });
    cell.page = { ...cell.page, requestId, loading: true, pendingUrl: url, error: null, agentBlockedReason: undefined, blockedNavigationUrl: undefined,
      ...(cell.owner.grant?.mode === "manual" ? { blockedResourceHosts: [], blockedRequest: false } : {}) }; publish(cell);
    const presentationRevision = cell.presentationRevision;
    let abort!: () => void;
    try {
      if (!usable(cell) || owner.grant !== grant || (awaitGuard && (!awaitGuard.stillCurrent() || !awaitGuard.samePresentation(presentationRevision)))) return fail("cancelled");
      const operation = action ? cell.guest.history(action) : cell.guest.loadURL(url);
      await Promise.race([operation, new Promise<never>((_, reject) => {
        abort = () => reject(new Error("cancelled")); navigation.signal.addEventListener("abort", abort, { once: true });
        if (navigation.signal.aborted) abort();
      })]);
      if (navigation.signal.aborted || cell.page.requestId !== requestId) return fail("cancelled");
      if (!usable(cell)) { terminate(cell); return fail(cell.owner.value.signal.aborted ? "cancelled" : "owner_mismatch"); }
      if (owner.grant !== grant || (awaitGuard && (!awaitGuard.stillCurrent() || !awaitGuard.samePresentation(presentationRevision)))) {
        // The navigation itself already happened: show where the page really is before reporting the result as unknown.
        invalidateObservation(cell);
        const native = cell.guest.snapshot(), committed = allowedUrl(cell.owner, native.url);
        cell.page = { ...cell.page, loading: false, pendingUrl: null, ...(committed ? { url: committed, canGoBack: native.canGoBack, canGoForward: native.canGoForward } : {}) };
        publish(cell);
        return fail("cancelled");
      }
      const native = cell.guest.snapshot(), committed = allowedUrl(cell.owner, native.url, Boolean(awaitGuard));
      if (!committed) throw new Error(awaitGuard ? "blocked_url" : "invalid committed destination");
      cell.connectionFailure = undefined;
      cell.page = { ...cell.page, loading: false, pendingUrl: null, url: committed, canGoBack: native.canGoBack, canGoForward: native.canGoForward };
      publish(cell); return { ok: true, value: pageDto(cell) };
    } catch (error) {
      if (navigation.signal.aborted || cell.page.requestId !== requestId || !usable(cell)) return fail(cell.owner.value.signal.aborted || navigation.signal.aborted ? "cancelled" : "owner_mismatch");
      const tunnel = error !== null && typeof error === "object" && (("code" in error && error.code === "ERR_TUNNEL_CONNECTION_FAILED") || ("errno" in error && error.errno === -111));
      const blockedErr = error instanceof Error && error.message === "blocked_url";
      const code = tunnel ? cell.connectionFailure ?? "load_failed" : blockedErr || cell.page.error === "blocked_url" ? "blocked_url" : "load_failed";
      cell.connectionFailure = undefined;
      cell.page = { ...cell.page, loading: false, pendingUrl: null, error: code }; publish(cell); return fail(code);
    } finally { navigation.signal.removeEventListener("abort", stop); if (abort) navigation.signal.removeEventListener("abort", abort); if (cell.manualRequestId === requestId) cell.manualRequestId = undefined; if (cell.navigation === navigation) cell.navigation = undefined; }
  }
  function disableOwnerAgent(owner: Owner): void {
    owner.agentControlled = false;
    const agentPending = owner.agentPending; owner.agentPending = undefined; agentPending?.cancel.abort();
    const agentAbort = owner.agentAbort; owner.agentAbort = undefined; agentAbort?.abort();
    detachLeaseFromOwner(owner, true);
    for (const cell of owner.cells) {
      if (cell.closing) continue;
      cell.explicitTakeover = false;
      cell.observation = undefined;
      cell.navigation?.abort();
      cell.page = { ...cell.page, agentControlled: false, pausedByUser: false, agentBlockedReason: undefined };
      publish(cell);
    }
  }
  async function execute(
    ownerValue: TrustedBrowserOwner,
    input: unknown,
    awaitGuard?: { stillCurrent(): boolean; samePresentation(presentationRevision: number): boolean },
  ): Promise<BrowserReply<BrowserPageDto | null>> {
    const owner = owners.get(ownerValue);
    if (!owner || !current(owner)) return fail(ownerValue.signal?.aborted ? "cancelled" : "owner_mismatch");
    const command = parseCommand(input); if (!command) return fail("permission_denied");
    if (command.kind === "get") {
      const activeCell = [...owner.cells].find(cell => !cell.closing);
      return { ok: true, value: activeCell ? pageDto(activeCell, true) : null };
    }
    if (command.kind === "disable-agent") {
      if (owner.value.workspaceId === undefined) return fail("permission_denied");
      disableOwnerAgent(owner);
      const activeCell = [...owner.cells].find(cell => !cell.closing);
      return { ok: true, value: activeCell ? pageDto(activeCell) : null };
    }
    if (command.kind === "enable-agent") {
      if (owner.value.workspaceId === undefined || !manualBrowsing || !options.confirmPermission) return fail("permission_denied");
      if (localGrant(owner) || (owner.grant && (owner.grant.mode !== "manual" || owner.grant.web !== true)) || owner.pending) return fail("permission_denied");
      if (isAgentWorkspaceGrant(owner)) {
        const activeCell = [...owner.cells].find(cell => !cell.closing);
        return { ok: true, value: activeCell ? pageDto(activeCell) : null };
      }
      if (owner.agentPending) return owner.agentPending.promise;
      const generation = owner.value.generation;
      const pendingCancel = new AbortController();
      const onOwnerAbort = () => pendingCancel.abort();
      owner.value.signal.addEventListener("abort", onOwnerAbort, { once: true });
      const pending = { cancel: pendingCancel, promise: undefined! as Promise<BrowserReply<BrowserPageDto | null>> };
      owner.agentPending = pending;
      pending.promise = (async () => {
        let stop: (() => void) | undefined;
        try {
          const approved = await Promise.race([
            options.confirmPermission!(owner.value, AGENT_WORKSPACE_TAKEOVER_SCOPE, pendingCancel.signal),
            new Promise<boolean>(resolve => {
              stop = () => resolve(false);
              pendingCancel.signal.addEventListener("abort", stop, { once: true });
              if (pendingCancel.signal.aborted) stop();
            }),
          ]);
          if (approved !== true || (awaitGuard && !awaitGuard.stillCurrent()) || !currentPage(owner) || owner.retired || owner.value.generation !== generation || owner.agentPending !== pending || pendingCancel.signal.aborted || localGrant(owner) || (owner.grant && (owner.grant.mode !== "manual" || owner.grant.web !== true))) {
            return fail("cancelled");
          }
          if (!owner.grant) {
            owner.grant = Object.freeze({ mode: "manual", web: true, hosts: Object.freeze([]), resourceHosts: Object.freeze([]), actions: Object.freeze(["navigate"] as BrowserAction[]) });
          }
          owner.agentControlled = true;
          owner.agentAbort = new AbortController();
          for (const cell of owner.cells) {
            if (cell.closing) continue;
            cell.explicitTakeover = false;
            cell.page = { ...cell.page, agentControlled: true, pausedByUser: false, agentBlockedReason: undefined };
            publish(cell);
          }
          const activeCell = [...owner.cells].find(cell => !cell.closing);
          return { ok: true, value: activeCell ? pageDto(activeCell) : null } as BrowserReply<BrowserPageDto | null>;
        } catch { return fail("permission_denied"); }
        finally {
          if (stop) pendingCancel.signal.removeEventListener("abort", stop);
          owner.value.signal.removeEventListener("abort", onOwnerAbort);
          if (owner.agentPending === pending) owner.agentPending = undefined;
        }
      })();
      return pending.promise;
    }
    if (command.kind === "open") {
      if (!permits(owner, "navigate")) return fail(policy ? "permission_denied" : "network_unavailable");
      const url = allowedUrl(owner, command.url); if (!url) return fail("blocked_url");
      if (owner.cells.size) return fail("closed");
      const grant = owner.grant;
      const abort = new AbortController(), browserId = randomUUID();
      const identity = { conversationId: ownerValue.conversationId,
        ...(ownerValue.workspaceId === undefined ? {} : { workspaceId: ownerValue.workspaceId }) };
      const context = Object.freeze({ owner: ownerValue, profile: options.profile, ...identity, browserId, generation: ownerValue.generation, signal: abort.signal });
      const cell: Cell = { owner, context, abort, attached: false, presentationRevision: 0, closing: false, failed: false,
        page: { browserId, ...identity, requestId: 0, closed: false, loading: true, url: "", pendingUrl: url, canGoBack: false, canGoForward: false, error: null } as BrowserPageDto,
        onAbort: () => {
          if (hasLiveLease(owner)) { detach(cell); return; }
          terminate(cell); void cleanup(cell);
        } };
      cells.set(browserId, cell); owner.cells.add(cell); ownerValue.signal.addEventListener("abort", cell.onAbort, { once: true });
      cell.preparing = network.prepare(context, owner.grant?.web === true ? { web: true } : owner.grant ? { hosts: owner.grant.hosts, resourceHosts: owner.grant.resourceHosts } : undefined); publish(cell);
      const prepareRequestId = cell.page.requestId, prepareRevision = cell.presentationRevision;
      let cancelPrepare!: () => void;
      let prepared: BrowserNetworkReply<BrowserNetworkBinding<S>>;
      try {
        prepared = await Promise.race([cell.preparing, new Promise<BrowserNetworkReply<BrowserNetworkBinding<S>>>(resolve => {
          cancelPrepare = () => resolve({ ok: false, code: "cancelled" });
          abort.signal.addEventListener("abort", cancelPrepare, { once: true });
          if (abort.signal.aborted) cancelPrepare();
        })]);
      } finally { abort.signal.removeEventListener("abort", cancelPrepare); }
      if (abort.signal.aborted) { void cleanup(cell); return fail("cancelled"); }
      if (!prepared.ok) { await cleanup(cell); return fail(ownerValue.signal.aborted ? "cancelled" : prepared.code); }
      cell.binding = prepared.value; cell.guest = guests.get(prepared.value.session);
      if (!usable(cell) || !cell.guest || owner.grant !== grant || cell.page.requestId !== prepareRequestId
        || (awaitGuard && (!awaitGuard.stillCurrent() || !awaitGuard.samePresentation(prepareRevision)))) {
        await cleanup(cell);
        return fail(ownerValue.signal.aborted ? "cancelled" : awaitGuard ? "cancelled" : "owner_mismatch");
      }
      registered.add(cell.guest.contents); byContents.set(cell.guest.contents, cell);
      cell.guest.installCallbacks({ allowsNavigation: target => { const allowed = usable(cell) && allowedUrl(owner, target, owner.agentBusy === true) !== null; if (!allowed) blockedNavigation(cell, target); return allowed; },
        manualInput: () => pauseForHuman(cell),
        started: (target, redirect, start) => {
          if (!usable(cell) || !allowedUrl(owner, target)) return;
          if (cell.manualRequestId !== undefined || redirect) {
            if (cell.page.loading && cell.page.pendingUrl !== target) {
              cell.connectionFailure = undefined; cell.page = { ...cell.page, pendingUrl: target }; publish(cell);
            }
            return;
          }
          if (cell.linkClick) {
            if (!start || cell.linkClick.start) cell.linkClick.invalid = true;
            else cell.linkClick.start = { identity: start, url: target, requestId: cell.page.requestId + 1 };
          }
          { cell.connectionFailure = undefined; cell.page = { ...cell.page, requestId: cell.page.requestId + 1, loading: true, pendingUrl: target, error: null,
          ...(owner.grant?.mode === "manual" ? { blockedResourceHosts: [], blockedNavigationUrl: undefined, blockedRequest: false } : {}) }; publish(cell); } },
        changed: () => snapshot(cell), failed: (code, url) => { cell.observation = undefined; if (usable(cell) && cell.manualRequestId === undefined) {
          if (url !== undefined && url !== cell.page.pendingUrl) return;
          if (cell.linkClick) cell.linkClick.invalid = true;
          const error = code === -111 ? cell.connectionFailure ?? "load_failed" : "load_failed";
          cell.connectionFailure = undefined; cell.page = { ...cell.page, loading: false, pendingUrl: null, error }; publish(cell);
        } },
        destroyed: () => { if (!cell.closing) void cleanup(cell); } });
      return navigate(cell, url, undefined, awaitGuard);
    }
    const cell = cells.get(command.browserId);
    if (!cell || cell.closing) return fail("closed"); if (cell.owner !== owner) return fail("owner_mismatch");
    if (command.kind === "close") {
      clearPermission(owner);
      const closed = await cleanup(cell); return closed.ok ? { ok: true, value: Object.freeze({ ...cell.page }) } : closed;
    }
    if (!usable(cell) || !cell.guest) return fail("owner_mismatch");
    if (command.kind === "resume-agent") {
      if (awaitGuard || !currentPage(owner) || !presented(cell) || !canResumePausedCell(cell)) return fail("permission_denied");
      if (cell.page.pausedByUser) {
        invalidateObservation(cell);
        cell.explicitTakeover = false;
        cell.page = { ...cell.page, pausedByUser: false, agentBlockedReason: "observe_required" };
        publish(cell);
      }
      return { ok: true, value: pageDto(cell) };
    }
    if (command.kind === "take-over-agent") {
      const canInterruptBusy = isAgentWorkspaceGrant(owner);
      if (awaitGuard || (!canInterruptBusy && owner.agentBusy) || !permits(owner, "navigate") || !pauseForHuman(cell, true)) return fail("permission_denied");
    } else if (!awaitGuard && (command.kind === "navigate" || command.kind === "history" || command.kind === "stop")) {
      pauseForHuman(cell);
    }
    if (command.kind === "stop" || command.kind === "take-over-agent") {
      if (!permits(owner, "navigate")) return fail("permission_denied");
      if (!cell.page.loading) return { ok: true, value: pageDto(cell) };
      const requestId = cell.page.requestId + 1;
      cell.manualRequestId = requestId;
      cell.observation = undefined; cell.connectionFailure = undefined;
      try {
        if (cell.navigation) cell.navigation.abort(); else cell.guest.stop();
        if (cell.failed) throw new Error("browser stop failed");
        const native = cell.guest.snapshot();
        cell.page = { ...cell.page, requestId, loading: false, pendingUrl: null, error: null,
          url: allowedUrl(owner, native.url) ?? cell.page.url, canGoBack: native.canGoBack, canGoForward: native.canGoForward };
        publish(cell); return { ok: true, value: Object.freeze({ ...cell.page }) };
      } catch {
        cell.failed = true;
        clearPermission(owner);
        const closed = await cleanup(cell);
        return fail(closed.ok ? "load_failed" : "cleanup_failed");
      }
      finally { if (cell.manualRequestId === requestId) cell.manualRequestId = undefined; }
    }
    if (command.kind === "navigate") { if (!permits(owner, "navigate")) return fail("permission_denied"); const url = allowedUrl(owner, command.url, Boolean(awaitGuard)); return url ? navigate(cell, url, undefined, awaitGuard) : fail("blocked_url"); }
    if (command.kind === "history") {
      if (!permits(owner, "navigate")) return fail("permission_denied");
      const native = cell.guest.snapshot();
      if ((command.action === "back" && !native.canGoBack) || (command.action === "forward" && !native.canGoForward) || !cell.page.url) return fail("closed");
      return navigate(cell, cell.page.url, command.action, awaitGuard);
    }
    if (command.bounds === null || !hostVisible(owner)) detach(cell);
    else {
      const [width, height] = ownerValue.host.getContentSize(), left = Math.trunc(command.bounds.x), top = Math.trunc(command.bounds.y);
      const x = Math.max(0, Math.min(width, left)), y = Math.max(0, Math.min(height, top));
      const bounds = { x, y, width: Math.max(0, Math.min(width, left + Math.trunc(command.bounds.width)) - x), height: Math.max(0, Math.min(height, top + Math.trunc(command.bounds.height)) - y) };
      if (!bounds.width || !bounds.height) detach(cell);
      else {
        if (!usable(cell)) return fail("owner_mismatch");
        // The first attach of a new page is its normal start, not a return to it; later re-attach or resize invalidates.
        if (cell.lastBounds && (!cell.attached || cell.lastBounds.width !== bounds.width || cell.lastBounds.height !== bounds.height)) {
          invalidateObservation(cell);
        }
        cell.lastBounds = bounds;
        const reattaching = !cell.attached;
        cell.guest.setBounds(bounds); cell.guest.attach(ownerValue.host); cell.attached = true;
        // The page is visible again, so the "switch back" notice has done its job. Clearing it now lets the panel
        // settle its size before the agent observes, instead of the notice vanishing after a fresh snapshot.
        if (reattaching && cell.page.agentBlockedReason !== undefined) {
          cell.page = { ...cell.page, agentBlockedReason: undefined };
          publish(cell);
        }
      }
    }
    return { ok: true, value: Object.freeze({ ...cell.page }) };
  }
  async function resolveOwner(event: BrowserInvokeEvent): Promise<BrowserReply<Owner>> {
    const host = [...hosts.values()].find(h => h.host.webContents === event.sender);
    if (!host || event.senderFrame !== host.host.webContents.mainFrame || stopping) return fail("owner_mismatch");
    let value: TrustedBrowserOwner | null; try { value = host.resolveOwner(event); } catch { return fail("owner_mismatch"); }
    if (!value || !validOwner(value, host) || retired.has(value)) return fail(value?.signal.aborted ? "cancelled" : "owner_mismatch");
    if (host.current?.value !== value) {
      if (host.transitioning || value.generation <= host.lastGeneration) return fail("owner_mismatch");
      host.transitioning = true;
      try {
        if (host.current) {
          const old = host.current;
          if (hasLiveLease(old)) {
            for (const cell of old.cells) detach(cell);
            host.current = undefined;
          } else {
            revoke(old.value);
            const result = await closeOwner(old);
            if (!result.ok) return result;
          }
        }
        if (hosts.get(host.host) !== host || !validOwner(value, host) || host.resolveOwner(event) !== value) return fail("owner_mismatch");
        const leased = value.workspaceId === undefined && value.conversationId ? leasedSlots.get(value.conversationId) : undefined;
        if (leased && hasLiveLease(leased)) {
          if (leased.host !== host && leased.host.current === leased) return fail("owner_mismatch");
          for (const cell of leased.cells) {
            leased.value.signal.removeEventListener("abort", cell.onAbort);
            value.signal.addEventListener("abort", cell.onAbort, { once: true });
          }
          leased.value = value;
          leased.host = host;
          leased.event = event;
          leased.retired = false;
          leased.validGenerations.add(value.generation);
          host.current = leased;
          host.lastGeneration = value.generation;
          owners.set(value, leased);
        } else {
          const owner: Owner = { value, host, event, retired: false, cells: new Set(), validGenerations: new Set([value.generation]) };
          host.current = owner;
          host.lastGeneration = value.generation;
          owners.set(value, owner);
        }
      } finally { host.transitioning = false; }
    }
    return { ok: true, value: host.current! };
  }
  async function dispatch(event: BrowserInvokeEvent, input: unknown, consentCurrent?: () => boolean): Promise<BrowserReply<BrowserPageDto | null>> {
    const resolved = await resolveOwner(event); return resolved.ok ? execute(resolved.value.value, input, consentCurrent ? {stillCurrent:consentCurrent, samePresentation:consentCurrent} : undefined) : resolved;
  }
  /** Runs a window-browser tool against this service's page. Only an ordinary-browsing manual page qualifies: a
   * host-limited, private-network or Agent grant gets `permission_denied`. */
  async function useTab<T>(event: BrowserInvokeEvent, run: (target: BrowserToolTarget) => Promise<T>): Promise<BrowserToolReply<T>> {
    const fault = (code: BrowserToolErrorCode): BrowserToolReply<never> => ({ ok: false, code });
    const resolved = await resolveOwner(event);
    if (!resolved.ok) return fault(resolved.code === "cancelled" || resolved.code === "closed" || resolved.code === "permission_denied" ? resolved.code : "owner_mismatch");
    const owner = resolved.value, cell = [...owner.cells].find(candidate => !candidate.closing);
    if (!cell) return fault("closed");
    if (!usable(cell) || !cell.guest) return fault("owner_mismatch");
    if (owner.grant?.mode !== "manual" || owner.grant.web !== true) return fault("permission_denied");
    const tools = cell.guest.tools; if (!tools) return fault("unsupported");
    let value: T;
    try { value = await run({ key: cell.guest, tools, host: owner.value.host, url: cell.page.url }); } catch { return fault("failed"); }
    return usable(cell) ? { ok: true, value } : fault("cancelled");
  }
  async function dispatchPermission(event: BrowserInvokeEvent, input: unknown): Promise<BrowserReply<BrowserPermissionDto>> {
    const resolved = await resolveOwner(event); if (!resolved.ok) return resolved;
    const owner = resolved.value;
    if (!policy || !input || typeof input !== "object") return fail("permission_denied");
    const command = input as Record<string, unknown>;
    if (command.kind === "get") return { ok: true, value: permissionDto(owner) };
    if (command.kind === "revoke") {
      // Cleanup from an old renderer scope cannot revoke the newly active conversation.
      if (owner.value.workspaceId !== undefined) {
        if (command.conversationId !== undefined || (command.workspaceId !== undefined && command.workspaceId !== owner.value.workspaceId)) return fail("owner_mismatch");
      } else if (command.workspaceId !== undefined || (command.conversationId !== undefined && command.conversationId !== owner.value.conversationId)) return fail("owner_mismatch");
      const generation = owner.value.generation;
      detachLeaseFromOwner(owner, true);
      clearPermission(owner); const closed = await closeOwner(owner); if (!closed.ok) return closed;
      return currentPage(owner) && owner.value.generation === generation ? { ok: true, value: permissionDto(owner) } : fail("owner_mismatch");
    }
    if (command.kind !== "request" || !currentPage(owner)) return fail("permission_denied");
    const scope = parseScope(command.scope, owner); if (!scope) return fail("permission_denied");
    if (owner.pending) {
      if (equalScope(owner.pending.scope, scope)) return owner.pending.promise;
      if (!manualBrowsing) return fail("permission_denied");
    }
    if (owner.grant && equalScope(owner.grant, scope)) return { ok: true, value: permissionDto(owner) };
    clearPermission(owner);
    const generation = owner.value.generation;
    const initialCell = [...owner.cells].find(cell => !cell.closing);
    const initialRequestId = initialCell?.page.requestId;
    const pending: PendingPermission = { id: randomUUID(), scope, cancel: new AbortController(), promise: undefined! };
    owner.pending = pending;
    const cancel = () => pending.cancel.abort(); owner.value.signal.addEventListener("abort", cancel, { once: true });
    pending.promise = (async () => {
      let stop: (() => void) | undefined;
      const stillCurrent = () => currentPage(owner) && !owner.retired && owner.value.generation === generation
        && owner.pending === pending && !pending.cancel.signal.aborted;
      const samePresentation = () => hostVisible(owner) || currentPage(owner);
      try {
        const closed = await closeOwner(owner); if (!closed.ok) return closed;
        if (!stillCurrent() || !samePresentation() || owner.cells.size > 0
          || (initialCell && initialCell.page.requestId === initialRequestId)) return fail("cancelled");
        const approved = await Promise.race([options.confirmPermission!(owner.value, scope, pending.cancel.signal), new Promise<boolean>(resolve => {
          stop = () => resolve(false); pending.cancel.signal.addEventListener("abort", stop, { once: true });
          if (pending.cancel.signal.aborted) stop();
        })]);
        if (!stillCurrent() || !samePresentation() || owner.cells.size > 0) return fail("cancelled");
        owner.pending = undefined; owner.denied = approved !== true;
        if (approved === true) owner.grant = scope;
        return { ok: true, value: permissionDto(owner) } as BrowserReply<BrowserPermissionDto>;
      } catch { return fail("permission_denied"); }
      finally {
        if (stop) pending.cancel.signal.removeEventListener("abort", stop); owner.value.signal.removeEventListener("abort", cancel);
        if (owner.pending === pending) owner.pending = undefined;
      }
    })();
    return pending.promise;
  }
  function isRunLease(authority: TrustedBrowserOwner | BrowserRunLease): authority is BrowserRunLease {
    return "kind" in authority && authority.kind === "run";
  }
  async function executeAgent(authority: TrustedBrowserOwner | BrowserRunLease, input: unknown, run: TrustedBrowserRun): Promise<BrowserReply<BrowserPageDto | BrowserObservation | BrowserScrollReceipt | null>> {
    const lease = isRunLease(authority) ? authority : null;
    const owner = lease ? leasedSlots.get(lease.conversationId) : owners.get(authority as TrustedBrowserOwner);
    if (!isRunLease(authority) && authority.workspaceId !== undefined && (!owner || !isAgentWorkspaceGrant(owner))) return fail("owner_mismatch");
    const runCurrent = () => {
      try {
        if (!owner || typeof run.runId !== "string" || !run.runId
          || !(run.signal instanceof AbortSignal) || run.signal.aborted || run.isCurrent() !== true) return false;
        const isWorkspace = owner.value.workspaceId !== undefined;
        if (isWorkspace) {
          if (typeof run.conversationId !== "string" || !run.conversationId) return false;
          if (lease) return owner.lease === lease && hasLiveLease(owner) && lease.conversationId === run.conversationId && lease.runId === run.runId;
          return current(owner) && isAgentWorkspaceGrant(owner);
        }
        if (run.conversationId !== authority.conversationId) return false;
        if (lease) return owner.lease === lease && hasLiveLease(owner) && lease.runId === run.runId;
        return current(owner);
      } catch { return false; }
    };
    if (!runCurrent()) return fail(run?.signal?.aborted || authority.signal?.aborted ? "cancelled" : "owner_mismatch");
    if (!isAgentAuthorized(owner!)) return fail("permission_denied");
    const workspaceAgent = isAgentWorkspaceGrant(owner!);
    if (!input || typeof input !== "object" || Array.isArray(input)) return fail("permission_denied");
    const raw = input as Record<string, unknown>;
    const keys = raw.operation === "scroll" ? ["operation", "browserId", "snapshotId", "direction", "distance"] : ["operation", "browserId", "url", "snapshotId", "ref", "text"];
    if (raw.operation === "scroll" && (raw.direction !== "up" && raw.direction !== "down"
      || raw.distance !== undefined && raw.distance !== "small" && raw.distance !== "half" && raw.distance !== "page")) return fail("permission_denied");
    if (Object.keys(raw).some(key => !keys.includes(key)) || !["open", "navigate", "back", "forward", "reload", "observe", "click", "type", "scroll", "close"].includes(String(raw.operation))) return fail("permission_denied");
    for (const key of keys.filter(key => key !== "operation")) if (raw[key] !== undefined && typeof raw[key] !== "string") return fail("permission_denied");
    const command = raw as unknown as BrowserWorkspaceCommand;
    const action: BrowserAction = ["open", "navigate", "back", "forward", "reload"].includes(command.operation) ? "navigate" : command.operation === "close" ? "navigate" : command.operation as BrowserAction;
    if (!permits(owner!, action)) return fail("permission_denied");
    if (owner!.agentBusy) return fail("permission_denied");
    const activeCell = () => command.browserId ? cells.get(command.browserId) : [...owner!.cells].find(cell => !cell.closing);
    let cell = activeCell();
    if (command.operation !== "open" && (!cell || cell.closing)) return fail("closed");
    if (cell && cell.owner !== owner) return fail("owner_mismatch");
    if (command.operation !== "open" && (!cell || !usable(cell) || !cell.guest)) return fail("owner_mismatch");
    // close stays a cleanup path while the user holds the page (browser-owner-and-session §2.3).
    if (cell?.page.pausedByUser && command.operation !== "close") return fail("observe_required");
    const allowBgObserve = lease !== null && backgroundObserveAllowed(owner!);
    if (command.operation !== "close") {
      if (command.operation === "open") {
        if (!hostInteractive(owner!)) return fail("permission_denied");
      } else if (command.operation === "observe") {
        if (!presented(cell!) && !allowBgObserve) return fail("permission_denied");
      } else if (!hostInteractive(owner!) || !presented(cell!)) {
        // Plan (b): under a live run lease in detached/background state (session switched, hidden, minimized),
        // mutation/navigation ops settle immediately as observe_required without queuing or firing guest work.
        if (lease !== null && allowBgObserve) {
          markObserveRequired(cell!);
          return fail("observe_required");
        }
        return fail("permission_denied");
      }
    }
    const grant = owner!.grant;
    const agentAbortSignal = owner!.agentAbort?.signal;
    const stillCurrent = () => runCurrent() && owner!.grant === grant && (!workspaceAgent || isAgentWorkspaceGrant(owner!)) && (command.operation === "close" || !cell?.page.pausedByUser);
    const selectBrowserRoute = () => {
      const route = adviseCuaRoute({
        target: "builtin_browser", intent: command.operation === "observe" ? "read" : "write",
        capabilities: { browserCdp: true }, authorizations: { browserCdp: true },
      });
      logger.info(LogTag.Runtime, "desktop-control.route", { tier: route.selectedTier, reasonCode: route.reasonCode });
      return route.selectedTier === "L2_BROWSER_CDP";
    };
    let feedback: BrowserActionFeedback | undefined;
    let feedbackResult: Exclude<BrowserActionFeedback["phase"], "running"> | "cancelled" = "cancelled";
    // Only the workspace control lane has this UI. Never source labels from model data.
    const beginFeedback = () => {
      if (!workspaceAgent || !hostInteractive(owner!) || !stillCurrent()) return;
      const kind = action;
      feedback = Object.freeze({ kind, phase: "running" });
      displayFeedback(owner!, feedback);
    };
    let closeCommitted = false;
    let linkClick: LinkClick | undefined;
    const cancel = () => {
      // Once close revoked its own grant, a late abort must not touch a grant the user re-approved meanwhile.
      if (closeCommitted) return;
      if (workspaceAgent) {
        detachLeaseFromOwner(owner!, true);
        if (cell) { cell.navigation?.abort(); invalidateObservation(cell); }
        return;
      }
      detachLeaseFromOwner(owner!, true); clearPermission(owner!); for (const owned of owner!.cells) { terminate(owned); void cleanup(owned); }
    };
    run.signal.addEventListener("abort", cancel, { once: true });
    let onAbort!: () => void;
    let finishWaiting: (() => void) | undefined;
    let selfCloseCompleted = false;
    const cellSignal = command.operation === "close" ? undefined : cell?.abort.signal;
    owner!.agentBusy = true;
    try {
      const operation = (async (): Promise<BrowserReply<BrowserPageDto | BrowserObservation | BrowserScrollReceipt | null>> => {
        if (!stillCurrent()) return fail("cancelled");
        if (command.operation === "open") {
          if (!allowedUrl(owner!, command.url, true)) return fail("blocked_url");
          if (!selectBrowserRoute()) return fail("permission_denied");
          beginFeedback();
          if (workspaceAgent && cell && !cell.closing && cell.guest && usable(cell)) {
            const targetCell = cell;
            return execute(owner!.value, { kind: "navigate", browserId: targetCell.page.browserId, url: command.url }, {
              stillCurrent,
              samePresentation: (presentationRevision: number) => presented(targetCell) && targetCell.presentationRevision === presentationRevision,
            });
          }
          return execute(owner!.value, { kind: "open", url: command.url }, {
            stillCurrent,
            samePresentation: (presentationRevision: number) => hostInteractive(owner!) && [...owner!.cells].some(c => !c.closing && c.presentationRevision === presentationRevision),
          });
        }
        cell = activeCell(); if (!cell || !cell.guest || !usable(cell)) return fail("closed");
        if (command.operation === "navigate") {
          if (!allowedUrl(owner!, command.url, true)) return fail("blocked_url");
          if (!selectBrowserRoute()) return fail("permission_denied");
          beginFeedback();
          const targetCell = cell;
          return execute(owner!.value, { kind: "navigate", browserId: targetCell.page.browserId, url: command.url }, {
            stillCurrent,
            samePresentation: (presentationRevision: number) => presented(targetCell) && targetCell.presentationRevision === presentationRevision,
          });
        }
        if (["back", "forward", "reload"].includes(command.operation)) {
          if (!selectBrowserRoute()) return fail("permission_denied");
          beginFeedback();
          const targetCell = cell;
          return execute(owner!.value, { kind: "history", browserId: targetCell.page.browserId, action: command.operation }, {
            stillCurrent,
            samePresentation: (presentationRevision: number) => presented(targetCell) && targetCell.presentationRevision === presentationRevision,
          });
        }
        if (command.operation === "close") {
          // terminate() inside cleanup() runs synchronously, so the close is effective here:
          // revoke exactly this grant and lease once, before awaiting native cleanup.
          const externallyCancelled = run.signal.aborted || authority.signal.aborted || agentAbortSignal?.aborted === true;
          const closing = cleanup(cell);
          closeCommitted = true; selfCloseCompleted = true;
          clearPermission(owner!);
          detachLeaseFromOwner(owner!, true);
          const closed = await closing;
          if (externallyCancelled || run.signal.aborted) return fail("cancelled");
          if (!closed.ok) return closed;
          return { ok: true, value: Object.freeze({ ...cell.page, ...(workspaceAgent ? { agentControlled: false } : {}) }) };
        }
        const canObserveHere = command.operation === "observe" && (presented(cell) || (lease !== null && backgroundObserveAllowed(owner!)));
        const canActHere = command.operation !== "observe" && presented(cell);
        if (!canObserveHere && !canActHere) return fail("permission_denied");
        const requestId = cell.page.requestId, presentationRevision = cell.presentationRevision;
        const startedForeground = presented(cell);
        const samePresentation = () => (startedForeground ? presented(cell!) : backgroundObserveAllowed(owner!)) && cell!.presentationRevision === presentationRevision;
        if (cell.page.loading) {
          if (command.operation !== "observe") return fail("page_loading");
          // A click receipt can precede arrival. Wait only on the same page's
          // existing state events; never navigate, replay the click or grant access.
          const waiting = cell;
          await new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(timer);
              if (waiting.notifyObserver === changed) waiting.notifyObserver = undefined;
              finishWaiting = undefined;
              resolve();
            };
            const changed = () => {
              if (!waiting.page.loading || waiting.page.error || waiting.page.requestId !== requestId
                || waiting.presentationRevision !== presentationRevision) done();
            };
            const timer = setTimeout(done, 2_000);
            waiting.notifyObserver = changed;
            finishWaiting = done;
          });
          if (authority.signal.aborted || agentAbortSignal?.aborted || !stillCurrent() || !usable(cell) || !samePresentation() || cell.page.requestId !== requestId) return fail("cancelled");
          if (cell.page.error) return fail(cell.page.error);
          if (cell.page.loading) return fail("page_loading");
        }
        // Native load failures leave the last committed URL in the address bar.
        // Do not hand that previous document to the model as the requested result.
        if (command.operation === "observe") {
          const failure = loadFailure(cell);
          if (failure) return fail(failure);
        }
        if (!allowedUrl(owner!, cell.page.url, true)) return fail(workspaceAgent ? "blocked_url" : "permission_denied");
        const domHosts = workspaceAgent ? undefined : grant!.hosts;
        if (command.operation === "observe") {
          if (!cell.guest.observe) return fail("network_unavailable");
          if (!selectBrowserRoute()) return fail("permission_denied");
          beginFeedback();
          const value = await cell.guest.observe(domHosts);
          if (authority.signal.aborted || agentAbortSignal?.aborted || !stillCurrent() || !usable(cell) || !samePresentation() || cell.page.requestId !== requestId || value.url !== cell.page.url) {
            invalidateObservation(cell);
            return fail("cancelled");
          }
          const failure = loadFailure(cell);
          if (failure) return fail(failure);
          if (cell.page.agentBlockedReason !== undefined) {
            cell.page = { ...cell.page, agentBlockedReason: undefined };
            publish(cell);
          }
          cell.observation = { value, requestId, runId: run.runId, foreground: startedForeground };
          return { ok: true, value };
        }
        const observed = cell.observation;
        if (!observed || !observed.foreground || observed.requestId !== requestId || observed.runId !== run.runId || observed.value.snapshotId !== command.snapshotId) {
          invalidateObservation(cell);
          return fail(lease !== null ? "observe_required" : "permission_denied");
        }
        if (command.operation === "scroll") {
          // Single visible-document action: consume the same foreground observation used for click/type.
          if (!cell.guest.scroll || !command.direction || !selectBrowserRoute()) return fail("permission_denied");
          cell.observation = undefined;
          if (!stillCurrent() || !samePresentation() || cell.page.requestId !== requestId) return fail("cancelled");
          // Scrolling invalidates old points before native work, regardless
          // of whether a later receipt can confirm movement.
          try { cell.guest.clearActionMarker?.(); } catch { /* presentation is optional */ }
          beginFeedback();
          let receipt: BrowserScrollReceipt | null;
          try {
            receipt = await cell.guest.scroll({ kind: "scroll", snapshotId: observed.value.snapshotId, url: observed.value.url,
              direction: command.direction, distance: command.distance });
          } catch {
            // The guest may have moved before losing its native result. Never
            // report a load failure or replay the action; check the same authority below.
            receipt = null;
          }
          if (!stillCurrent() || !usable(cell) || !samePresentation() || cell.page.requestId !== requestId) return fail("cancelled");
          return receipt ? { ok: true, value: receipt } : fail("scroll_unconfirmed");
        }
        const selected = observed.value.elements.find(element => element.ref === command.ref);
        if (!selected || !cell.guest.act
          || (command.operation === "type" && (typeof command.text !== "string" || command.text.length > 4000))) return fail("permission_denied");
        cell.observation = undefined;
        if (!stillCurrent() || !samePresentation() || cell.page.requestId !== requestId) return fail("cancelled");
        if (!selectBrowserRoute()) return fail("permission_denied");
        if (command.operation === "click" && selected.tag === "a" && selected.href !== undefined) {
          linkClick = {}; cell.linkClick = linkClick;
        }
        beginFeedback();
        let visualTarget: BrowserVisualTarget | undefined;
        const acted = await cell.guest.act({ kind: command.operation as "click" | "type", snapshotId: observed.value.snapshotId, ref: command.ref!, text: command.text, url: observed.value.url, hosts: domHosts },
          feedback ? target => { visualTarget = target; } : undefined);
        // All original authority/presentation checks still apply. Only a single
        // exact native start witnessed by this link's own click accounts for
        // the requestId change; no unrelated navigation earns this receipt.
        const started = linkClick?.start;
        const ownNavigation = typeof acted === "object" && acted.ok === true && cell.linkClick === linkClick
          && !linkClick?.invalid && started !== undefined && started.identity === acted.navigation.start
          && started.url === acted.navigation.url && started.requestId === requestId + 1
          && started.requestId === cell.page.requestId && !cell.page.error && allowedUrl(owner!, started.url, true) !== null;
        if (!stillCurrent() || !usable(cell) || !samePresentation() || linkClick?.invalid
          || (cell.page.requestId !== requestId && !ownNavigation) || (typeof acted === "object" && !ownNavigation)) {
          invalidateObservation(cell);
          return fail("cancelled");
        }
        // A navigation or loss of presentation makes the old document's coordinates stale.
        if (acted && visualTarget && feedback && owner!.agentFeedback === feedback && !ownNavigation && !cell.page.loading && !cell.page.error) {
          try { cell.guest.showActionMarker?.(command.operation as "click" | "type", visualTarget); } catch { /* result unaffected */ }
        }
        return acted ? { ok: true, value: pageDto(cell) } : fail("permission_denied");
      })();
      const result = await Promise.race([operation, new Promise<BrowserReply<never>>(resolve => {
        onAbort = () => { if (!selfCloseCompleted || run.signal.aborted) resolve(fail("cancelled")); };
        run.signal.addEventListener("abort", onAbort, { once: true }); authority.signal.addEventListener("abort", onAbort, { once: true }); cellSignal?.addEventListener("abort", onAbort, { once: true }); agentAbortSignal?.addEventListener("abort", onAbort, { once: true });
        if (run.signal.aborted || authority.signal.aborted || cellSignal?.aborted || agentAbortSignal?.aborted) onAbort();
      })]);
      if (!selfCloseCompleted && !runCurrent()) { cancel(); return fail(run.signal.aborted || authority.signal.aborted || agentAbortSignal?.aborted ? "cancelled" : "owner_mismatch"); }
      // Closing intentionally consumes its grant.
      const settled = command.operation === "close" || owner!.grant === grant ? result : fail("cancelled");
      feedbackResult = settled.ok ? "done" : settled.code === "cancelled" ? "cancelled"
        : settled.code === "scroll_unconfirmed" ? "unconfirmed" : "failed";
      if (command.operation === "scroll" && settled.ok && settled.value && "outcome" in settled.value) {
        // A legitimate end-of-page / unscrollable receipt is not a movement.
        feedbackResult = settled.value.outcome === "moved" ? "done" : settled.value.outcome;
      }
      return settled;
    } catch { feedbackResult = run.signal.aborted ? "cancelled" : "failed"; return fail(run.signal.aborted ? "cancelled" : "load_failed"); }
    finally {
      if (feedback && owner!.agentFeedback === feedback) {
        if (feedbackResult === "cancelled" || !stillCurrent() || !hostInteractive(owner!)) clearActionFeedback(owner!);
        else {
          if (feedbackResult === "failed" || feedbackResult === "unconfirmed") clearActionFeedback(owner!);
          displayFeedback(owner!, Object.freeze({ kind: feedback.kind, phase: feedbackResult }));
        }
      } else if (!feedback && workspaceAgent) clearActionFeedback(owner!);
      finishWaiting?.(); if (linkClick && cell?.linkClick === linkClick) cell.linkClick = undefined; owner!.agentBusy = false; run.signal.removeEventListener("abort", cancel); if (onAbort) { run.signal.removeEventListener("abort", onAbort); authority.signal.removeEventListener("abort", onAbort); cellSignal?.removeEventListener("abort", onAbort); agentAbortSignal?.removeEventListener("abort", onAbort); } }
  }
  function registerHost(host: BrowserHostPort, resolveOwner: Host["resolveOwner"]): () => void {
    if (stopping || hosts.has(host) || host.isDestroyed()) throw new Error("browser host unavailable");
    const detachGuests = () => { for (const cell of entry.current?.cells ?? []) detach(cell); };
    const hidden = () => { entry.visible = false; detachGuests(); };
    const minimized = () => { entry.minimized = true; detachGuests(); };
    const restored = () => { entry.minimized = false; };
    const blurred = () => {
      entry.focused = false;
      for (const cell of entry.current?.cells ?? []) invalidateObservation(cell);
    };
    const shown = () => { entry.visible = true; };
    const focused = () => { entry.focused = true; };
    const closed = () => { void closeHost(host); };
    const entry: Host = { host, resolveOwner, transitioning: false, lastGeneration: -1, overlay: false, visible: host.isVisible(), minimized: host.isMinimized?.() ?? false, focused: host.isFocused(), detach: () => {
      host.removeListener("closed", closed); host.removeListener("hide", hidden); host.removeListener("minimize", minimized); host.removeListener("restore", restored); host.removeListener("blur", blurred); host.removeListener("show", shown); host.removeListener("focus", focused); host.webContents.removeListener("destroyed", closed);
    } };
    hosts.set(host, entry); host.on("closed", closed); host.on("hide", hidden); host.on("minimize", minimized); host.on("restore", restored); host.on("blur", blurred); host.on("show", shown); host.on("focus", focused); host.webContents.on("destroyed", closed);
    return () => { void closeHost(host); };
  }
  async function closeHost(host: BrowserHostPort, signal?: AbortSignal): Promise<BrowserReply<null>> {
    const entry = hosts.get(host); if (!entry) return { ok: true, value: null };
    hosts.delete(host); entry.detach();
    const currentOwner = entry.current;
    entry.current = undefined;
    let decision: { revokeAllLeases?: boolean; affectedConversations?: readonly string[] } | void;
    try { decision = hostClosePolicy?.(host); } catch { decision = { revokeAllLeases: true }; }
    if (decision?.revokeAllLeases) {
      revokeAllLeases();
    } else if (decision?.affectedConversations) {
      for (const conversationId of decision.affectedConversations) {
        revokeConversation(conversationId);
      }
    }
    if (!currentOwner) return { ok: true, value: null };
    if (hasLiveLease(currentOwner)) {
      for (const cell of currentOwner.cells) detach(cell);
      return { ok: true, value: null };
    }
    revoke(currentOwner.value); return closeOwner(currentOwner, signal);
  }
  function revokeAll(): void {
    stopping = true;
    for (const owner of [...leasedSlots.values()]) { detachLeaseFromOwner(owner, true); clearPermission(owner); }
    for (const host of hosts.values()) if (host.current) { detachLeaseFromOwner(host.current, true); clearPermission(host.current); }
    for (const cell of cells.values()) terminate(cell);
    network.revokeAll();
  }
  async function dispose(signal?: AbortSignal): Promise<BrowserReply<null>> {
    revokeAll(); for (const entry of hosts.values()) entry.detach(); hosts.clear();
    const results = await Promise.all([...cells.values()].map(cell => cleanup(cell, signal))), result = await network.disposeAll(signal);
    return result.ok && results.every(r => r.ok) ? { ok: true, value: null } : fail("cleanup_failed");
  }
  return Object.freeze({ registerHost, dispatch, dispatchPermission, useTab, execute, executeAgent, attachRunLease, releaseRunLease, detachPageOwner, revoke, revokeConversation, revokeAllLeases, revokeAll, closeHost, dispose,
    setHostClosePolicy(policy: BrowserServiceOptions<S>["onHostClosed"]) { hostClosePolicy = policy; },
    isEnabled: () => (gateOpen || !!policy) && !stopping,
    isAgentControlled: () => { for (const entry of hosts.values()) if (entry.current && isAgentWorkspaceGrant(entry.current)) return true; return false; },
    disableAgent: () => { for (const entry of hosts.values()) if (entry.current) disableOwnerAgent(entry.current); },
    isRegisteredBrowser: (contents: object) => registered.has(contents),
    credentialsFor: (contents: object, challenge: ProxyChallenge) => { const cell = byContents.get(contents); return cell && usable(cell) && cell.guest?.contents === contents ? cell.binding?.credentialsFor(cell.guest.contents, challenge) ?? null : null; },
    setTrustedOverlay(host: BrowserHostPort, visible: boolean) { const entry = hosts.get(host); if (!entry) return; entry.overlay = visible; if (visible) for (const cell of entry.current?.cells ?? []) detach(cell); },
  });
}
