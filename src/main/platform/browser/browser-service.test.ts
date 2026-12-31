import * as cuaRouting from "../computer-use/cua-route-advisor";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createBrowserService, type BrowserGuestPort, type BrowserHostPort, type TrustedBrowserOwner } from "./browser-service";
import type { BrowserSessionPort } from "./browser-network-binding";
import type { ConnectProxy } from "./authenticated-connect-proxy";
import { registerManualBrowserHostOwner } from "./browser-host-owner";
import { createActiveChatTargetRegistry } from "../interaction/active-chat-target";
import type { WebContents } from "electron";

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function fixture(gateOpen = true, confirmPermission?: () => Promise<boolean>, manualBrowsing = false, windowOwned = false, agentSiteSelection = false) {
  const profile = {}, abort = new AbortController(), effects: string[] = [], frames = new EventEmitter();
  const topFrame = {}, hostEvents = new EventEmitter();
  const host: BrowserHostPort = Object.assign(hostEvents, { webContents: Object.assign(frames, { id: 10, mainFrame: topFrame, isDestroyed: () => false }),
    isDestroyed: () => false, isVisible: () => true, isFocused: () => true, getContentSize: (): [number, number] => [800, 600], contentView: { addChildView: () => {}, removeChildView: () => {} } });
  let owner: TrustedBrowserOwner = Object.freeze({ host, topFrame, profile, conversationId: "a", ownerSessionId: "manual-a", generation: 1, signal: abort.signal });
  const sender = { sender: host.webContents, senderFrame: topFrame };
  const sessions: object[] = [], guests: BrowserGuestPort<object>[] = [], changed: unknown[] = [];
  const callbacks: Parameters<BrowserGuestPort<object>["installCallbacks"]>[0][] = [];
  const requests: Array<(request: import("./browser-request-policy").BrowserRequestDetails) => boolean> = [];
  let nextLoad = async () => {};
  let nextProxy = async () => {};
  let nextObservation = async () => {};
  let nextAction = async () => {};
  let proxyOwner: Parameters<import("./browser-domain-proxy").BrowserProxyFactory>[0];
  const service = createBrowserService({ profile, gateOpen, manualBrowsing, agentSiteSelection, ...(confirmPermission ? { permissionPolicy: { hosts: ["example.com", "github.com"], actions: ["navigate", "observe", "click", "type"] }, confirmPermission } : {}), onChanged: (_owner, state) => changed.push(state),
    createSession: () => {
      const session = {}; sessions.push(session); effects.push("session");
      const port: BrowserSessionPort<object> = { session, persistent: false,
        installRequestHandler: handler => { requests.push(handler); effects.push("deny"); }, denyPermissions: () => { effects.push("permissions"); },
        setProxy: async () => { effects.push("setProxy"); await nextProxy(); }, closeAllConnections: async () => { effects.push("connections"); },
        clearStorageData: async () => { effects.push("storage"); }, clearCache: async () => { effects.push("cache"); },
        clearAuthCache: async () => { effects.push("auth"); }, clearHostResolverCache: async () => { effects.push("resolver"); }, runningWorkerCount: () => 0 };
      return port;
    },
    createView: (session) => {
      effects.push("view"); let destroyed = false, url = "";
      const contents = { id: 20 + guests.length, session, isDestroyed: () => destroyed };
      const guest: BrowserGuestPort<object> = { contents,
        observe: async () => { effects.push("observe"); await nextObservation(); return { snapshotId: "observed", url, title: "Example", text: "Public text", elements: [{ ref: "1", tag: "button", role: "button", name: "Count" }] }; },
        act: async input => { effects.push(input.kind + ":" + ("ref" in input ? input.ref : "")); await nextAction(); return true; },
        loadURL: async (target) => { effects.push("load:" + target); await nextLoad(); url = target; },
        history: async action => { effects.push(action); }, snapshot: () => ({ url, canGoBack: true, canGoForward: false }),
        stop: () => { effects.push("stop"); }, attach: () => { effects.push("attach"); }, detach: () => { effects.push("detach"); },
        setBounds: bounds => { effects.push("bounds:" + JSON.stringify(bounds)); },
        destroy: () => { effects.push("destroy"); destroyed = true; }, installCallbacks: next => { callbacks.push(next); } };
      guests.push(guest); return guest;
    },
    proxyFactory: async input => { proxyOwner = input; return { endpoint: { host: "127.0.0.1", port: 1234, realm: "fixture" }, credentialsFor: () => ({ username: "opaque", password: "opaque" }), revoke: async () => { effects.push("proxyRevoke"); } } satisfies ConnectProxy; },
    cleanupTimeoutMs: 100, workerStopTimeoutMs: 30,
  });
  const manualHost = windowOwned ? registerManualBrowserHostOwner({ host, profile, service }) : undefined;
  if (!manualHost) service.registerHost(host, () => owner);
  return { service, host, sender, profile, abort, effects, guests, sessions, changed, callbacks, requests, owner: () => manualHost?.getCurrentOwner() ?? owner,
    beginConnection: (host: string) => proxyOwner?.beginConnection?.(host),
    swap: () => { owner = Object.freeze({ ...owner, conversationId: "b", ownerSessionId: "manual-b", generation: 2 }); },
    delayAction: (operation: () => Promise<void>) => { nextAction = operation; },
    delayObservation: (operation: () => Promise<void>) => { nextObservation = operation; },
    delayLoad: (operation: () => Promise<void>) => { nextLoad = operation; }, delayProxy: (operation: () => Promise<void>) => { nextProxy = operation; } };
}

async function showPage(f: ReturnType<typeof fixture>): Promise<void> {
  const page = await f.service.dispatch(f.sender, { kind: "get" });
  if (!page.ok || !page.value) throw new Error("missing page");
  expect(await f.service.dispatch(f.sender, { kind: "layout", browserId: page.value.browserId,
    bounds: { x: 0, y: 0, width: 300, height: 200 } })).toMatchObject({ ok: true });
}

describe("manual window workspace with the real network/domain controller", () => {
  it("does not pick a precise cause when same-host connection failures disagree", async () => {
    const f = fixture(); f.delayLoad(async () => {
      f.beginConnection("example.com")?.("restricted_address"); f.beginConnection("example.com")?.("dns_failed");
      throw Object.assign(Error("failed"), { errno: -111 });
    });
    try { expect(await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" })).toEqual({ ok: false, code: "load_failed" }); }
    finally { await f.service.dispose(); }
  });
  it("propagates the diagnostic through executeAgent and ignores non-tunnel native failures", async () => {
    const f = fixture(false, async () => true);
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { hosts: ["example.com"], actions: ["navigate"] } });
    f.delayLoad(async () => { f.beginConnection("example.com")?.("connection_failed"); throw Object.assign(Error("secret"), { errno: -111 }); });
    const run = { conversationId: "a", runId: "run", signal: new AbortController().signal, isCurrent: () => true };
    try {
      expect(await f.service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run)).toEqual({ ok: false, code: "connection_failed" });
      f.callbacks[0].started("https://example.com/link"); f.beginConnection("example.com")?.("restricted_address");
      f.callbacks[0].failed(-202, "https://example.com/link");
      expect(f.changed.at(-1)).toMatchObject({ error: "load_failed" });
      f.callbacks[0].started("https://example.com/retry"); f.beginConnection("example.com")?.("dns_timeout");
      f.callbacks[0].failed(-111, "https://example.com/obsolete");
      expect(f.changed.at(-1)).toMatchObject({ loading: true, error: null });
      f.callbacks[0].failed(-111, "https://example.com/retry");
      expect(f.changed.at(-1)).toMatchObject({ loading: false, error: "dns_timeout" });
    } finally { await f.service.dispose(); }
  });
  it.each(["navigate", "history"])("tracks approved cross-host targets during %s", async kind => {
    const f = fixture();
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("missing page");
    const failed = async () => {
      f.callbacks[0].started("https://github.com/");
      f.beginConnection("github.com")?.("dns_failed");
      throw Object.assign(Error("private"), { errno: -111 });
    };
    f.delayLoad(failed); f.guests[0].history = failed;
    try {
      expect(await f.service.dispatch(f.sender, { kind, browserId: opened.value.browserId, url: "https://example.com/next", action: "back" })).toEqual({ ok: false, code: "dns_failed" });
    } finally { await f.service.dispose(); }
  });
  it.each([true, false])("keeps precise tunnel errors and clears them on recovery (manual=%s)", async manual => {
    const f = fixture(false, async () => true, manual, manual);
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: manual ? { mode: "manual", web: true, hosts: [], actions: ["navigate"] } : { hosts: ["example.com"], actions: ["navigate"] } });
    f.delayLoad(async () => { f.beginConnection("example.com")?.("restricted_address"); throw Object.assign(new Error("secret"), { code: "ERR_TUNNEL_CONNECTION_FAILED" }); });
    expect(await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/?private=query" })).toEqual({ ok: false, code: "restricted_address" });
    const page = await f.service.dispatch(f.sender, { kind: "get" }); if (!page.ok || !page.value) throw Error("missing page");
    expect(page.value.error).toBe("restricted_address"); f.delayLoad(async () => {});
    expect(await f.service.dispatch(f.sender, { kind: "navigate", browserId: page.value.browserId, url: "https://example.com/" })).toMatchObject({ ok: true, value: { error: null } }); await f.service.dispose();
  });
  it("ignores previous-request diagnostics after a new same-host navigation starts", async () => {
    const f = fixture(); await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    let stale: ((code: import("../../../shared/manual-browser").BrowserConnectionError) => void) | undefined;
    const hold = deferred<void>(); f.delayLoad(async () => { stale = f.beginConnection("example.com"); await hold.promise; });
    const page = await f.service.dispatch(f.sender, { kind: "get" }); if (!page.ok || !page.value) throw Error("missing page");
    const older = f.service.dispatch(f.sender, { kind: "navigate", browserId: page.value.browserId, url: "https://example.com/old" });
    await vi.waitFor(() => expect(stale).toBeTypeOf("function"));
    f.delayLoad(async () => { stale?.("restricted_address"); throw Object.assign(Error("failed"), { code: "ERR_TUNNEL_CONNECTION_FAILED" }); });
    expect(await f.service.dispatch(f.sender, { kind: "navigate", browserId: page.value.browserId, url: "https://example.com/new" })).toEqual({ ok: false, code: "load_failed" });
    hold.resolve(); await older; await f.service.dispose();
  });
  it("can obtain native site consent and browse without an active conversation", async () => {
    const f = fixture(false, async () => true, true, true);
    const owner = f.owner();
    expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true,
      value: { conversationId: null, workspaceId: owner.workspaceId, status: "required" } });
    expect(f.sessions).toHaveLength(0);
    expect(await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() })).toMatchObject({ ok: true, value: { status: "granted" } });
    expect(await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/" })).toMatchObject({ ok: true,
      value: { conversationId: null, workspaceId: owner.workspaceId, url: "https://public.example/" } });
    expect(f.sessions).toHaveLength(1); await f.service.dispose();
  });
  it("preserves the native page, lease and history across conversation/mode changes and hides", async () => {
    const f = fixture(false, async () => true, true, true), targets = createActiveChatTargetRegistry();
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/article" });
    expect(opened.ok).toBe(true); if (!opened.ok || !opened.value) throw Error("missing page");
    const guest = f.guests[0], before = [...f.effects];
    for (const mode of ["chat", "work", "code"] as const) {
      targets.setActive({ sender: f.host.webContents as unknown as WebContents, sessionId: mode, mode, rendererTargetId: "r" });
      expect(await f.service.dispatch(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: opened.value });
    }
    targets.clearActive(f.host.webContents as unknown as WebContents); targets.notifySessionDeleted("code");
    (f.host as unknown as EventEmitter).emit("hide"); (f.host as unknown as EventEmitter).emit("blur");
    expect(f.guests[0]).toBe(guest); expect(f.sessions).toHaveLength(1);
    expect(f.effects.slice(before.length)).not.toContain("destroy"); expect(f.effects.slice(before.length)).not.toContain("storage");
    expect(f.callbacks[0].allowsNavigation("https://public.example/next")).toBe(true);
    expect(await f.service.dispatch(f.sender, { kind: "history", browserId: opened.value.browserId, action: "back" })).toMatchObject({ ok: true });
    targets.dispose(); await f.service.dispose();
  });
  it("never grants Agent access to a window workspace or lets an old conversation revoke it", async () => {
    const f = fixture(false, async () => true, true, true), owner = f.owner();
    expect(await f.service.dispatchPermission(f.sender, { kind: "request", scope })).toEqual({ ok: false, code: "permission_denied" });
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/" });
    expect(opened.ok).toBe(true);
    expect(await f.service.dispatchPermission(f.sender, { kind: "revoke", conversationId: "a" })).toEqual({ ok: false, code: "owner_mismatch" });
    expect(await f.service.dispatchPermission(f.sender, { kind: "revoke", workspaceId: "old-window" })).toEqual({ ok: false, code: "owner_mismatch" });
    const run = { conversationId: "a", runId: "run", signal: new AbortController().signal, isCurrent: () => true };
    expect(await f.service.executeAgent(owner, { operation: "observe" }, run)).toEqual({ ok: false, code: "owner_mismatch" });
    expect(await f.service.dispatchPermission(f.sender, { kind: "revoke", workspaceId: owner.workspaceId })).toMatchObject({ ok: true, value: { status: "required" } });
    expect(f.effects).toContain("destroy"); expect(f.effects).toContain("storage"); await f.service.dispose();
  });
});

describe("Main browser service using the real Session/epoch controller", () => {
  it("stops only the current navigation and preserves the permission, page and network lease", async () => {
    const f = fixture(false, async () => true);
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { hosts: ["example.com"], actions: ["navigate"] } });
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("missing initial page");
    const browserId = opened.value.browserId, wait = deferred<void>();
    f.delayLoad(() => wait.promise);
    const pending = f.service.dispatch(f.sender, { kind: "navigate", browserId, url: "https://example.com/pending" });
    await vi.waitFor(() => expect(f.effects).toContain("load:https://example.com/pending"));
    const stopped = await f.service.dispatch(f.sender, { kind: "stop", browserId });
    expect(stopped).toMatchObject({ ok: true, value: { browserId, url: "https://example.com/", loading: false, closed: false, error: null, pendingUrl: null } });
    expect(f.effects).toContain("stop"); expect(f.effects).not.toContain("destroy"); expect(f.effects).not.toContain("proxyRevoke");
    expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "granted" } });
    wait.resolve(); expect(await pending).toEqual({ ok: false, code: "cancelled" });
    expect(await f.service.dispatch(f.sender, { kind: "get" })).toEqual(stopped);
    f.delayLoad(async () => {});
    expect(await f.service.dispatch(f.sender, { kind: "navigate", browserId, url: "https://example.com/after-stop" })).toMatchObject({ ok: true, value: { loading: false, url: "https://example.com/after-stop" } });
    await f.service.dispose();
  });
  it("fails closed if the native stop throws instead of reporting a successful stop", async () => {
    const f = fixture(false, async () => true);
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { hosts: ["example.com"], actions: ["navigate"] } });
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("missing page");
    const wait = deferred<void>(), browserId = opened.value.browserId; f.delayLoad(() => wait.promise);
    const pending = f.service.dispatch(f.sender, { kind: "navigate", browserId, url: "https://example.com/pending" });
    await vi.waitFor(() => expect(f.effects).toContain("load:https://example.com/pending"));
    f.guests[0].stop = () => { throw new Error("native stop failed"); };
    const stopped = await f.service.dispatch(f.sender, { kind: "stop", browserId });
    expect(stopped.ok).toBe(false); expect(f.effects).toContain("destroy"); expect(f.effects).toContain("proxyRevoke");
    expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required" } });
    expect(f.changed.at(-1)).toMatchObject({ closed: true, loading: false, error: "cleanup_failed" });
    wait.resolve(); await pending; await f.service.dispose();
  });
  it("also reports failed cleanup when stopping a page-initiated navigation throws", async () => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("missing page");
    f.callbacks[0].started("https://example.com/from-link");
    f.guests[0].stop = () => { throw new Error("native stop failed"); };
    expect(await f.service.dispatch(f.sender, { kind: "stop", browserId: opened.value.browserId })).toEqual({ ok: false, code: "cleanup_failed" });
    expect(f.changed.at(-1)).toMatchObject({ closed: true, error: "cleanup_failed" });
    expect(f.effects).toContain("destroy"); await f.service.dispose();
  });
  it("rejects stop from a foreign frame without touching the owned page", async () => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("missing page");
    const effects = [...f.effects];
    expect(await f.service.dispatch({ ...f.sender, senderFrame: {} }, { kind: "stop", browserId: opened.value.browserId })).toEqual({ ok: false, code: "owner_mismatch" });
    expect(f.effects).toEqual(effects); await f.service.dispose();
  });
  it("default closed gate has zero Session/view/proxy/navigation effects", async () => {
    const f = fixture(false); expect(await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" })).toEqual({ ok: false, code: "network_unavailable" }); expect(f.effects).toEqual([]);
  });
  it("renderer DNS/config/factory fields cannot open the gate or permit private pages", async () => {
    const forged = { trustedResolver: { server: "127.0.0.1", port: 53 }, resolve: () => [], proxyFactory: () => {}, gateOpen: true };
    const closed = fixture(false);
    expect(await closed.service.dispatch(closed.sender, { kind: "open", url: "https://example.com/", ...forged })).toEqual({ ok: false, code: "network_unavailable" });
    expect(closed.effects).toEqual([]);
    const open = fixture();
    expect(await open.service.dispatch(open.sender, { kind: "open", url: "https://192.168.31.1/", ...forged })).toEqual({ ok: false, code: "blocked_url" });
    expect(open.effects).toEqual([]); await closed.service.dispose(); await open.service.dispose();
  });
  it("public renderer commands cannot choose a resolver or replace the trusted factory", async () => {
    const f = fixture(), resolve = vi.fn(), proxyFactory = vi.fn();
    expect((await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/", trustedResolver: { server: "127.0.0.1", port: 53 }, resolve, proxyFactory })).ok).toBe(true);
    expect(resolve).not.toHaveBeenCalled(); expect(proxyFactory).not.toHaveBeenCalled();
    expect(f.effects).toContain("setProxy"); expect(f.effects).toContain("load:https://example.com/"); await f.service.dispose();
  });
  it("rejects forged frame/host/profile and an unregistered owner before allocation", async () => {
    const f = fixture();
    expect((await f.service.dispatch({ ...f.sender, senderFrame: {} }, { kind: "open", url: "https://example.com/" })).ok).toBe(false);
    expect(await f.service.execute({ ...f.owner() }, { kind: "open", url: "https://example.com/" })).toEqual({ ok: false, code: "owner_mismatch" }); expect(f.effects).toEqual([]);
  });
  it.each(["file:///x", "http://example.com", "https://127.0.0.1", "https://[::1]", "https://example.com:444", "https://u:p@example.com", "javascript:alert(1)"])("refuses %s before allocation", async url => {
    const f = fixture(); expect(await f.service.dispatch(f.sender, { kind: "open", url })).toEqual({ ok: false, code: "blocked_url" }); expect(f.effects).toEqual([]);
  });
  it("prepares actual network domain before load and attaches only with clipped explicit bounds", async () => {
    const f = fixture(), result = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    expect(result.ok).toBe(true); if (!result.ok || !result.value) throw Error("page missing");
    expect(f.effects.slice(0, 7)).toEqual(["session", "deny", "permissions", "view", "setProxy", "connections", "load:https://example.com/"]);
    expect(f.effects).not.toContain("attach"); expect(result.value.loading).toBe(false); expect(result.value.url).toBe("https://example.com/");
    const layout = await f.service.dispatch(f.sender, { kind: "layout", browserId: result.value.browserId, bounds: { x: 700, y: 500, width: 400, height: 400 } });
    expect(layout.ok).toBe(true); expect(f.effects).toContain('bounds:{"x":700,"y":500,"width":100,"height":100}'); expect(f.effects).toContain("attach");
    await f.service.dispose();
  });
  it("cancellation during setProxy starts no document and returns cancelled", async () => {
    const f = fixture(), wait = deferred<void>(); f.delayProxy(() => wait.promise);
    const pending = f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    for (let n = 0; n < 8; n++) await Promise.resolve(); f.abort.abort(); wait.resolve();
    expect(await pending).toEqual({ ok: false, code: "cancelled" }); expect(f.effects.some(x => x.startsWith("load:"))).toBe(false);
    expect(await f.service.dispose()).toEqual({ ok: true, value: null }); expect(f.effects).toContain("storage");
  });
  it("cancels a never-settling setup promptly and bounds failed shutdown cleanup", async () => {
    const f = fixture(), wait = deferred<void>(); f.delayProxy(() => wait.promise);
    const pending = f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    for (let n = 0; n < 8; n++) await Promise.resolve();
    expect(f.effects).toContain("setProxy"); f.abort.abort();
    const result = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve("hung"), 200))]);
    expect(result).toEqual({ ok: false, code: "cancelled" });
    expect(await f.service.dispose()).toEqual({ ok: false, code: "cleanup_failed" });
    expect(f.effects).toContain("storage"); expect(f.effects).not.toContain("attach");
    expect(f.effects.some(x => x.startsWith("load:"))).toBe(false);
    wait.resolve();
  });
  it("publishes the pending browser ID so close can cancel initialization before any navigation", async () => {
    const f = fixture(), wait = deferred<void>(); f.delayProxy(() => wait.promise);
    const pending = f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    for (let n = 0; n < 8; n++) await Promise.resolve();
    expect(f.changed.at(-1)).toMatchObject({ loading: true, pendingUrl: "https://example.com/", closed: false });
    const page = f.changed.at(-1) as { browserId: string };
    const closed = f.service.dispatch(f.sender, { kind: "close", browserId: page.browserId });
    wait.resolve();
    expect(await pending).toEqual({ ok: false, code: "cancelled" });
    expect(await closed).toMatchObject({ ok: true, value: { closed: true } });
    expect(f.effects.some(x => x.startsWith("load:"))).toBe(false); await f.service.dispose();
  });
  it("owner switch revokes old view and old response cannot publish into the new session", async () => {
    const f = fixture(), wait = deferred<void>(); f.delayLoad(() => wait.promise);
    const old = f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/a" });
    for (let n = 0; n < 15; n++) await Promise.resolve(); f.swap(); f.delayLoad(async () => {});
    const fresh = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/b" }); expect(fresh.ok).toBe(true); wait.resolve();
    expect((await old).ok).toBe(false); expect(f.effects).toContain("destroy"); expect(f.sessions).toHaveLength(2);
    expect(f.changed.at(-1)).toMatchObject({ conversationId: "b", url: "https://example.com/b" }); await f.service.dispose();
  });
  it("a newer navigation cancels old delivery and preserves its own committed URL", async () => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("page missing"); const browserId = opened.value.browserId, wait = deferred<void>();
    f.delayLoad(() => wait.promise); const old = f.service.dispatch(f.sender, { kind: "navigate", browserId, url: "https://example.com/old" });
    f.delayLoad(async () => {}); const fresh = await f.service.dispatch(f.sender, { kind: "navigate", browserId, url: "https://example.com/new" }); wait.resolve();
    expect(await old).toEqual({ ok: false, code: "cancelled" }); expect(fresh).toMatchObject({ ok: true, value: { url: "https://example.com/new", loading: false } }); await f.service.dispose();
  });
  it("load failure preserves committed URL and hides raw exceptions", async () => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" }); if (!opened.ok || !opened.value) throw Error("page missing");
    f.delayLoad(async () => { throw Error("private-token=never-expose"); });
    expect(await f.service.dispatch(f.sender, { kind: "navigate", browserId: opened.value.browserId, url: "https://example.com/fail" })).toEqual({ ok: false, code: "load_failed" });
    expect(f.changed.at(-1)).toMatchObject({ url: "https://example.com/", error: "load_failed", pendingUrl: null }); await f.service.dispose();
  });
  it("close clears real Session resources and stale browser IDs stay closed", async () => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" }); if (!opened.ok || !opened.value) throw Error("page missing");
    const browserId = opened.value.browserId; expect(await f.service.dispatch(f.sender, { kind: "close", browserId })).toMatchObject({ ok: true, value: { closed: true } });
    expect(f.effects).toEqual(expect.arrayContaining(["destroy", "proxyRevoke", "storage", "cache", "auth", "resolver"]));
    expect(await f.service.dispatch(f.sender, { kind: "navigate", browserId, url: "https://example.com/" })).toEqual({ ok: false, code: "closed" }); await f.service.dispose();
  });
  it("uses native history state and detaches on trusted overlays, blur, hide and host close", async () => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("page missing"); const browserId = opened.value.browserId;
    expect((await f.service.dispatch(f.sender, { kind: "history", browserId, action: "back" })).ok).toBe(true);
    expect(f.effects).toContain("back");
    expect(await f.service.dispatch(f.sender, { kind: "history", browserId, action: "forward" })).toEqual({ ok: false, code: "closed" });
    const layout = { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 200, height: 100 } };
    await f.service.dispatch(f.sender, layout); f.service.setTrustedOverlay(f.host, true);
    const attachments = f.effects.filter(effect => effect === "attach").length;
    await f.service.dispatch(f.sender, layout); expect(f.effects.filter(effect => effect === "attach")).toHaveLength(attachments);
    f.service.setTrustedOverlay(f.host, false); await f.service.dispatch(f.sender, layout);
    (f.host as unknown as EventEmitter).emit("blur"); (f.host as unknown as EventEmitter).emit("hide");
    expect(f.effects.filter(effect => effect === "detach").length).toBeGreaterThanOrEqual(3);
    expect(await f.service.closeHost(f.host)).toEqual({ ok: true, value: null });
    expect(f.effects).toContain("destroy"); expect(f.callbacks[0].allowsNavigation("https://example.com/")).toBe(false);
    expect(await f.service.dispatch(f.sender, layout)).toEqual({ ok: false, code: "owner_mismatch" }); await f.service.dispose();
  });
  it("native callbacks publish current page errors and exact proxy credentials expire on owner revoke", async () => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    expect(opened.ok).toBe(true);
    const native = f.guests[0].contents, challenge = { isProxy: true, host: "127.0.0.1", port: 1234, realm: "fixture", scheme: "basic" };
    expect(f.service.credentialsFor(native, challenge)).toEqual({ username: "opaque", password: "opaque" });
    expect(f.service.credentialsFor({ ...native }, challenge)).toBeNull();
    f.callbacks[0].started("https://example.com/linked"); expect(f.changed.at(-1)).toMatchObject({ loading: true, pendingUrl: "https://example.com/linked" });
    f.callbacks[0].failed(); expect(f.changed.at(-1)).toMatchObject({ error: "load_failed", loading: false, url: "https://example.com/" });
    f.service.revoke(f.owner()); const notifications = f.changed.length;
    f.callbacks[0].changed(); f.callbacks[0].started("https://example.com/stale");
    expect(f.changed).toHaveLength(notifications); expect(f.service.credentialsFor(native, challenge)).toBeNull();
    expect(f.service.isRegisteredBrowser(native)).toBe(true); await f.service.dispose();
  });
  it.each(["minimize", "hide"])("a queued layout cannot undo %s until trusted restoration", async event => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("page missing");
    const command = { kind: "layout", browserId: opened.value.browserId, bounds: { x: 1, y: 2, width: 100, height: 100 } };
    await f.service.dispatch(f.sender, command);
    (f.host as unknown as EventEmitter).emit(event);
    const before = f.effects.filter(effect => effect === "attach").length;
    await f.service.dispatch(f.sender, command); expect(f.effects.filter(effect => effect === "attach")).toHaveLength(before);
    (f.host as unknown as EventEmitter).emit(event === "minimize" ? "restore" : "show");
    await f.service.dispatch(f.sender, command); expect(f.effects.filter(effect => effect === "attach")).toHaveLength(before + 1); await f.service.dispose();
  });
  it("clips negative-origin rectangles by their original edges and detaches fully offscreen layouts", async () => {
    const f = fixture(), opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    if (!opened.ok || !opened.value) throw Error("page missing");
    await f.service.dispatch(f.sender, { kind: "layout", browserId: opened.value.browserId, bounds: { x: -200, y: 0, width: 100, height: 100 } });
    expect(f.effects).not.toContain("attach");
    await f.service.dispatch(f.sender, { kind: "layout", browserId: opened.value.browserId, bounds: { x: -20, y: -30, width: 100, height: 100 } });
    expect(f.effects).toContain('bounds:{"x":0,"y":0,"width":80,"height":70}'); await f.service.dispose();
  });
});

const scope = { hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] };
describe("Main-owned bounded session permission", () => {
  it("does not allocate before confirmation and opens the exact scope after native approval", async () => {
    const approved = deferred<boolean>(), f = fixture(false, () => approved.promise), service = f.service as any;
    expect(service.dispatchPermission).toBeTypeOf("function");
    expect(await service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required" } });
    const pending = service.dispatchPermission(f.sender, { kind: "request", scope });
    await Promise.resolve(); await Promise.resolve();
    expect(f.effects).toEqual([]);
    expect(await service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "pending" } });
    expect(await service.dispatch(f.sender, { kind: "open", url: "https://example.com/" })).toEqual({ ok: false, code: "permission_denied" });
    approved.resolve(true);
    expect(await pending).toMatchObject({ ok: true, value: { status: "granted", scope } });
    expect((await service.dispatch(f.sender, { kind: "open", url: "https://example.com/" })).ok).toBe(true);
    expect(await service.dispatch(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { url: "https://example.com/" } });
    await service.dispose();
  });
  it("denial, forged grant fields and unlisted scopes never grant or allocate", async () => {
    const confirm = vi.fn(async () => false), f = fixture(false, confirm), service = f.service as any;
    expect(service.dispatchPermission).toBeTypeOf("function");
    expect(await service.dispatchPermission(f.sender, { kind: "request", scope: { ...scope, hosts: ["evil.example"] }, allow: true })).toEqual({ ok: false, code: "permission_denied" });
    expect(confirm).not.toHaveBeenCalled();
    expect(await service.dispatchPermission(f.sender, { kind: "request", scope, allow: true })).toMatchObject({ ok: true, value: { status: "denied" } });
    expect(await service.dispatch(f.sender, { kind: "open", url: "https://example.com/", allow: true })).toEqual({ ok: false, code: "permission_denied" });
    expect(f.effects).toEqual([]); await service.dispose();
  });
  it("repeated pending requests share one native decision; revoke fences a late approval and allows a new prompt", async () => {
    const first = deferred<boolean>(), second = deferred<boolean>();
    const confirm = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise), f = fixture(false, confirm), service = f.service as any;
    expect(service.dispatchPermission).toBeTypeOf("function");
    const one = service.dispatchPermission(f.sender, { kind: "request", scope });
    const two = service.dispatchPermission(f.sender, { kind: "request", scope });
    for (let i=0;i<8;i++) await Promise.resolve();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await service.dispatchPermission(f.sender, { kind: "revoke" })).toMatchObject({ ok: true, value: { status: "required" } });
    expect(await one).toEqual({ ok: false, code: "cancelled" }); expect(await two).toEqual({ ok: false, code: "cancelled" });
    const newer = service.dispatchPermission(f.sender, { kind: "request", scope });
    for (let i=0;i<8;i++) await Promise.resolve();
    first.resolve(true); await Promise.resolve();
    expect(await service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "pending" } });
    second.resolve(true); expect(await newer).toMatchObject({ ok: true, value: { status: "granted" } });
    await service.dispose();
  });
  it("scope is checked for navigation and login destinations and close consumes the grant", async () => {
    const f = fixture(false, async () => true), service = f.service as any;
    expect(service.dispatchPermission).toBeTypeOf("function");
    await service.dispatchPermission(f.sender, { kind: "request", scope });
    expect(await service.dispatch(f.sender, { kind: "open", url: "https://github.com/" })).toEqual({ ok: false, code: "blocked_url" });
    const open = await service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    expect(open.ok).toBe(true);
    expect(await service.dispatch(f.sender, { kind: "navigate", browserId: open.value.browserId, url: "https://example.com/login" })).toEqual({ ok: false, code: "blocked_url" });
    for (const path of ["join", "register", "login.php", "checkout", "wp-login.php", "oauth2/authorize"]) {
      expect(await service.dispatch(f.sender, { kind: "navigate", browserId: open.value.browserId, url: `https://example.com/${path}` })).toEqual({ ok: false, code: "blocked_url" });
    }
    expect(f.callbacks[0].allowsNavigation("https://github.com/")).toBe(false);
    await service.dispatch(f.sender, { kind: "close", browserId: open.value.browserId });
    expect(await service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required" } });
    await service.dispose();
  });
  it("session switching invalidates a pending native result without resurrecting the old owner", async () => {
    const decision = deferred<boolean>(), f = fixture(false, () => decision.promise), service = f.service as any;
    expect(service.dispatchPermission).toBeTypeOf("function");
    const pending = service.dispatchPermission(f.sender, { kind: "request", scope });
    for (let i=0;i<6;i++) await Promise.resolve();
    f.swap();
    expect(await service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required", conversationId: "b" } });
    decision.resolve(true); expect(await pending).toEqual({ ok: false, code: "cancelled" });
    expect(f.effects).toEqual([]); await service.dispose();
  });
});

describe("Agent operations require the presented page", () => {
  it("cannot read an opened page before its first native layout", async () => {
    const f = fixture(false, async () => true);
    const run = { conversationId: "a", runId: "run", signal: new AbortController().signal, isCurrent: () => true };
    try {
      await f.service.dispatchPermission(f.sender, { kind: "request", scope });
      await f.service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
      expect(await f.service.executeAgent(f.owner(), { operation: "observe" }, run)).toEqual({ ok: false, code: "permission_denied" });
      expect(f.effects).not.toContain("observe");
    } finally { await f.service.dispose(); }
  });
  it.each(["null-layout", "offscreen", "blur", "hide", "minimize", "overlay"])("blocks background work after %s and still permits cleanup", async reason => {
    const f = fixture(false, async () => true);
    const run = { conversationId: "a", runId: "run", signal: new AbortController().signal, isCurrent: () => true };
    try {
      await f.service.dispatchPermission(f.sender, { kind: "request", scope });
      const page = await f.service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
      if (!page.ok || !page.value || !("browserId" in page.value)) throw new Error("missing page");
      await showPage(f); await f.service.executeAgent(f.owner(), { operation: "observe" }, run);
      if (reason === "null-layout") await f.service.dispatch(f.sender, { kind: "layout", browserId: page.value.browserId, bounds: null });
      else if (reason === "offscreen") await f.service.dispatch(f.sender, { kind: "layout", browserId: page.value.browserId, bounds: { x: 900, y: 0, width: 100, height: 100 } });
      else if (reason === "overlay") f.service.setTrustedOverlay(f.host, true);
      else {
        const start = f.effects.length;
        (f.host as unknown as EventEmitter).emit(reason);
        await showPage(f);
        const effects = f.effects.slice(start);
        if (reason === "blur") {
          expect(effects).not.toContain("detach");
          expect(effects).toContain("attach");
        } else {
          expect(effects).toContain("detach");
          expect(effects).not.toContain("attach");
        }
      }
      const before = [...f.effects];
      for (const operation of ["observe", "click", "type", "navigate", "back", "forward", "reload"]) {
        expect(await f.service.executeAgent(f.owner(), { operation, snapshotId: "observed", ref: "1", text: "query", url: "https://example.com/next" }, run)).toEqual({ ok: false, code: "permission_denied" });
      }
      expect(f.effects).toEqual(before);
      expect(await f.service.executeAgent(f.owner(), { operation: "close" }, run)).toMatchObject({ ok: true });
    } finally { await f.service.dispose(); }
  });
  it.each(["layout", "blur", "hide", "minimize"] as const)("a %s cycle invalidates both stored snapshots and pending observations", async reason => {
    const f = fixture(false, async () => true), wait = deferred<void>();
    const run = { conversationId: "a", runId: "run", signal: new AbortController().signal, isCurrent: () => true };
    try {
      await f.service.dispatchPermission(f.sender, { kind: "request", scope });
      const page = await f.service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
      if (!page.ok || !page.value || !("browserId" in page.value)) throw new Error("missing page");
      const browserId = page.value.browserId;
      const cycle = async () => {
        if (reason === "layout") await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: null });
        else {
          const events = f.host as unknown as EventEmitter;
          events.emit(reason);
          events.emit({ blur: "focus", hide: "show", minimize: "restore" }[reason]);
        }
        await showPage(f);
      };
      await showPage(f); await f.service.executeAgent(f.owner(), { operation: "observe" }, run);
      await cycle();
      expect(await f.service.executeAgent(f.owner(), { operation: "click", snapshotId: "observed", ref: "1" }, run)).toEqual({ ok: false, code: "permission_denied" });
      f.delayObservation(() => wait.promise);
      const pending = f.service.executeAgent(f.owner(), { operation: "observe" }, run);
      await Promise.resolve(); await cycle(); wait.resolve();
      expect(await pending).toEqual({ ok: false, code: "cancelled" });
      expect(await f.service.executeAgent(f.owner(), { operation: "click", snapshotId: "observed", ref: "1" }, run)).toEqual({ ok: false, code: "permission_denied" });
      f.delayObservation(async () => {});
      expect(await f.service.executeAgent(f.owner(), { operation: "observe" }, run)).toMatchObject({ ok: true });
      expect(await f.service.executeAgent(f.owner(), { operation: "click", snapshotId: "observed", ref: "1" }, run)).toMatchObject({ ok: true });
    } finally { wait.resolve(); await f.service.dispose(); }
  });
});

describe("trusted current run controls the same browser page", () => {
  it("routes a browser click to L2 only after the user grant and matching observation", async () => {
    const f = fixture(false, async () => true);
    const route = vi.spyOn(cuaRouting, "adviseCuaRoute");
    const run = { conversationId: "a", runId: "run-route", signal: new AbortController().signal, isCurrent: () => true };
    const click = { operation: "click", ref: "1", snapshotId: "observed" };
    try {
      await f.service.dispatchPermission(f.sender, { kind: "get" });
      expect(await f.service.executeAgent(f.owner(), click, run)).toEqual({ ok: false, code: "permission_denied" });
      expect(route).not.toHaveBeenCalled();
      await f.service.dispatchPermission(f.sender, { kind: "request", scope });
      expect(await f.service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run)).toMatchObject({ ok: true });
      await showPage(f);
      route.mockClear();
      expect(await f.service.executeAgent(f.owner(), click, run)).toEqual({ ok: false, code: "permission_denied" });
      expect(route).not.toHaveBeenCalled();
      expect(f.effects).not.toContain("click:1");
      expect(await f.service.executeAgent(f.owner(), { operation: "observe" }, run)).toMatchObject({ ok: true });
      route.mockClear();
      expect(await f.service.executeAgent(f.owner(), click, run)).toMatchObject({ ok: true });
      expect(route).toHaveBeenCalledExactlyOnceWith({
        target: "builtin_browser", intent: "write",
        capabilities: { browserCdp: true }, authorizations: { browserCdp: true },
      });
      expect(f.effects).toContain("click:1");
    } finally {
      route.mockRestore();
      await f.service.dispose();
    }
  });

  it("requires user permission, blocks self-authorization and returns actual guest observation", async () => {
    const f = fixture(false, async () => true), service = f.service as any, abort = new AbortController();
    expect(service.executeAgent).toBeTypeOf("function");
    await service.dispatchPermission(f.sender, { kind: "get" });
    const run = { conversationId: "a", runId: "run-one", signal: abort.signal, isCurrent: () => true };
    expect(await service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run)).toEqual({ ok: false, code: "permission_denied" });
    expect(await service.executeAgent(f.owner(), { operation: "requestPermission", scope }, run)).toEqual({ ok: false, code: "permission_denied" });
    await service.dispatchPermission(f.sender, { kind: "request", scope });
    const page = await service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
    expect(page).toMatchObject({ ok: true, value: { url: "https://example.com/" } });
    await showPage(f);
    const observation = await service.executeAgent(f.owner(), { operation: "observe" }, run);
    expect(observation).toMatchObject({ ok: true, value: { text: "Public text", snapshotId: "observed" } });
    expect(await service.executeAgent(f.owner(), { operation: "click", ref: "1", snapshotId: "observed" }, run)).toMatchObject({ ok: true });
    expect(f.effects).toContain("click:1"); await service.dispose();
  });
  it("rejects other sessions, inactive runs, stale observations and extra authority fields", async () => {
    const f = fixture(false, async () => true), service = f.service as any;
    expect(service.executeAgent).toBeTypeOf("function");
    await service.dispatchPermission(f.sender, { kind: "request", scope });
    const run = { conversationId: "a", runId: "one", signal: new AbortController().signal, isCurrent: () => true };
    await service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
    await showPage(f);
    for (const badRun of [{ ...run, conversationId: "b" }, { ...run, isCurrent: () => false }])
      expect(await service.executeAgent(f.owner(), { operation: "observe" }, badRun)).toEqual({ ok: false, code: "owner_mismatch" });
    expect(await service.executeAgent(f.owner(), { operation: "observe", owner: f.owner(), allow: true }, run)).toEqual({ ok: false, code: "permission_denied" });
    await service.executeAgent(f.owner(), { operation: "observe" }, run);
    expect(await service.executeAgent(f.owner(), { operation: "click", snapshotId: "observed", ref: "1" }, { ...run, runId: "two" })).toEqual({ ok: false, code: "permission_denied" });
    await service.executeAgent(f.owner(), { operation: "navigate", url: "https://example.com/next" }, run);
    expect(await service.executeAgent(f.owner(), { operation: "click", snapshotId: "observed", ref: "1" }, run)).toEqual({ ok: false, code: "permission_denied" });
    expect(f.effects).not.toContain("click:1"); await service.dispose();
  });
  it("run abort closes outstanding DOM work and a late observation cannot publish or be used", async () => {
    const f = fixture(false, async () => true), service = f.service as any, abort = new AbortController(), wait = deferred<void>();
    expect(service.executeAgent).toBeTypeOf("function");
    await service.dispatchPermission(f.sender, { kind: "request", scope });
    const run = { conversationId: "a", runId: "one", signal: abort.signal, isCurrent: () => !abort.signal.aborted };
    await service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
    await showPage(f);
    f.delayObservation(() => wait.promise);
    const pending = service.executeAgent(f.owner(), { operation: "observe" }, run);
    await Promise.resolve(); abort.abort();
    expect(await pending).toEqual({ ok: false, code: "cancelled" });
    wait.resolve(); await Promise.resolve();
    expect(await service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required" } });
    expect(f.effects).toContain("destroy"); await service.dispose();
  });
});

it("native dialog failures reset pending permission and a later request can be retried", async () => {
  const confirm = vi.fn().mockRejectedValueOnce(new Error("dialog unavailable")).mockResolvedValueOnce(true), f = fixture(false, confirm), service = f.service as any;
  expect(await service.dispatchPermission(f.sender, { kind: "request", scope })).toEqual({ ok: false, code: "permission_denied" });
  expect(await service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required" } });
  expect(await service.dispatchPermission(f.sender, { kind: "request", scope })).toMatchObject({ ok: true, value: { status: "granted" } });
  await service.dispose();
});
it("revoking permission promptly settles a never-resolving observation", async () => {
  const f = fixture(false, async () => true), service = f.service as any, wait = deferred<void>();
  await service.dispatchPermission(f.sender, { kind: "request", scope });
  const run = { conversationId: "a", runId: "one", signal: new AbortController().signal, isCurrent: () => true };
  await service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
  await showPage(f);
  f.delayObservation(() => wait.promise);
  const pending = service.executeAgent(f.owner(), { operation: "observe" }, run);
  await Promise.resolve(); await service.dispatchPermission(f.sender, { kind: "revoke" });
  const result = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve("hung"), 100))]);
  expect(result).toEqual({ ok: false, code: "cancelled" });
  wait.resolve(); await service.dispose();
});

it("late action completion after a session change does not return success or regain permission", async () => {
  const f = fixture(false, async () => true), service = f.service as any, wait = deferred<void>();
  await service.dispatchPermission(f.sender, { kind: "request", scope });
  const run = { conversationId: "a", runId: "one", signal: new AbortController().signal, isCurrent: () => true };
  await service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
  await showPage(f);
  await service.executeAgent(f.owner(), { operation: "observe" }, run); f.delayAction(() => wait.promise);
  const pending = service.executeAgent(f.owner(), { operation: "click", ref: "1", snapshotId: "observed" }, run);
  await Promise.resolve(); f.swap();
  expect(await service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { conversationId: "b", status: "required" } });
  expect(await pending).toEqual({ ok: false, code: "owner_mismatch" });
  wait.resolve(); await Promise.resolve();
  expect(await service.dispatch(f.sender, { kind: "get" })).toEqual({ ok: true, value: null }); await service.dispose();
});
it("a late action after run abort settles cancelled and cannot continue", async () => {
  const f = fixture(false, async () => true), service = f.service as any, wait = deferred<void>(), abort = new AbortController();
  await service.dispatchPermission(f.sender, { kind: "request", scope });
  const run = { conversationId: "a", runId: "one", signal: abort.signal, isCurrent: () => !abort.signal.aborted };
  await service.executeAgent(f.owner(), { operation: "open", url: "https://example.com/" }, run);
  await showPage(f);
  await service.executeAgent(f.owner(), { operation: "observe" }, run); f.delayAction(() => wait.promise);
  const pending = service.executeAgent(f.owner(), { operation: "click", ref: "1", snapshotId: "observed" }, run);
  await Promise.resolve(); abort.abort(); expect(await pending).toEqual({ ok: false, code: "cancelled" });
  wait.resolve(); await Promise.resolve();
  expect(await service.executeAgent(f.owner(), { operation: "observe" }, run)).toEqual({ ok: false, code: "cancelled" });
  await service.dispose();
});

const manualScope = (host = "public.example", resourceHosts: string[] = []) => ({ mode: "manual", hosts: [host], resourceHosts, actions: ["navigate"] });
describe("manual exact public site permissions", () => {
  it("accepts a new public site only after native consent and rejects every agent operation", async () => {
    const decision = deferred<boolean>(), confirm = vi.fn(() => decision.promise), f = fixture(false, confirm, true);
    expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { scope: { mode: "manual", hosts: [] } } });
    const approval = f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(f.sessions).toHaveLength(0);
    decision.resolve(true); expect(await approval).toMatchObject({ ok: true, value: { status: "granted" } });
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/page" });
    expect(opened).toMatchObject({ ok: true, value: { url: "https://public.example/page" } });
    const run = { conversationId: "a", runId: "trusted-run", signal: new AbortController().signal, isCurrent: () => true };
    for (const operation of ["open", "navigate", "observe", "click", "type", "back", "forward", "reload", "close"]) {
      expect(await f.service.executeAgent(f.owner(), { operation, url: "https://public.example/" }, run)).toEqual({ ok: false, code: "permission_denied" });
    }
    expect(f.effects).not.toContain("observe"); expect(f.effects).not.toContain("click:1");
    await f.service.dispose();
  });
  it("separates exact resource grants from navigation and reports blocked hosts without prompting", async () => {
    const confirm = vi.fn(async () => true), f = fixture(false, confirm, true);
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
    const first = await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/" });
    if (!first.ok || !first.value) throw Error("missing page");
    f.requests[0]({ method: "GET", resourceType: "script", url: "https://cdn.example/app.js" });
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { ...manualScope("public.example", ["cdn.example"]), sourceBrowserId: first.value.browserId, sourceRequestId: first.value.requestId } });
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/" });
    expect(opened.ok).toBe(true);
    const request = { method: "GET", resourceType: "script", url: "https://cdn.example/app.js", webContentsId: 21 };
    expect(f.requests[1](request)).toBe(true);
    expect(f.requests[1]({ ...request, resourceType: "mainFrame" })).toBe(false);
    expect(f.requests[1]({ ...request, resourceType: "subFrame" })).toBe(false);
    expect(f.requests[1]({ ...request, url: "https://unapproved.example/script.js?private=not-retained" })).toBe(false);
    expect(f.changed.at(-1)).toMatchObject({ blockedResourceHosts: ["unapproved.example"] });
    expect(JSON.stringify(f.changed)).not.toContain("private=not-retained");
    expect(f.callbacks[1].allowsNavigation("https://elsewhere.example/article")).toBe(false);
    expect(f.changed.at(-1)).toMatchObject({ blockedNavigationUrl: "https://elsewhere.example/", error: "blocked_url" });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(f.requests[1]({ ...request, method: "POST" })).toBe(false);
    expect(f.changed.at(-1)).toMatchObject({ blockedRequest: true });
    await f.service.dispose();
  });
  it.each([
    manualScope("127.0.0.1"), manualScope("[::1]"), manualScope("user@public.example"), manualScope("public.example:8443"),
    manualScope("*.example"), { ...manualScope(), actions: ["navigate", "observe"] },
    { ...manualScope(), hosts: ["a.example", "b.example"] }, manualScope("public.example", ["10.1.1.1"]),
  ])("rejects invalid or broader scope before asking %#", async scope => {
    const confirm = vi.fn(async () => true), f = fixture(false, confirm, true);
    expect(await f.service.dispatchPermission(f.sender, { kind: "request", scope })).toEqual({ ok: false, code: "permission_denied" });
    expect(confirm).not.toHaveBeenCalled(); expect(f.sessions).toHaveLength(0); await f.service.dispose();
  });
  it("supersedes a pending site confirmation and cannot use its late approval", async () => {
    const first = deferred<boolean>(), second = deferred<boolean>();
    const confirm = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise), f = fixture(false, confirm, true);
    const older = f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope("first.example") });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    const newer = f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope("second.example") });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(await older).toEqual({ ok: false, code: "cancelled" });
    first.resolve(true); second.resolve(true);
    expect(await newer).toMatchObject({ ok: true, value: { status: "granted", scope: { hosts: ["second.example"] } } });
    expect(await f.service.dispatch(f.sender, { kind: "open", url: "https://first.example/" })).toEqual({ ok: false, code: "blocked_url" });
    await f.service.dispose();
  });
  it("rebuilds the session after resource approval and keeps the old request handler denied", async () => {
    const f = fixture(false, async () => true, true);
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/article" });
    if (!opened.ok || !opened.value) throw Error("missing page");
    f.requests[0]({ method: "GET", resourceType: "script", url: "https://cdn.example/app.js" });
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { ...manualScope("public.example", ["cdn.example"]), sourceBrowserId: opened.value.browserId, sourceRequestId: opened.value.requestId } });
    expect(f.effects).toContain("storage"); expect(f.effects).toContain("proxyRevoke");
    expect(f.changed.at(-1)).toMatchObject({ closed: true, canGoBack: false, canGoForward: false });
    expect(f.requests[0]({ method: "GET", resourceType: "mainFrame", url: "https://public.example/" })).toBe(false);
    expect(await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/article" })).toMatchObject({ ok: true });
    expect(f.sessions).toHaveLength(2); expect(f.sessions[0]).not.toBe(f.sessions[1]); await f.service.dispose();
  });
  it("revoke cancels a manual site confirmation without resurrecting it", async () => {
    const decision = deferred<boolean>(), f = fixture(false, () => decision.promise, true);
    const pending = f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
    await Promise.resolve(); await Promise.resolve();
    await f.service.dispatchPermission(f.sender, { kind: "revoke" });
    decision.resolve(true); expect(await pending).toEqual({ ok: false, code: "cancelled" });
    expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required" } });
    expect(f.sessions).toHaveLength(0); await f.service.dispose();
  });
});


it("manual resource consent rejects stale navigation identity and resets discovery on navigation", async () => {
  const confirm = vi.fn(async () => true), f = fixture(false, confirm, true);
  await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
  const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/article" });
  if (!opened.ok || !opened.value) throw Error("missing page");
  const { browserId, requestId } = opened.value;
  f.requests[0]({ method: "GET", resourceType: "script", url: "https://cdn.example/app.js" });
  expect(await f.service.dispatchPermission(f.sender, { kind: "request", scope: { ...manualScope("public.example", ["cdn.example"]), sourceBrowserId: browserId, sourceRequestId: requestId - 1 } })).toEqual({ ok: false, code: "permission_denied" });
  expect(confirm).toHaveBeenCalledTimes(1);
  await f.service.dispatch(f.sender, { kind: "navigate", browserId, url: "https://public.example/new" });
  expect(f.changed.at(-1)).toMatchObject({ blockedResourceHosts: [] });
  expect(await f.service.dispatchPermission(f.sender, { kind: "request", scope: { ...manualScope("public.example", ["cdn.example"]), sourceBrowserId: browserId, sourceRequestId: requestId } })).toEqual({ ok: false, code: "permission_denied" });
  await f.service.dispose();
});

it("manual resource reports are capped, deduplicated and cannot grant unknown or foreign-page domains", async () => {
  const confirm = vi.fn(async () => true), f = fixture(false, confirm, true);
  await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
  const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/" });
  if (!opened.ok || !opened.value) throw Error("missing page");
  const request = { method: "GET", resourceType: "script", webContentsId: 20 };
  f.requests[0]({ ...request, webContentsId: 999, url: "https://foreign.example/x" });
  for (let i = 0; i < 24; i++) f.requests[0]({ ...request, url: `https://cdn${i}.example/x?synthetic-secret=1` });
  f.requests[0]({ ...request, url: "https://cdn0.example/repeated" });
  const reported = f.changed.at(-1) as { blockedResourceHosts: string[] };
  expect(reported.blockedResourceHosts).toHaveLength(16);
  expect(reported.blockedResourceHosts).not.toContain("foreign.example");
  for (const source of [{ sourceBrowserId: "another-page", sourceRequestId: opened.value.requestId }, { sourceBrowserId: opened.value.browserId, sourceRequestId: opened.value.requestId }]) {
    expect(await f.service.dispatchPermission(f.sender, { kind: "request", scope: { ...manualScope("public.example", ["undiscovered.example"]), ...source } })).toEqual({ ok: false, code: "permission_denied" });
  }
  expect(confirm).toHaveBeenCalledTimes(1); await f.service.dispose();
});

it("manual denial and owner replacement cannot leave or recreate a browsing grant", async () => {
  const confirm = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false), f = fixture(false, confirm, true);
  await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope() });
  await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/" });
  expect(await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope("second.example") })).toMatchObject({ ok: true, value: { status: "denied" } });
  expect(f.effects).toContain("storage"); expect(await f.service.dispatch(f.sender, { kind: "get" })).toEqual({ ok: true, value: null });
  expect(await f.service.dispatch(f.sender, { kind: "open", url: "https://public.example/" })).toEqual({ ok: false, code: "permission_denied" });
  f.swap(); expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required", scope: { mode: "manual" } } });
  await f.service.dispose();
});

it("canonical public IPv6 manual sites survive policy snapshot without widening scope", async () => {
  const f = fixture(false, async () => true, true), host = "[2606:4700::1111]";
  expect(await f.service.dispatchPermission(f.sender, { kind: "request", scope: manualScope(host) })).toMatchObject({ ok: true, value: { status: "granted" } });
  expect(await f.service.dispatch(f.sender, { kind: "open", url: `https://${host}/` })).toMatchObject({ ok: true });
  expect(f.requests[0]({ method: "GET", resourceType: "mainFrame", url: `https://${host}/` })).toBe(true);
  expect(f.requests[0]({ method: "GET", resourceType: "mainFrame", url: "https://[2606:4700::1001]/" })).toBe(false);
  await f.service.dispose();
});

it("rejects a stale session revoke and preserves the current session grant and page", async () => {
    const f = fixture(false, async () => true);
    const scope = { hosts: ["example.com"], actions: ["navigate"] };
    await f.service.dispatchPermission(f.sender, { kind: "request", scope });
    f.swap();
    await f.service.dispatchPermission(f.sender, { kind: "request", scope });
    const opened = await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" });
    expect(opened.ok).toBe(true);
    expect(await f.service.dispatchPermission(f.sender, { kind: "revoke", conversationId: "a" })).toEqual({ ok: false, code: "owner_mismatch" });
    expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { conversationId: "b", status: "granted" } });
    expect(await f.service.dispatch(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { conversationId: "b", closed: false } });
    expect(await f.service.dispatchPermission(f.sender, { kind: "revoke", conversationId: "b" })).toMatchObject({ ok: true, value: { status: "required" } });
    await f.service.dispose();
  });

it("revokes a grant without a page and cancels a late native approval", async () => {
    const approval = deferred<boolean>();
    const f = fixture(false, () => approval.promise);
    const request = f.service.dispatchPermission(f.sender, { kind: "request", scope: { hosts: ["example.com"], actions: ["navigate"] } });
    await vi.waitFor(async () => expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "pending" } }));
    expect(await f.service.dispatchPermission(f.sender, { kind: "revoke", conversationId: "a" })).toMatchObject({ ok: true, value: { status: "required" } });
    approval.resolve(true);
    expect(await request).toEqual({ ok: false, code: "cancelled" });
    expect(await f.service.dispatchPermission(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { status: "required" } });
    expect(await f.service.dispatch(f.sender, { kind: "open", url: "https://example.com/" })).toEqual({ ok: false, code: "permission_denied" });
    await f.service.dispose();
  });


describe("explicit exact-site Agent grants", () => {
  const scope = { mode: "agent", site: true, hosts: ["developer.mozilla.org"], resourceHosts: ["static.example.org"], actions: ["navigate", "observe", "click", "type"] };
  it("advertises capability, requires native approval and separates resource hosts from navigation", async () => {
    const confirm = vi.fn(async () => true), f = fixture(false, confirm, true, false, true);
    expect(await f.service.dispatchPermission(f.sender, {kind:"get"})).toMatchObject({ok:true,value:{agentSiteSelection:true}});
    expect(await f.service.dispatchPermission(f.sender, {kind:"request",scope})).toMatchObject({ok:true,value:{status:"granted",scope}});
    expect(confirm).toHaveBeenCalledOnce();
    expect(await f.service.execute(f.owner(), {kind:"open",url:"https://developer.mozilla.org/"})).toMatchObject({ok:true});
    const request = { method:"GET",resourceType:"script",url:"https://static.example.org/app.js",webContentsId:20 };
    expect(f.requests[0](request)).toBe(true);
    expect(f.requests[0]({...request,resourceType:"mainFrame"})).toBe(false);
    expect(f.requests[0]({...request,resourceType:"subFrame"})).toBe(false);
    expect(f.requests[0]({...request,method:"POST"})).toBe(false);
    expect(f.requests[0]({...request,url:"https://unknown.example/app.js"})).toBe(false);
    expect(await f.service.execute(f.owner(), {kind:"open",url:"https://static.example.org/"})).toMatchObject({ok:false,code:"blocked_url"});
  });
  it("does not change legacy service policy or permit self authorization", async () => {
    const confirm = vi.fn(async () => true), f = fixture(false, confirm, true);
    expect(await f.service.dispatchPermission(f.sender, {kind:"request",scope})).toMatchObject({ok:false});
    expect(confirm).not.toHaveBeenCalled();
  });
  it.each([ ["127.0.0.1"], ["*.example.org"], ["example.org:443"], ["user@example.org"], ["example.org/path"], ["EXAMPLE.ORG"], ["192.168.1.1"], ["example.org."], ["example.org#x"], ["example.org?x"], [], Array.from({length:9}, (_,i) => `site${i}.example`) ])("rejects invalid exact navigation hosts %j", async hosts => {
    const confirm = vi.fn(async () => true), f = fixture(false, confirm, true, false, true);
    expect(await f.service.dispatchPermission(f.sender, {kind:"request",scope:{...scope,hosts}})).toMatchObject({ok:false});
    expect(confirm).not.toHaveBeenCalled();
  });
  it("keeps denied grants inactive and retires old pages on scope switch and revoke", async () => {
    const confirm = vi.fn(async () => false), f = fixture(false, confirm, true, false, true);
    expect(await f.service.dispatchPermission(f.sender,{kind:"request",scope})).toMatchObject({ok:true,value:{status:"denied"}});
    expect(await f.service.execute(f.owner(),{kind:"open",url:"https://developer.mozilla.org/"})).toMatchObject({ok:false});
    confirm.mockResolvedValue(true);
    await f.service.dispatchPermission(f.sender,{kind:"request",scope});
    const opened = await f.service.execute(f.owner(),{kind:"open",url:"https://developer.mozilla.org/"});
    expect(opened).toMatchObject({ok:true});
    await f.service.dispatchPermission(f.sender,{kind:"request",scope:{...scope,hosts:["www.wikipedia.org"]}});
    expect(f.effects).toContain("destroy"); expect(f.effects).toContain("storage");
    expect(await f.service.execute(f.owner(),{kind:"open",url:"https://developer.mozilla.org/"})).toMatchObject({ok:false});
    await f.service.revoke(f.owner());
    expect(await f.service.execute(f.owner(),{kind:"open",url:"https://www.wikipedia.org/"})).toMatchObject({ok:false});
  });
});


it.each([
  {resourceHosts:["127.0.0.1"]}, {resourceHosts:Array.from({length:17},(_,i)=>`cdn${i}.example`)},
  {actions:["execute"]}, {web:true}, {sourceBrowserId:"spoof"}, {site:false},
])("rejects malformed exact Agent proposals %j", extra => {
  const confirm = vi.fn(async()=>true), f = fixture(false,confirm,true,false,true);
  return f.service.dispatchPermission(f.sender,{kind:"request",scope:{mode:"agent",site:true,hosts:["developer.mozilla.org"],actions:["navigate"],...extra}}).then(reply => {
    expect(reply).toMatchObject({ok:false}); expect(confirm).not.toHaveBeenCalled();
  });
});
it("never grants exact Agent sites to a manual workspace owner", async () => {
  const confirm=vi.fn(async()=>true), f=fixture(false,confirm,true,true,true);
  expect(await f.service.dispatchPermission(f.sender,{kind:"request",scope:{mode:"agent",site:true,hosts:["developer.mozilla.org"],actions:["navigate"]}})).toMatchObject({ok:false});
  expect(confirm).not.toHaveBeenCalled();
});
it("discards late exact-site confirmation after revocation", async () => {
  const pending=deferred<boolean>(), f=fixture(false,()=>pending.promise,true,false,true);
  const grant=f.service.dispatchPermission(f.sender,{kind:"request",scope:{mode:"agent",site:true,hosts:["developer.mozilla.org"],actions:["navigate"]}});
  await new Promise(resolve=>setTimeout(resolve,0));
  await f.service.revoke(f.owner()); pending.resolve(true);
  expect(await grant).toMatchObject({ok:false});
  expect(await f.service.execute(f.owner(),{kind:"open",url:"https://developer.mozilla.org/"})).toMatchObject({ok:false});
});

describe("BrowserRunLease preservation across switch, refresh, tray hide and parallel sessions", () => {
  it("preserves live guest view and network grant across session switch, refresh and hide while allowing background observe and settling mutations as observe_required", async () => {
    const f = fixture(false, async () => true, true, false, false);
    const targets = createActiveChatTargetRegistry();
    const service2 = createBrowserService({
      profile: f.profile,
      gateOpen: false,
      manualBrowsing: true,
      permissionPolicy: { hosts: ["example.com", "github.com"], actions: ["navigate", "observe", "click", "type"] },
      confirmPermission: async () => true,
      createSession: () => {
        const session = {};
        return {
          session, persistent: false,
          installRequestHandler: handler => { f.requests.push(handler); },
          denyPermissions: () => {},
          setProxy: async () => {}, closeAllConnections: async () => {},
          clearStorageData: async () => {}, clearCache: async () => {},
          clearAuthCache: async () => {}, clearHostResolverCache: async () => {}, runningWorkerCount: () => 0,
        };
      },
      createView: (session) => {
        let destroyed = false, url = "";
        const guest: BrowserGuestPort<object> = {
          contents: { id: 100 + f.guests.length, session, isDestroyed: () => destroyed },
          observe: async () => ({ snapshotId: "snap", url, title: "Example", text: "Text", elements: [{ ref: "1", tag: "button", role: "button", name: "Go" }] }),
          act: async () => true,
          loadURL: async target => { url = target; },
          history: async () => {},
          snapshot: () => ({ url, canGoBack: false, canGoForward: false }),
          stop: () => {}, attach: () => { f.effects.push("attach"); }, detach: () => { f.effects.push("detach"); },
          setBounds: () => {},
          destroy: () => { destroyed = true; f.effects.push("destroy"); },
          installCallbacks: () => {},
        };
        f.guests.push(guest);
        return guest;
      },
      proxyFactory: async () => ({ endpoint: { host: "127.0.0.1", port: 1234, realm: "fixture" }, credentialsFor: () => null, revoke: async () => { f.effects.push("proxyRevoke"); } }),
    });
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({
      host: f.host, profile: f.profile, targets, service: service2,
      readSession: id => ({ id, mode: "work" }),
      isRunActive: () => true,
    });
    const sender = f.sender;
    const agentScope = { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] };
    targets.setActive({ sender: f.host.webContents as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    expect(await service2.dispatchPermission(sender, { kind: "request", scope: agentScope })).toMatchObject({ ok: true, value: { status: "granted" } });
    const ownerA = binding.getCurrentOwner()!;
    const leaseA = binding.retainRunLease(ownerA, { conversationId: "a", runId: "run-a" })!;
    expect(leaseA).not.toBeNull();
    const runAbort = new AbortController();
    const runA = { conversationId: "a", runId: "run-a", signal: runAbort.signal, isCurrent: () => true };
    const opened = await service2.executeAgent(leaseA, { operation: "open", url: "https://example.com/" }, runA);
    expect(opened).toMatchObject({ ok: true, value: { url: "https://example.com/", conversationId: "a" } });
    const browserIdA = (opened as { ok: true; value: { browserId: string } }).value.browserId;
    await service2.dispatch(sender, { kind: "layout", browserId: browserIdA, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    expect(await service2.executeAgent(leaseA, { operation: "observe" }, runA)).toMatchObject({ ok: true, value: { url: "https://example.com/" } });

    // Switch to session B: guest A is detached, NOT destroyed; network authorization stays allowed
    targets.setActive({ sender: f.host.webContents as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    expect(await service2.dispatch(sender, { kind: "get" })).toEqual({ ok: true, value: null });
    expect(f.effects).toContain("detach");
    expect(f.effects).not.toContain("destroy");
    expect(f.requests[0]({ url: "https://example.com/", method: "GET", resourceType: "mainFrame", webContentsId: f.guests[0].contents.id })).toBe(true);
    // A-2 allows read-only observe in background while settling mutations as observe_required
    expect(await service2.executeAgent(leaseA, { operation: "observe" }, runA)).toMatchObject({ ok: true, value: { url: "https://example.com/" } });
    expect(await service2.executeAgent(leaseA, { operation: "click", snapshotId: "snap", ref: "1" }, runA)).toEqual({ ok: false, code: "observe_required" });

    // Page refresh (main-frame navigation) also preserves lease and guest
    (f.host.webContents as unknown as EventEmitter).emit("did-start-navigation", {}, "https://app.local/", false, true);
    expect(f.effects).not.toContain("destroy");
    expect(leaseA.signal.aborted).toBe(false);

    // Switch back to session A: re-adopts the exact same live page and guest without re-authorizing
    targets.setActive({ sender: f.host.webContents as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r2" });
    binding.refresh();
    expect(await service2.dispatchPermission(sender, { kind: "get" })).toMatchObject({ ok: true, value: { conversationId: "a", status: "granted" } });
    expect(await service2.dispatch(sender, { kind: "get" })).toMatchObject({ ok: true, value: { browserId: browserIdA, url: "https://example.com/" } });
    await service2.dispatch(sender, { kind: "layout", browserId: browserIdA, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    expect(await service2.executeAgent(leaseA, { operation: "observe" }, runA)).toMatchObject({ ok: true, value: { url: "https://example.com/" } });

    // Hide to tray: detaches view without destroying guest or revoking lease
    (f.host as unknown as EventEmitter).emit("hide");
    expect(f.effects).not.toContain("destroy");
    expect(leaseA.signal.aborted).toBe(false);
    expect(f.requests[0]({ url: "https://example.com/", method: "GET", resourceType: "mainFrame", webContentsId: f.guests[0].contents.id })).toBe(true);

    binding.dispose();
    targets.dispose();
    await service2.dispose();
    await f.service.dispose();
  });

  it("supports parallel Agent browser runs across different conversations without cross-talk", async () => {
    const f = fixture(false, async () => true, true, false, false);
    const targets = createActiveChatTargetRegistry();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const service2 = createBrowserService({
      profile: f.profile, gateOpen: false, manualBrowsing: true,
      permissionPolicy: { hosts: ["example.com", "github.com"], actions: ["navigate", "observe", "click", "type"] },
      confirmPermission: async () => true,
      createSession: () => {
        const session = {};
        return {
          session, persistent: false,
          installRequestHandler: handler => { f.requests.push(handler); },
          denyPermissions: () => {},
          setProxy: async () => {}, closeAllConnections: async () => {},
          clearStorageData: async () => {}, clearCache: async () => {},
          clearAuthCache: async () => {}, clearHostResolverCache: async () => {}, runningWorkerCount: () => 0,
        };
      },
      createView: (session) => {
        let destroyed = false, url = "";
        const guest: BrowserGuestPort<object> = {
          contents: { id: 200 + f.guests.length, session, isDestroyed: () => destroyed },
          observe: async () => ({ snapshotId: "s", url, title: url, text: url, elements: [] }),
          act: async () => true,
          loadURL: async target => { url = target; },
          history: async () => {},
          snapshot: () => ({ url, canGoBack: false, canGoForward: false }),
          stop: () => {}, attach: () => {}, detach: () => {}, setBounds: () => {},
          destroy: () => { destroyed = true; f.effects.push("destroy"); },
          installCallbacks: () => {},
        };
        f.guests.push(guest);
        return guest;
      },
      proxyFactory: async () => ({ endpoint: { host: "127.0.0.1", port: 1234, realm: "fixture" }, credentialsFor: () => null, revoke: async () => {} }),
    });
    const binding = registerBrowserHostOwner({
      host: f.host, profile: f.profile, targets, service: service2,
      readSession: id => ({ id, mode: "work" }),
      isRunActive: () => true,
    });
    const scopeA = { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe"] };
    const scopeB = { mode: "agent", hosts: ["github.com"], actions: ["navigate", "observe"] };

    // Start run A on session A
    targets.setActive({ sender: f.host.webContents as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    await service2.dispatchPermission(f.sender, { kind: "request", scope: scopeA });
    const leaseA = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-a" })!;
    const runA = { conversationId: "a", runId: "run-a", signal: new AbortController().signal, isCurrent: () => true };
    const pageA = await service2.executeAgent(leaseA, { operation: "open", url: "https://example.com/" }, runA);
    expect(pageA).toMatchObject({ ok: true, value: { url: "https://example.com/" } });

    // Switch to session B and start run B in parallel
    targets.setActive({ sender: f.host.webContents as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    await service2.dispatchPermission(f.sender, { kind: "request", scope: scopeB });
    const leaseB = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "b", runId: "run-b" })!;
    const runB = { conversationId: "b", runId: "run-b", signal: new AbortController().signal, isCurrent: () => true };
    const pageB = await service2.executeAgent(leaseB, { operation: "open", url: "https://github.com/" }, runB);
    expect(pageB).toMatchObject({ ok: true, value: { url: "https://github.com/" } });

    // Both guests and sessions are alive and independent
    expect(f.guests).toHaveLength(2);
    expect(f.guests[0].contents.session).not.toBe(f.guests[1].contents.session);
    expect(f.guests[0].contents.isDestroyed()).toBe(false);
    expect(f.guests[1].contents.isDestroyed()).toBe(false);

    // B's get returns only B's page, never A's
    expect(await service2.dispatch(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { conversationId: "b", url: "https://github.com/" } });

    binding.dispose();
    targets.dispose();
    await service2.dispose();
    await f.service.dispose();
  });

  it("handles dual-window close, last-window close, and hide-to-tray via composition-injected main-window lifecycle", async () => {
    const profile = {}, requests: Array<(request: import("./browser-request-policy").BrowserRequestDetails) => boolean> = [];
    const guests: BrowserGuestPort<object>[] = [];
    const effects: string[] = [];
    const makeWindow = (id: number) => {
      const topFrame = {}, wc = Object.assign(new EventEmitter(), { id, mainFrame: topFrame, isDestroyed: () => false });
      const win: BrowserHostPort = Object.assign(new EventEmitter(), {
        webContents: wc, isDestroyed: () => false, isVisible: () => true, isFocused: () => true,
        getContentSize: (): [number, number] => [800, 600],
        contentView: { addChildView: () => {}, removeChildView: () => {} },
      });
      return { win, sender: { sender: wc, senderFrame: topFrame }, topFrame };
    };
    const winA = makeWindow(31), winB = makeWindow(32);
    const liveWindows = new Set<BrowserHostPort>([winA.win, winB.win]);
    const activeRuns = new Set<string>(["a:run-a", "b:run-b"]);
    const isRunActive = (cid: string, rid: string) => activeRuns.has(`${cid}:${rid}`);
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const bindings = new Map<BrowserHostPort, ReturnType<typeof registerBrowserHostOwner<object>>>();

    const service = createBrowserService({
      profile, gateOpen: false, manualBrowsing: true,
      permissionPolicy: { hosts: ["example.com", "github.com"], actions: ["navigate", "observe", "click", "type"] },
      confirmPermission: async () => true,
      onHostClosed: (closingHost) => {
        liveWindows.delete(closingHost);
        const closingBinding = bindings.get(closingHost);
        if (liveWindows.size === 0) return { revokeAllLeases: true };
        return { affectedConversations: closingBinding?.listLeasedConversations() ?? [] };
      },
      createSession: () => {
        const session = {};
        return {
          session, persistent: false,
          installRequestHandler: handler => { requests.push(handler); },
          denyPermissions: () => {},
          setProxy: async () => {}, closeAllConnections: async () => {},
          clearStorageData: async () => {}, clearCache: async () => {},
          clearAuthCache: async () => {}, clearHostResolverCache: async () => {}, runningWorkerCount: () => 0,
        };
      },
      createView: (session) => {
        let destroyed = false, url = "";
        const guest: BrowserGuestPort<object> = {
          contents: { id: 300 + guests.length, session, isDestroyed: () => destroyed },
          observe: async () => ({ snapshotId: "s", url, title: url, text: url, elements: [] }),
          act: async () => true,
          loadURL: async target => { url = target; },
          history: async () => {},
          snapshot: () => ({ url, canGoBack: false, canGoForward: false }),
          stop: () => {}, attach: () => { effects.push("attach"); }, detach: () => { effects.push("detach"); }, setBounds: () => {},
          destroy: () => { destroyed = true; effects.push("destroy"); },
          installCallbacks: () => {},
        };
        guests.push(guest);
        return guest;
      },
      proxyFactory: async () => ({ endpoint: { host: "127.0.0.1", port: 1234, realm: "fixture" }, credentialsFor: () => null, revoke: async () => {} }),
    });

    const targetsA = createActiveChatTargetRegistry(), targetsB = createActiveChatTargetRegistry();
    const bindingA = registerBrowserHostOwner({ host: winA.win, profile, targets: targetsA, service, readSession: id => ({ id, mode: "work" }), isRunActive });
    const bindingB = registerBrowserHostOwner({ host: winB.win, profile, targets: targetsB, service, readSession: id => ({ id, mode: "work" }), isRunActive });
    bindings.set(winA.win, bindingA);
    bindings.set(winB.win, bindingB);

    // Start run A on window A and run B on window B
    targetsA.setActive({ sender: winA.win.webContents as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "ra" });
    bindingA.refresh();
    await service.dispatchPermission(winA.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe"] } });
    const leaseA = bindingA.retainRunLease(bindingA.getCurrentOwner()!, { conversationId: "a", runId: "run-a" })!;
    await service.executeAgent(leaseA, { operation: "open", url: "https://example.com/" }, { conversationId: "a", runId: "run-a", signal: new AbortController().signal, isCurrent: () => isRunActive("a", "run-a") });

    targetsB.setActive({ sender: winB.win.webContents as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "rb" });
    bindingB.refresh();
    await service.dispatchPermission(winB.sender, { kind: "request", scope: { mode: "agent", hosts: ["github.com"], actions: ["navigate", "observe"] } });
    const leaseB = bindingB.retainRunLease(bindingB.getCurrentOwner()!, { conversationId: "b", runId: "run-b" })!;
    await service.executeAgent(leaseB, { operation: "open", url: "https://github.com/" }, { conversationId: "b", runId: "run-b", signal: new AbortController().signal, isCurrent: () => isRunActive("b", "run-b") });

    // Case 1: Hide window B to tray -> detaches view but does NOT abort lease B
    (winB.win as unknown as EventEmitter).emit("hide");
    expect(leaseB.signal.aborted).toBe(false);
    expect(guests[1].contents.isDestroyed()).toBe(false);
    expect(requests[1]({ url: "https://github.com/", method: "GET", resourceType: "mainFrame", webContentsId: guests[1].contents.id })).toBe(true);

    // Case 2: Close window A while window B is still alive -> lease A is revoked, lease B continues unaffected, and neither agent run is aborted
    await service.closeHost(winA.win);
    expect(leaseA.signal.aborted).toBe(true);
    expect(guests[0].contents.isDestroyed()).toBe(true);
    expect(isRunActive("a", "run-a")).toBe(true);
    expect(leaseB.signal.aborted).toBe(false);
    expect(guests[1].contents.isDestroyed()).toBe(false);
    expect(requests[1]({ url: "https://github.com/", method: "GET", resourceType: "mainFrame", webContentsId: guests[1].contents.id })).toBe(true);

    // Case 3: Close last remaining chat window B -> all remaining browser leases revoke and pages close, while agent runs remain active
    await service.closeHost(winB.win);
    expect(leaseB.signal.aborted).toBe(true);
    expect(guests[1].contents.isDestroyed()).toBe(true);
    expect(isRunActive("b", "run-b")).toBe(true);
    expect(requests[1]({ url: "https://github.com/", method: "GET", resourceType: "mainFrame", webContentsId: guests[1].contents.id })).toBe(false);

    // Subsequent browser call from the still-active run is rejected
    expect(await service.executeAgent(leaseB, { operation: "observe" }, { conversationId: "b", runId: "run-b", signal: new AbortController().signal, isCurrent: () => isRunActive("b", "run-b") })).toEqual({ ok: false, code: "cancelled" });

    bindingA.dispose(); bindingB.dispose(); targetsA.dispose(); targetsB.dispose();
    await service.dispose();
  });

  it("isolates cross-window and cross-session queries and pushes by target window, active conversation and generation", async () => {
    const profile = {};
    const pushed: Array<{ host: BrowserHostPort; conversationId: string | null; generation: number; pageUrl: string }> = [];
    const callbacks: Parameters<BrowserGuestPort<object>["installCallbacks"]>[0][] = [];
    const guests: BrowserGuestPort<object>[] = [];
    const makeWindow = (id: number) => {
      const topFrame = {}, wc = Object.assign(new EventEmitter(), { id, mainFrame: topFrame, isDestroyed: () => false });
      const win: BrowserHostPort = Object.assign(new EventEmitter(), {
        webContents: wc, isDestroyed: () => false, isVisible: () => true, isFocused: () => true,
        getContentSize: (): [number, number] => [800, 600],
        contentView: { addChildView: () => {}, removeChildView: () => {} },
      });
      return { win, sender: { sender: wc, senderFrame: topFrame } };
    };
    const winA = makeWindow(41), winB = makeWindow(42);
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const bindings = new Map<BrowserHostPort, ReturnType<typeof registerBrowserHostOwner<object>>>();

    const service = createBrowserService({
      profile, gateOpen: false, manualBrowsing: true,
      permissionPolicy: { hosts: ["example.com", "github.com"], actions: ["navigate", "observe", "click", "type"] },
      confirmPermission: async () => true,
      onChanged: (owner, page) => {
        pushed.push({ host: owner.host, conversationId: owner.conversationId, generation: owner.generation, pageUrl: page.url });
      },
      createSession: () => {
        const session = {};
        return {
          session, persistent: false,
          installRequestHandler: () => {}, denyPermissions: () => {},
          setProxy: async () => {}, closeAllConnections: async () => {},
          clearStorageData: async () => {}, clearCache: async () => {},
          clearAuthCache: async () => {}, clearHostResolverCache: async () => {}, runningWorkerCount: () => 0,
        };
      },
      createView: (session) => {
        let destroyed = false, url = "";
        const guest: BrowserGuestPort<object> = {
          contents: { id: 400 + guests.length, session, isDestroyed: () => destroyed },
          observe: async () => ({ snapshotId: "s", url, title: url, text: url, elements: [] }),
          act: async () => true,
          loadURL: async target => { url = target; },
          history: async () => {},
          snapshot: () => ({ url, canGoBack: false, canGoForward: false }),
          stop: () => {}, attach: () => {}, detach: () => {}, setBounds: () => {},
          destroy: () => { destroyed = true; },
          installCallbacks: next => { callbacks.push(next); },
        };
        guests.push(guest);
        return guest;
      },
      proxyFactory: async () => ({ endpoint: { host: "127.0.0.1", port: 1234, realm: "fixture" }, credentialsFor: () => null, revoke: async () => {} }),
    });

    const targetsA = createActiveChatTargetRegistry(), targetsB = createActiveChatTargetRegistry();
    const bindingA = registerBrowserHostOwner({ host: winA.win, profile, targets: targetsA, service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    const bindingB = registerBrowserHostOwner({ host: winB.win, profile, targets: targetsB, service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    bindings.set(winA.win, bindingA);
    bindings.set(winB.win, bindingB);

    // Window A opens session A with a live run lease
    targetsA.setActive({ sender: winA.win.webContents as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "ra" });
    bindingA.refresh();
    await service.dispatchPermission(winA.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe"] } });
    const ownerA = bindingA.getCurrentOwner()!;
    const leaseA = bindingA.retainRunLease(ownerA, { conversationId: "a", runId: "run-a" })!;
    const openedA = await service.executeAgent(leaseA, { operation: "open", url: "https://example.com/" }, { conversationId: "a", runId: "run-a", signal: new AbortController().signal, isCurrent: () => true });
    expect(openedA).toMatchObject({ ok: true, value: { conversationId: "a", url: "https://example.com/" } });
    const browserIdA = (openedA as { ok: true; value: { browserId: string } }).value.browserId;

    // Window B views session B: cannot read or control A's page or receive A's pushes
    targetsB.setActive({ sender: winB.win.webContents as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "rb" });
    bindingB.refresh();
    expect(await service.dispatch(winB.sender, { kind: "get" })).toEqual({ ok: true, value: null });
    expect(await service.dispatchPermission(winB.sender, { kind: "get" })).toMatchObject({ ok: true, value: { conversationId: "b", status: "required" } });
    expect(await service.dispatch(winB.sender, { kind: "navigate", browserId: browserIdA, url: "https://example.com/hijack" })).toEqual({ ok: false, code: "owner_mismatch" });

    // Even if window B tries to bind session A while window A actively displays A, window B is rejected
    targetsB.setActive({ sender: winB.win.webContents as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "rb" });
    bindingB.refresh();
    expect(await service.dispatch(winB.sender, { kind: "get" })).toEqual({ ok: false, code: "owner_mismatch" });

    // Background guest callback on A while window A switches to session C must NOT push to window A (showing C) or window B
    pushed.length = 0;
    targetsA.setActive({ sender: winA.win.webContents as unknown as WebContents, sessionId: "c", mode: "work", rendererTargetId: "ra" });
    bindingA.refresh();
    expect(await service.dispatch(winA.sender, { kind: "get" })).toEqual({ ok: true, value: null });
    callbacks[0]?.changed();
    expect(pushed).toEqual([]);

    // Switching window A back to A updates generation and delivers pushes only for the new generation on window A
    targetsA.setActive({ sender: winA.win.webContents as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "ra" });
    bindingA.refresh();
    expect(await service.dispatch(winA.sender, { kind: "get" })).toMatchObject({ ok: true, value: { browserId: browserIdA, conversationId: "a" } });
    const ownerA2 = bindingA.getCurrentOwner()!;
    expect(ownerA2.generation).toBeGreaterThan(ownerA.generation);
    callbacks[0]?.changed();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ host: winA.win, conversationId: "a", generation: ownerA2.generation, pageUrl: "https://example.com/" });

    bindingA.dispose(); bindingB.dispose(); targetsA.dispose(); targetsB.dispose();
    await service.dispose();
  });

  it("immediately invalidates network grants and drops in-flight results on permission revoke", async () => {
    const f = fixture(false, async () => true, true, false, false);
    const targets = createActiveChatTargetRegistry();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const pendingLoad = deferred<void>();
    let holdNextLoad = false;
    const pushed: unknown[] = [];
    const service = createBrowserService({
      profile: f.profile, gateOpen: false, manualBrowsing: true,
      permissionPolicy: { hosts: ["example.com"], actions: ["navigate", "observe"] },
      confirmPermission: async () => true,
      onChanged: (_owner, page) => { pushed.push(page); },
      createSession: () => {
        const session = {};
        return {
          session, persistent: false,
          installRequestHandler: handler => { f.requests.push(handler); },
          denyPermissions: () => {},
          setProxy: async () => {}, closeAllConnections: async () => {},
          clearStorageData: async () => {}, clearCache: async () => {},
          clearAuthCache: async () => {}, clearHostResolverCache: async () => {}, runningWorkerCount: () => 0,
        };
      },
      createView: (session) => {
        let destroyed = false, url = "";
        const guest: BrowserGuestPort<object> = {
          contents: { id: 500 + f.guests.length, session, isDestroyed: () => destroyed },
          observe: async () => ({ snapshotId: "s", url, title: url, text: url, elements: [] }),
          act: async () => true,
          loadURL: async target => { if (holdNextLoad) await pendingLoad.promise; url = target; },
          history: async () => {},
          snapshot: () => ({ url, canGoBack: false, canGoForward: false }),
          stop: () => {}, attach: () => {}, detach: () => {}, setBounds: () => {},
          destroy: () => { destroyed = true; },
          installCallbacks: () => {},
        };
        f.guests.push(guest);
        return guest;
      },
      proxyFactory: async () => ({ endpoint: { host: "127.0.0.1", port: 1234, realm: "fixture" }, credentialsFor: () => null, revoke: async () => {} }),
    });
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets, service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    targets.setActive({ sender: f.host.webContents as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    await service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe"] } });
    const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
    const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };
    const opened = await service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
    expect(opened).toMatchObject({ ok: true });
    const browserId = (opened as { ok: true; value: { browserId: string } }).value.browserId;
    await service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    expect(f.requests[0]({ url: "https://example.com/", method: "GET", resourceType: "mainFrame", webContentsId: f.guests[0].contents.id })).toBe(true);

    // Start an in-flight navigation, then revoke permission before it resolves
    holdNextLoad = true;
    const inFlight = service.executeAgent(lease, { operation: "navigate", url: "https://example.com/next" }, run);
    await new Promise(resolve => setTimeout(resolve, 0));
    const revoked = await service.dispatchPermission(f.sender, { kind: "revoke", conversationId: "a" });
    expect(revoked).toMatchObject({ ok: true, value: { status: "required" } });

    // Network grant is immediately invalid and lease is aborted
    expect(lease.signal.aborted).toBe(true);
    expect(f.requests[0]({ url: "https://example.com/", method: "GET", resourceType: "mainFrame", webContentsId: f.guests[0].contents.id })).toBe(false);

    // Resolving the old in-flight load after revoke must NOT deliver success or push any new update
    const pushesAfterRevoke = pushed.length;
    pendingLoad.resolve();
    expect(await inFlight).toEqual({ ok: false, code: "cancelled" });
    expect(pushed.length).toBe(pushesAfterRevoke);

    binding.dispose(); targets.dispose();
    await service.dispose();
    await f.service.dispose();
  });
});

describe("PR A-2 background read-only observe, 1px viewport invalidation and post-await rechecks", () => {
  function leasedFixture() {
    const profile = {};
    const topFrame = {};
    const effects: string[] = [];
    let visible = true, focused = true, minimized = false;
    const wc = Object.assign(new EventEmitter(), { id: 601, mainFrame: topFrame, isDestroyed: () => false });
    const host: BrowserHostPort = Object.assign(new EventEmitter(), {
      webContents: wc, isDestroyed: () => false,
      isVisible: () => visible, isFocused: () => focused, isMinimized: () => minimized,
      getContentSize: (): [number, number] => [800, 600],
      contentView: { addChildView: () => {}, removeChildView: () => {} },
    });
    const sender = { sender: wc, senderFrame: topFrame };
    let nextObserve = async () => {}, nextAct = async () => {}, nextLoad = async () => {};
    let snapshotIdCounter = 0;
    let currentRefLabel = "Old Submit";
    const guests: BrowserGuestPort<object>[] = [];
    const callbacks: Parameters<BrowserGuestPort<object>["installCallbacks"]>[0][] = [];
    const changed: import("../../../shared/manual-browser").BrowserOwnedPageDto[] = [];
    const service = createBrowserService({
      profile, gateOpen: false, manualBrowsing: true,
      permissionPolicy: { hosts: ["example.com", "github.com"], actions: ["navigate", "observe", "click", "type"] },
      confirmPermission: async () => true,
      onChanged: (_owner, page) => changed.push(page),
      createSession: () => {
        const session = {};
        return {
          session, persistent: false, installRequestHandler: () => {}, denyPermissions: () => {},
          setProxy: async () => {}, closeAllConnections: async () => {},
          clearStorageData: async () => {}, clearCache: async () => {},
          clearAuthCache: async () => {}, clearHostResolverCache: async () => {}, runningWorkerCount: () => 0,
        };
      },
      createView: (session) => {
        let destroyed = false, url = "";
        const guest: BrowserGuestPort<object> = {
          contents: { id: 700 + guests.length, session, isDestroyed: () => destroyed },
          observe: async () => {
            effects.push("observe");
            await nextObserve();
            return {
              snapshotId: `snap-${++snapshotIdCounter}`,
              url,
              title: "Page",
              text: currentRefLabel,
              elements: [{ ref: "1", tag: "button", role: "button", name: currentRefLabel }],
            };
          },
          act: async input => {
            effects.push(`${input.kind}:${"ref" in input ? input.ref : ""}`);
            await nextAct();
            return true;
          },
          loadURL: async target => {
            effects.push(`load:${target}`);
            await nextLoad();
            url = target;
          },
          history: async action => { effects.push(action); },
          snapshot: () => ({ url, canGoBack: true, canGoForward: true }),
          stop: () => { effects.push("stop"); },
          attach: () => { effects.push("attach"); },
          detach: () => { effects.push("detach"); },
          setBounds: () => {},
          destroy: () => { destroyed = true; effects.push("destroy"); },
          installCallbacks: next => callbacks.push(next),
        };
        guests.push(guest);
        return guest;
      },
      proxyFactory: async () => ({ endpoint: { host: "127.0.0.1", port: 1234, realm: "fixture" }, credentialsFor: () => null, revoke: async () => {} }),
    });
    const targets = createActiveChatTargetRegistry();
    return {
      profile, host, wc, sender, effects, guests, callbacks, changed, service, targets,
      setHostState(next: { visible?: boolean; focused?: boolean; minimized?: boolean }) {
        if (next.visible !== undefined) visible = next.visible;
        if (next.focused !== undefined) focused = next.focused;
        if (next.minimized !== undefined) minimized = next.minimized;
      },
      setElementLabel(label: string) { currentRefLabel = label; },
      delayObserve(fn: () => Promise<void>) { nextObserve = fn; },
      delayAct(fn: () => Promise<void>) { nextAct = fn; },
      delayLoad(fn: () => Promise<void>) { nextLoad = fn; },
    };
  }

  it("allows background observe on switch/hide/minimize while keeping blur blocked (Q1) and settling mutations as observe_required without killing the run", async () => {
    const f = leasedFixture();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com", "github.com"], actions: ["navigate", "observe", "click", "type"] } });
    const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
    const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };

    const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
    expect(opened).toMatchObject({ ok: true });
    const browserId = (opened as { ok: true; value: { browserId: string } }).value.browserId;
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    const firstObs = await f.service.executeAgent(lease, { operation: "observe" }, run);
    expect(firstObs).toMatchObject({ ok: true, value: { snapshotId: "snap-1" } });

    // Q1: blur while visible MUST still block observe and mutations
    f.setHostState({ focused: false });
    (f.host as unknown as EventEmitter).emit("blur");
    expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toEqual({ ok: false, code: "permission_denied" });
    expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: "snap-1", ref: "1" }, run)).toEqual({ ok: false, code: "permission_denied" });
    f.setHostState({ focused: true });
    (f.host as unknown as EventEmitter).emit("focus");
    expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toMatchObject({ ok: true, value: { snapshotId: "snap-2" } });

    // Switch, hide, minimize: observe succeeds; click/type/navigate/back/forward/reload settle as observe_required without guest act/loadURL/history
    const transitions = [
      {
        name: "switch",
        enter: () => { f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r1" }); binding.refresh(); },
        leave: async () => {
          f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r2" }); binding.refresh();
          await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
        },
      },
      {
        name: "hide",
        enter: () => { f.setHostState({ visible: false }); (f.host as unknown as EventEmitter).emit("hide"); },
        leave: async () => {
          f.setHostState({ visible: true }); (f.host as unknown as EventEmitter).emit("show");
          await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
        },
      },
      {
        name: "minimize",
        enter: () => { f.setHostState({ minimized: true }); (f.host as unknown as EventEmitter).emit("minimize"); },
        leave: async () => {
          f.setHostState({ minimized: false }); (f.host as unknown as EventEmitter).emit("restore");
          await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
        },
      },
    ];

    for (const t of transitions) {
      await f.service.executeAgent(lease, { operation: "observe" }, run);
      t.enter();
      expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toMatchObject({ ok: true });
      const effectBaseline = f.effects.length;
      for (const op of [
        { operation: "click", snapshotId: "snap-1", ref: "1" },
        { operation: "type", snapshotId: "snap-1", ref: "1", text: "hi" },
        { operation: "navigate", url: "https://github.com/" },
        { operation: "back" },
        { operation: "forward" },
        { operation: "reload" },
      ]) {
        expect(await f.service.executeAgent(lease, op, run), `${t.name}:${op.operation}`).toEqual({ ok: false, code: "observe_required" });
      }
      expect(f.effects.slice(effectBaseline)).toEqual([]);
      expect(lease.signal.aborted).toBe(false);
      await t.leave();
    }

    binding.dispose(); f.targets.dispose(); await f.service.dispose();
  });

  it("pauses leased agent input on human interaction until the trusted page resumes and observes again", async () => {
    const f = leasedFixture();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    try {
      f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
      binding.refresh();
      await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] } });
      const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
      const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };
      const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
      if (!opened.ok || !opened.value || !("browserId" in opened.value)) throw new Error("page missing");
      const browserId = opened.value.browserId;
      const command = { kind: "resume-agent", browserId };
      await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
      const before = await f.service.executeAgent(lease, { operation: "observe" }, run);
      if (!before.ok || !before.value || !("snapshotId" in before.value)) throw new Error("snapshot missing");
      f.callbacks[0]?.manualInput?.();
      expect(await f.service.dispatch(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { pausedByUser: true } });
      expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toEqual({ ok: false, code: "observe_required" });
      expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: before.value.snapshotId, ref: "1" }, run)).toEqual({ ok: false, code: "observe_required" });
      f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r2" });
      binding.refresh();
      expect(await f.service.dispatch(f.sender, command)).toEqual({ ok: false, code: "owner_mismatch" });
      expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toEqual({ ok: false, code: "observe_required" });
      f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r3" });
      binding.refresh();
      await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
      expect(await f.service.dispatch(f.sender, command)).toMatchObject({ ok: true, value: { pausedByUser: false } });
      expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: before.value.snapshotId, ref: "1" }, run)).toEqual({ ok: false, code: "observe_required" });
      expect(f.effects.filter(e => e.startsWith("click:"))).toEqual([]);
      expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toMatchObject({ ok: true });
    } finally { binding.dispose(); f.targets.dispose(); await f.service.dispose(); }
  });

  it("pauses the leased agent on an explicit take-over command, invalidates the observation and lets the trusted page resume it", async () => {
    const f = leasedFixture();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    try {
      f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
      binding.refresh();
      await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] } });
      const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
      const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };
      const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
      if (!opened.ok || !opened.value || !("browserId" in opened.value)) throw new Error("page missing");
      const browserId = opened.value.browserId;
      await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
      const before = await f.service.executeAgent(lease, { operation: "observe" }, run);
      if (!before.ok || !before.value || !("snapshotId" in before.value)) throw new Error("snapshot missing");
      expect(await f.service.dispatch(f.sender, { kind: "take-over-agent", browserId })).toMatchObject({ ok: true, value: { pausedByUser: true } });
      expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toEqual({ ok: false, code: "observe_required" });
      expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: before.value.snapshotId, ref: "1" }, run)).toEqual({ ok: false, code: "observe_required" });
      expect(f.effects.filter(e => e.startsWith("click:"))).toEqual([]);
      expect(await f.service.dispatch(f.sender, { kind: "resume-agent", browserId })).toMatchObject({ ok: true, value: { pausedByUser: false } });
      expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toMatchObject({ ok: true });
    } finally { binding.dispose(); f.targets.dispose(); await f.service.dispose(); }
  });

  it("lets the leased run close a page the user took over, without resuming the agent first", async () => {
    const f = leasedFixture();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    try {
      f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
      binding.refresh();
      await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] } });
      const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
      const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };
      const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
      if (!opened.ok || !opened.value || !("browserId" in opened.value)) throw new Error("page missing");
      await f.service.dispatch(f.sender, { kind: "layout", browserId: opened.value.browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
      f.callbacks[0]?.manualInput?.();
      expect(await f.service.dispatch(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { pausedByUser: true } });
      expect(await f.service.executeAgent(lease, { operation: "observe" }, run)).toEqual({ ok: false, code: "observe_required" });
      // A leased close consumes its lease, so the reply is not ok even without a takeover; the cleanup itself is the contract here.
      expect(await f.service.executeAgent(lease, { operation: "close" }, run)).not.toEqual({ ok: false, code: "observe_required" });
      expect(await f.service.dispatch(f.sender, { kind: "get" })).toEqual({ ok: true, value: null });
    } finally { binding.dispose(); f.targets.dispose(); await f.service.dispose(); }
  });

  it("denies background open before first open (Q8) and invalidates observation on any 1px viewport width or height change (Q7-1)", async () => {
    const f = leasedFixture();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] } });
    const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
    const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };

    // Q8: switch away after consent before first open -> open rejected in background
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    expect(await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run)).toEqual({ ok: false, code: "permission_denied" });
    expect(f.guests).toHaveLength(0);

    // Switch back -> panel mount recovers owner via get, then open succeeds
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r2" });
    binding.refresh();
    await f.service.dispatch(f.sender, { kind: "get" });
    const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
    expect(opened).toMatchObject({ ok: true });
    const browserId = (opened as { ok: true; value: { browserId: string } }).value.browserId;
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });

    // Q7-1: background observe then 1px width change invalidates old snapshot
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r2" });
    binding.refresh();
    const obsW = await f.service.executeAgent(lease, { operation: "observe" }, run);
    const snapW = (obsW as { ok: true; value: { snapshotId: string } }).value.snapshotId;
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r3" });
    binding.refresh();
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 401, height: 300 } });
    expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: snapW, ref: "1" }, run)).toEqual({ ok: false, code: "observe_required" });
    expect(f.effects.filter(e => e.startsWith("click:"))).toEqual([]);

    // Same for 1px height change
    const obsH = await f.service.executeAgent(lease, { operation: "observe" }, run);
    const snapH = (obsH as { ok: true; value: { snapshotId: string } }).value.snapshotId;
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 401, height: 299 } });
    expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: snapH, ref: "1" }, run)).toEqual({ ok: false, code: "observe_required" });

    binding.dispose(); f.targets.dispose(); await f.service.dispose();
  });

  it("a new page's first layouts while its open is still loading do not cancel that open", async () => {
    const f = leasedFixture();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] } });
    const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
    const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };
    const gate = deferred<void>();
    f.delayLoad(() => gate.promise);
    const opening = f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
    await new Promise(resolve => setTimeout(resolve, 0));
    const shown = await f.service.dispatch(f.sender, { kind: "get" }) as { ok: true; value: { browserId: string } };
    const browserId = shown.value.browserId;
    // The panel sees the new browserId mid-load: it may first send no bounds, then the real ones.
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: null });
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    gate.resolve();
    expect(await opening).toMatchObject({ ok: true, value: { browserId, url: "https://example.com/", loading: false } });
    binding.dispose(); f.targets.dispose(); await f.service.dispose();
  });

  it("clears the switch-back notice when the page is re-attached, so the panel settles before the fresh snapshot", async () => {
    const f = leasedFixture();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] } });
    const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
    const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };
    const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
    const browserId = (opened as { ok: true; value: { browserId: string } }).value.browserId;
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: "snap-1", ref: "1" }, run)).toEqual({ ok: false, code: "observe_required" });
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r2" });
    binding.refresh();
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    const shown = await f.service.dispatch(f.sender, { kind: "get" }) as { ok: true; value: { agentBlockedReason?: string } };
    expect(shown.value.agentBlockedReason).toBeUndefined();
    // The panel grows once the notice is gone; only after that does the agent observe, and its snapshot stays valid.
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 340 } });
    const fresh = await f.service.executeAgent(lease, { operation: "observe" }, run) as { ok: true; value: { snapshotId: string } };
    expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: fresh.value.snapshotId, ref: "1" }, run)).toMatchObject({ ok: true });
    expect(f.effects.filter(effect => effect.startsWith("click:"))).toEqual(["click:1"]);
    binding.dispose(); f.targets.dispose(); await f.service.dispose();
  });
  it("handles concurrent race conditions: simultaneous release & input, permission change while detached, and reused ref on new element", async () => {
    const f = leasedFixture();
    const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
    const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] } });
    const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-1" })!;
    const run = { conversationId: "a", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };

    const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
    const browserId = (opened as { ok: true; value: { browserId: string } }).value.browserId;
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    const oldObs = await f.service.executeAgent(lease, { operation: "observe" }, run);
    const oldSnap = (oldObs as { ok: true; value: { snapshotId: string } }).value.snapshotId;

    // Race 3: switch away, DOM updates with a DIFFERENT button reusing the exact same ref="1", switch back without re-observing
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r1" });
    binding.refresh();
    f.setElementLabel("Delete Forever");
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r2" });
    binding.refresh();
    await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    // Reused ref with old snapshotId MUST fail with observe_required and NEVER invoke guest.act
    expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: oldSnap, ref: "1" }, run)).toEqual({ ok: false, code: "observe_required" });
    expect(f.effects.filter(e => e.startsWith("click:"))).toEqual([]);

    // Fresh foreground observe returns the new label + new snapshotId; only that new snapshotId can click
    const freshObs = await f.service.executeAgent(lease, { operation: "observe" }, run);
    expect(freshObs).toMatchObject({ ok: true, value: { elements: [{ ref: "1", name: "Delete Forever" }] } });
    const freshSnap = (freshObs as { ok: true; value: { snapshotId: string } }).value.snapshotId;

    // Race 1: op release / dispatch racing at the exact same tick as focus/manual-presentation loss
    f.setHostState({ focused: false });
    (f.host as unknown as EventEmitter).emit("blur");
    expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: freshSnap, ref: "1" }, run)).toEqual({ ok: false, code: "permission_denied" });
    expect(f.effects.filter(e => e.startsWith("click:"))).toEqual([]);

    // Re-focus, re-observe, and test permission change during detached/paused state (Race 2)
    f.setHostState({ focused: true });
    (f.host as unknown as EventEmitter).emit("focus");
    const obs3 = await f.service.executeAgent(lease, { operation: "observe" }, run);
    const snap3 = (obs3 as { ok: true; value: { snapshotId: string } }).value.snapshotId;
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r2" });
    binding.refresh();
    // Change/revoke permission during detached/switch cycle -> old lease cannot continue after switch-back
    f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r3" });
    binding.refresh();
    await f.service.dispatchPermission(f.sender, { kind: "revoke", conversationId: "a" });
    await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe"] } });
    expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: snap3, ref: "1" }, run)).toEqual({ ok: false, code: "cancelled" });
    // Even if a fresh lease is minted for the narrowed grant, narrowed grant (no click) rejects click with permission_denied
    const narrowedLease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: "run-2" })!;
    expect(await f.service.executeAgent(narrowedLease, { operation: "click", snapshotId: snap3, ref: "1" }, { ...run, runId: "run-2" })).toEqual({ ok: false, code: "permission_denied" });

    binding.dispose(); f.targets.dispose(); await f.service.dispose();
  });

  it("re-checks stillCurrent, samePresentation and requestId after every await in observe, act and loadURL", async () => {
    for (const opKind of ["observe", "act", "loadURL"] as const) {
      for (const disruption of ["requestId", "presentationRevision", "leaseRevoke"] as const) {
        const f = leasedFixture();
        const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
        const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
        f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
        binding.refresh();
        await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com", "github.com"], actions: ["navigate", "observe", "click", "type"] } });
        const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: `run-${opKind}-${disruption}` })!;
        const run = { conversationId: "a", runId: `run-${opKind}-${disruption}`, signal: new AbortController().signal, isCurrent: () => true };

        const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
        const browserId = (opened as { ok: true; value: { browserId: string } }).value.browserId;
        await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
        const obs = await f.service.executeAgent(lease, { operation: "observe" }, run);
        const snap = (obs as { ok: true; value: { snapshotId: string } }).value.snapshotId;

        const gate = deferred<void>();
        if (opKind === "observe") f.delayObserve(() => gate.promise);
        else if (opKind === "act") f.delayAct(() => gate.promise);
        else f.delayLoad(() => gate.promise);

        const inFlight = opKind === "observe"
          ? f.service.executeAgent(lease, { operation: "observe" }, run)
          : opKind === "act"
            ? f.service.executeAgent(lease, { operation: "click", snapshotId: snap, ref: "1" }, run)
            : f.service.executeAgent(lease, { operation: "navigate", url: "https://github.com/" }, run);

        await new Promise(resolve => setTimeout(resolve, 0));

        if (disruption === "requestId") {
          if (opKind === "loadURL") {
            // Stop command aborts the pending navigation and advances page.requestId mid-await
            await f.service.dispatch(f.sender, { kind: "stop", browserId });
          } else {
            // Simulate a page-initiated navigation advancing page.requestId mid-await
            f.callbacks[0]?.started("https://example.com/other");
          }
        } else if (disruption === "presentationRevision") {
          f.setHostState({ focused: false });
          (f.host as unknown as EventEmitter).emit("blur");
        } else {
          binding.releaseRunLease("a", run.runId);
        }

        gate.resolve();
        const res = await inFlight;
        expect(res.ok, `${opKind}/${disruption}`).toBe(false);
        expect(["cancelled", "owner_mismatch"], `${opKind}/${disruption}`).toContain((res as { ok: false; code: string }).code);
        if (opKind === "loadURL") {
          const pageAfter = await f.service.dispatch(f.sender, { kind: "get" });
          const after = (pageAfter as { ok: true; value: { url: string; loading: boolean } | null }).value;
          if (disruption === "requestId") expect(after?.url).not.toBe("https://github.com/");
          // The load already happened when presentation changed: the page shows where it really is and stops loading.
          if (disruption === "presentationRevision") expect(after).toMatchObject({ url: "https://github.com/", loading: false });
        }
        binding.dispose(); f.targets.dispose(); await f.service.dispose();
      }
    }
  });

  it("rejects background snapshots after re-attach with unchanged viewport size across switch/hide/minimize, while preserving foreground snapshots on repeated attached layout", async () => {
    const cases = ["switch", "hide", "minimize"] as const;
    for (const mode of cases) {
      const f = leasedFixture();
      const { registerBrowserHostOwner } = await import("./browser-host-owner.test-support");
      const binding = registerBrowserHostOwner({ host: f.host, profile: f.profile, targets: f.targets, service: f.service, readSession: id => ({ id, mode: "work" }), isRunActive: () => true });
      f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r1" });
      binding.refresh();
      await f.service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate", "observe", "click", "type"] } });
      const lease = binding.retainRunLease(binding.getCurrentOwner()!, { conversationId: "a", runId: `run-bg-${mode}` })!;
      const run = { conversationId: "a", runId: `run-bg-${mode}`, signal: new AbortController().signal, isCurrent: () => true };

      const opened = await f.service.executeAgent(lease, { operation: "open", url: "https://example.com/" }, run);
      const browserId = (opened as { ok: true; value: { browserId: string } }).value.browserId;
      await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });

      // Leave foreground via switch / hide / minimize
      if (mode === "switch") {
        f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "b", mode: "work", rendererTargetId: "r1" });
        binding.refresh();
      } else if (mode === "hide") {
        f.setHostState({ visible: false });
        (f.host as unknown as EventEmitter).emit("hide");
      } else {
        f.setHostState({ minimized: true });
        (f.host as unknown as EventEmitter).emit("minimize");
      }

      // Take a background observation while detached, then mutate the DOM label under the same ref
      const bgObs = await f.service.executeAgent(lease, { operation: "observe" }, run);
      expect(bgObs, `${mode}: bg observe`).toMatchObject({ ok: true });
      const bgSnap = (bgObs as { ok: true; value: { snapshotId: string } }).value.snapshotId;
      f.setElementLabel("Delete Forever");

      // Return to foreground with the EXACT same 400x300 viewport bounds
      if (mode === "switch") {
        f.targets.setActive({ sender: f.wc as unknown as WebContents, sessionId: "a", mode: "work", rendererTargetId: "r2" });
        binding.refresh();
      } else if (mode === "hide") {
        f.setHostState({ visible: true });
        (f.host as unknown as EventEmitter).emit("show");
      } else {
        f.setHostState({ minimized: false });
        (f.host as unknown as EventEmitter).emit("restore");
      }
      await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });

      // Background snapshot MUST NOT be usable for click/type even though viewport size is unchanged
      expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: bgSnap, ref: "1" }, run), `${mode}: click with bgSnap`).toEqual({ ok: false, code: "observe_required" });
      expect(await f.service.executeAgent(lease, { operation: "type", snapshotId: bgSnap, ref: "1", text: "x" }, run), `${mode}: type with bgSnap`).toEqual({ ok: false, code: "observe_required" });
      expect(f.effects.filter(e => e.startsWith("click:") || e.startsWith("type:")), `${mode}: no guest act`).toEqual([]);

      // Fresh foreground observe returns the updated label and its snapshotId succeeds for click
      const fgObs = await f.service.executeAgent(lease, { operation: "observe" }, run);
      expect(fgObs, `${mode}: fg observe`).toMatchObject({ ok: true, value: { elements: [{ ref: "1", name: "Delete Forever" }] } });
      const fgSnap = (fgObs as { ok: true; value: { snapshotId: string } }).value.snapshotId;
      expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: fgSnap, ref: "1" }, run), `${mode}: click with fgSnap`).toMatchObject({ ok: true });
      expect(f.effects.some(e => e.startsWith("click:")), `${mode}: guest click executed`).toBe(true);

      // While already attached, repeated layout with identical 400x300 bounds MUST preserve a foreground snapshot
      const fgObs2 = await f.service.executeAgent(lease, { operation: "observe" }, run);
      const fgSnap2 = (fgObs2 as { ok: true; value: { snapshotId: string } }).value.snapshotId;
      await f.service.dispatch(f.sender, { kind: "layout", browserId, bounds: { x: 0, y: 0, width: 400, height: 300 } });
      expect(await f.service.executeAgent(lease, { operation: "click", snapshotId: fgSnap2, ref: "1" }, run), `${mode}: repeated same-bounds attached layout preserves snapshot`).toMatchObject({ ok: true });

      binding.dispose(); f.targets.dispose(); await f.service.dispose();
    }
  });
});

async function authorizedLinkActionFixture() {
  const f = fixture(false, async () => true, true, true), service = f.service;
  const source = "https://example.com/", target = "https://example.com/result";
  expect(await service.dispatchPermission(f.sender, { kind: "request", scope: { mode: "manual", web: true, hosts: [], resourceHosts: [], actions: ["navigate"] } })).toMatchObject({ ok: true });
  const opened = await service.dispatch(f.sender, { kind: "open", url: source });
  expect(opened).toMatchObject({ ok: true });
  await showPage(f);
  expect(await service.dispatch(f.sender, { kind: "enable-agent" })).toMatchObject({ ok: true, value: { agentControlled: true } });
  const runAbort = new AbortController(), leaseAbort = new AbortController();
  const run = { conversationId: "actual-work-fixture", runId: "click-run", signal: runAbort.signal, isCurrent: () => !runAbort.signal.aborted };
  const lease = Object.freeze({ kind: "run" as const, leaseId: "click-lease", conversationId: run.conversationId, runId: run.runId, profile: f.profile, host: f.host, signal: leaseAbort.signal, isCurrent: () => !leaseAbort.signal.aborted });
  expect(service.attachRunLease(f.owner(), lease)).toBe(true);
  const guest = f.guests[0], callbacks = f.callbacks[0];
  guest.observe = async () => ({ snapshotId: "link-snapshot", url: source, title: "Fixture", text: "Ordinary link", elements: [{ ref: "1", tag: "a", role: "link", name: "Ordinary link", href: target }] });
  expect(await service.executeAgent(lease, { operation: "observe" }, run)).toMatchObject({ ok: true, value: { snapshotId: "link-snapshot" } });
  const before = await service.dispatch(f.sender, { kind: "get" });
  if (!before.ok || !before.value) throw Error("missing page");
  const initialRequestId = before.value.requestId;
  return { ...f, run, lease, runAbort, leaseAbort, guest, native: callbacks, source, target, initialRequestId,
    click: () => service.executeAgent(lease, { operation: "click", snapshotId: "link-snapshot", ref: "1" }, run) };
}

it("returns positive receipt when the exact ordinary link starts its own navigation before the act promise settles", async () => {
  const f = await authorizedLinkActionFixture(), marker = {};
  try {
    f.guest.act = async () => {
      expect(f.native.allowsNavigation(f.target)).toBe(true);
      // Native Chromium order was independently observed: started -> act result -> changed.
      f.native.started(f.target, false, marker);
      const during = await f.service.dispatch(f.sender, { kind: "get" });
      expect(during).toMatchObject({ ok: true, value: { requestId: f.initialRequestId + 1, pendingUrl: f.target, loading: true } });
      return { ok: true, navigation: { start: marker, url: f.target } };
    };
    expect(await f.click()).toMatchObject({ ok: true, value: { requestId: f.initialRequestId + 1, pendingUrl: f.target, loading: true } });
    // The old snapshot is consumed, not made valid by the positive receipt.
    expect(await f.click()).toMatchObject({ ok: false });
    f.guest.snapshot = () => ({ url: f.target, canGoBack: true, canGoForward: false });
    f.native.changed();
    expect(await f.service.dispatch(f.sender, { kind: "get" })).toMatchObject({ ok: true, value: { url: f.target, loading: false, canGoBack: true } });
  } finally { await f.service.dispose(); }
});

it.each(["no receipt", "different start", "second start", "native failure", "manual takeover", "run abort", "lease revoked", "blur", "grant disabled"] as const)(
  "does not turn %s into a successful link click",
  async variant => {
    const f = await authorizedLinkActionFixture(), marker = {};
    try {
      f.guest.act = async () => {
        f.native.started(f.target, false, marker);
        if (variant === "second start") f.native.started(f.target, false, {});
        if (variant === "native failure") f.native.failed(-111, f.target);
        if (variant === "manual takeover") f.native.manualInput?.();
        if (variant === "run abort") f.runAbort.abort();
        if (variant === "lease revoked") f.leaseAbort.abort();
        if (variant === "blur") { f.host.isFocused = () => false; (f.host as unknown as EventEmitter).emit("blur"); }
        if (variant === "grant disabled") await f.service.dispatch(f.sender, { kind: "disable-agent" });
        if (variant === "no receipt") return true;
        return { ok: true, navigation: { start: variant === "different start" ? {} : marker, url: f.target } };
      };
      expect(await f.click()).toMatchObject({ ok: false });
    } finally { await f.service.dispose(); }
  }
);

it("reports a valid link start across an allowed native redirect without granting new authority", async () => {
  const f = await authorizedLinkActionFixture(), marker = {}, redirected = "https://example.com/final";
  try {
    f.guest.act = async () => {
      expect(f.native.allowsNavigation(f.target)).toBe(true);
      f.native.started(f.target, false, marker);
      expect(f.native.allowsNavigation(redirected)).toBe(true);
      f.native.started(redirected, true);
      return { ok: true, navigation: { start: marker, url: f.target } };
    };
    expect(await f.click()).toMatchObject({ ok: true, value: { requestId: f.initialRequestId + 1, pendingUrl: redirected, loading: true } });
  } finally { await f.service.dispose(); }
});

it("does not report a blocked link click as success even when no native start changes requestId", async () => {
  const f = await authorizedLinkActionFixture();
  try {
    f.guest.act = async () => {
      expect(f.native.allowsNavigation("http://example.com/")).toBe(false);
      return true;
    };
    expect(await f.click()).toMatchObject({ ok: false });
  } finally { await f.service.dispose(); }
});

it.each(["arrives", "fails", "revoked", "superseded", "times out"] as const)(
  "settles a read-only follow-up after the link %s without another click or authorization",
  async outcome => {
    const f = await authorizedLinkActionFixture(), marker = {};
    try {
      const act = vi.fn(async () => {
        f.native.started(f.target, false, marker);
        return { ok: true as const, navigation: { start: marker, url: f.target } };
      });
      f.guest.act = act;
      expect(await f.click()).toMatchObject({ ok: true, value: { loading: true } });
      const read = vi.fn(async () => ({ snapshotId: "arrived", url: f.target, title: "Result", text: "Target marker", elements: [] }));
      f.guest.observe = read;
      vi.useFakeTimers();
      const next = f.service.executeAgent(f.lease, { operation: "observe" }, f.run);
      expect(read).not.toHaveBeenCalled();
      if (outcome === "arrives") {
        f.guest.snapshot = () => ({ url: f.target, canGoBack: true, canGoForward: false });
        f.native.changed();
        expect(await next).toMatchObject({ ok: true, value: { url: f.target, text: "Target marker" } });
      } else if (outcome === "fails") {
        f.native.failed(-105, f.target);
        expect(await next).toEqual({ ok: false, code: "load_failed" });
      } else if (outcome === "revoked") {
        f.leaseAbort.abort();
        expect(await next).toMatchObject({ ok: false });
      } else if (outcome === "superseded") {
        f.native.started(f.source);
        expect(await next).toEqual({ ok: false, code: "cancelled" });
      } else {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await next).toEqual({ ok: false, code: "page_loading" });
      }
      expect(read).toHaveBeenCalledTimes(outcome === "arrives" ? 1 : 0);
      expect(act).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); await f.service.dispose(); }
  }
);

it("does not return the last document if the native load fails while the guest read is in flight", async () => {
  const f = await authorizedLinkActionFixture();
  try {
    f.guest.observe = async () => {
      f.native.failed(-105);
      return { snapshotId: "old", url: f.source, title: "Old", text: "Previous document", elements: [] };
    };
    expect(await f.service.executeAgent(f.lease, { operation: "observe" }, f.run)).toEqual({ ok: false, code: "load_failed" });
  } finally { await f.service.dispose(); }
});

it("reports only actual workspace action lifecycle and displays a geometry marker only after a valid non-navigating receipt", async () => {
  const f = await authorizedLinkActionFixture();
  const geometry = { x: 10, y: 20, width: 30, height: 40, viewportWidth: 300, viewportHeight: 200 };
  const action = deferred<void>(), started = deferred<void>();
  const clear = vi.fn(), show = vi.fn();
  f.guest.clearActionMarker = clear;
  f.guest.showActionMarker = show;
  f.guest.act = async (_input, receipt) => { started.resolve(); await action.promise; receipt?.(geometry); return true; };
  try {
    const pending = f.click();
    await started.promise;
    expect(f.changed.at(-1)).toMatchObject({ agentAction: { kind: "click", phase: "running" } });
    expect(show).not.toHaveBeenCalled();
    action.resolve();
    const result = await pending;
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty("value.agentAction");
    expect(result).not.toHaveProperty("value.visualTarget");
    expect(f.changed.at(-1)).toMatchObject({ agentAction: { kind: "click", phase: "done" } });
    expect(show).toHaveBeenCalledExactlyOnceWith("click", geometry);
    const page = await f.service.dispatch(f.sender, { kind: "get" });
    if (!page.ok || !page.value) throw Error("missing page");
    await f.service.dispatch(f.sender, { kind: "take-over-agent", browserId: page.value.browserId });
    expect(clear).toHaveBeenCalled();
    expect(f.changed.at(-1)).not.toHaveProperty("agentAction");
    expect(f.changed.at(-1)).toMatchObject({ pausedByUser: true });
  } finally { await f.service.dispose(); }
});
it.each(["failed", "manual takeover", "tab detached", "run cancelled", "navigation"] as const)(
  "does not display a position from a %s workspace action", async (outcome) => {
    const f = await authorizedLinkActionFixture(), identity = {};
    const geometry = { x:10,y:20,width:30,height:40,viewportWidth:300,viewportHeight:200 };
    const marker = vi.fn(), clear = vi.fn(), action = deferred<void>(), started = deferred<void>();
    f.guest.showActionMarker = marker; f.guest.clearActionMarker = clear;
    f.guest.act = async (_input, receipt) => {
      started.resolve(); await action.promise;
      receipt?.(geometry);
      if (outcome === "navigation") {
        f.native.started(f.target, false, identity);
        return { ok:true, navigation: { start:identity,url:f.target } };
      }
      return outcome !== "failed";
    };
    try {
      const pending = f.click(); await started.promise;
      if (outcome === "manual takeover") f.native.manualInput?.();
      if (outcome === "run cancelled") f.runAbort.abort();
      if (outcome === "tab detached") {
        const page = await f.service.dispatch(f.sender, {kind:"get"});
        if (!page.ok || !page.value) throw Error("missing page");
        await f.service.dispatch(f.sender,{kind:"layout",browserId:page.value.browserId,bounds:null});
      }
      action.resolve(); await pending;
      expect(marker).not.toHaveBeenCalled();
      if (outcome === "failed") expect(f.changed.at(-1)).toMatchObject({ agentAction:{kind:"click",phase:"failed"} });
      else if (outcome !== "navigation") {
        expect(clear).toHaveBeenCalled();
        expect(f.changed.at(-1)).not.toHaveProperty("agentAction");
      }
    } finally { await f.service.dispose(); }
  });

it.each([
  [{outcome:"moved",deltaY:100},"done"],
  [{outcome:"boundary",deltaY:0},"boundary"],
  [{outcome:"not_scrollable",deltaY:0},"not_scrollable"],
  [null,"unconfirmed"],
] as const)("uses only the actual scroll result for toolbar feedback (%s), never a made-up pointer", async (result, phase) => {
  const f = await authorizedLinkActionFixture(), marker = vi.fn(), clear = vi.fn();
  const gate = deferred<void>(), started = deferred<void>();
  f.guest.showActionMarker = marker; f.guest.clearActionMarker = clear;
  f.guest.scroll = async () => {started.resolve(); await gate.promise; return result;};
  try {
    const pending=f.service.executeAgent(f.lease,{operation:"scroll",direction:"down",snapshotId:"link-snapshot"},f.run);
    await started.promise;
    expect(clear).toHaveBeenCalled();
    expect(f.changed.at(-1)).toMatchObject({agentAction:{kind:"scroll",phase:"running"}});
    expect(marker).not.toHaveBeenCalled();
    gate.resolve();
    expect(await pending).toEqual(result ? {ok:true,value:result} : {ok:false,code:"scroll_unconfirmed"});
    expect(f.changed.at(-1)).toMatchObject({agentAction:{kind:"scroll",phase}});
    expect(marker).not.toHaveBeenCalled();
  } finally { gate.resolve(); await f.service.dispose(); }
});

it.each(["unchanged","resize","switch tab","blur"] as const)("after handback and a fresh observe, %s cannot fabricate a native scroll", async transition => {
  const f=await authorizedLinkActionFixture();
  const scroll=vi.fn(async()=>({outcome:"moved" as const,deltaY:100}));
  f.guest.scroll=scroll;
  try {
    const current=await f.service.dispatch(f.sender,{kind:"get"});
    if(!current.ok||!current.value)throw Error("missing fixture page");
    const browserId=current.value.browserId;
    expect(await f.service.dispatch(f.sender,{kind:"take-over-agent",browserId})).toMatchObject({ok:true,value:{pausedByUser:true}});
    expect(await f.service.dispatch(f.sender,{kind:"resume-agent",browserId})).toMatchObject({ok:true,value:{pausedByUser:false,agentBlockedReason:"observe_required"}});
    const observed=await f.service.executeAgent(f.lease,{operation:"observe"},f.run);
    expect(observed).toMatchObject({ok:true,value:{snapshotId:"link-snapshot"}});
    expect(f.changed.at(-1)).toMatchObject({agentAction:{kind:"observe",phase:"done"}});
    expect(f.changed.at(-1)).not.toHaveProperty("agentBlockedReason","observe_required");
    if(transition==="blur")(f.host as unknown as EventEmitter).emit("blur");
    else if(transition==="switch tab")await f.service.dispatch(f.sender,{kind:"layout",browserId,bounds:null});
    else await f.service.dispatch(f.sender,{kind:"layout",browserId,bounds:{x:0,y:0,width:300,height:transition==="resize"?160:200}});
    const result=await f.service.executeAgent(f.lease,{operation:"scroll",direction:"down",snapshotId:"link-snapshot"},f.run);
    if(transition==="unchanged"){
      expect(result).toEqual({ok:true,value:{outcome:"moved",deltaY:100}});expect(scroll).toHaveBeenCalledOnce();
    }else{
      expect(result.ok).toBe(false);expect(scroll).not.toHaveBeenCalled();
    }
  } finally {await f.service.dispose();}
});
