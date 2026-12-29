import { useEffect, useRef, useState } from "react";
import type { SideControlPatch } from "../../../../../shared/side-session-controls";
import type { SideChatApi, SideChatKey, SideEvent, SideSnapshot } from "../../../../../shared/side-chat";

type Connection = "connecting" | "ready" | "closing" | "open-failed" | "unavailable";
interface View {
  parent?: string;
  connection: Connection;
  snapshot?: SideSnapshot;
  pendingIntent?: string;
  stopping?: boolean;
  approvalPending?: string;
  notice?: string;
}
interface Refresh {
  key: SideChatKey;
  again: boolean;
  promise: Promise<void>;
}
interface Scope extends View {
  api: SideChatApi;
  mounted: boolean;
  key?: SideChatKey;
  refreshing?: Refresh;
  pendingRunId?: string;
  blocked?: boolean;
  revokedKeys: Set<string>;
}
const keyOf = (snapshot: SideChatKey): SideChatKey => ({ sideId: snapshot.sideId, generation: snapshot.generation });
const keyName = ({ sideId, generation }: SideChatKey) => JSON.stringify([sideId, generation]);
const MAX_PENDING_REVOCATIONS = 8;
const sameKey = (left: SideChatKey | undefined, right: SideChatKey) =>
  !!left && left.sideId === right.sideId && left.generation === right.generation;
const unavailable = (): never => { throw Error("SIDE_CHAT_UNAVAILABLE"); };

// A tab can unmount/remount while Main is still settling its original lease.
// Serialize across component instances in this window, including StrictMode and clear.
let lifecycle: Promise<void> = Promise.resolve();
function queue(operation: () => Promise<void>): void {
  lifecycle = lifecycle.then(operation, operation).catch(() => undefined);
}

export function useSideChat(parent: string | undefined, api: SideChatApi | undefined, expectedBinding?: string) {
  const active = useRef<Scope | undefined>(undefined);
  const [view, setView] = useState<View>({ parent, connection: api && parent ? "connecting" : "unavailable" });
  const current = (scope: Scope) => scope.mounted && active.current === scope;
  const publish = (scope: Scope) => {
    if (!current(scope)) return;
    setView({ parent: scope.parent, connection: scope.connection, snapshot: scope.snapshot,
      pendingIntent: scope.pendingIntent, stopping: scope.stopping, approvalPending: scope.approvalPending, notice: scope.notice });
  };
  const valid = (scope: Scope, key: SideChatKey) => current(scope) && !scope.blocked && scope.connection !== "closing" && sameKey(scope.key, key);
  function invalidate(scope: Scope, connection: "unavailable" | "open-failed" = "unavailable"): void {
    scope.blocked = true; // lease retirement is irreversible, never an automatic reopen/replay
    scope.key = undefined; scope.snapshot = undefined; scope.pendingIntent = undefined; scope.pendingRunId = undefined;
    scope.stopping = false; scope.approvalPending = undefined; scope.notice = undefined; scope.refreshing = undefined; scope.connection = connection;
    publish(scope);
  }
  async function close(scope: Scope): Promise<boolean> {
    const key = scope.key;
    scope.key = undefined;
    scope.refreshing = undefined;
    if (!key) return !scope.blocked;
    try {
      const result = await scope.api.close(key);
      if (!result.ok) scope.blocked = true;
      return result.ok;
    } catch { scope.blocked = true; return false; }
  }
  async function open(scope: Scope): Promise<void> {
    if (!current(scope) || !scope.parent || scope.blocked) return;
    scope.connection = "connecting";
    publish(scope);
    try {
      const next = await (expectedBinding ? scope.api.open(scope.parent,expectedBinding) : scope.api.open(scope.parent));
      scope.key = keyOf(next);
      if (!current(scope) || scope.blocked) { await close(scope); return; }
      if (scope.revokedKeys.has(keyName(next))) { invalidate(scope); return; }
      scope.revokedKeys.clear();
      scope.snapshot = next;
      scope.connection = "ready";
      publish(scope);
    } catch {
      if (current(scope)) {
        // Refused admission is not evidence of a previously valid side conversation expiring.
        scope.connection = "open-failed";
        scope.snapshot = undefined;
        publish(scope);
      }
    }
  }
  function refresh(scope: Scope): Promise<void> {
    const key = scope.key;
    if (!key || !valid(scope, key)) return Promise.resolve();
    if (scope.refreshing && sameKey(scope.refreshing.key, key)) {
      scope.refreshing.again = true;
      return scope.refreshing.promise;
    }
    const control: Refresh = { key, again: false, promise: Promise.resolve() };
    scope.refreshing = control;
    control.promise = (async () => {
      do {
        control.again = false;
        try {
          const next = await scope.api.status(key);
          if (!valid(scope, key) || scope.refreshing !== control) return;
          if (!sameKey(next, key)) return unavailable();
          if (!scope.snapshot || next.seq >= scope.snapshot.seq) {
            scope.snapshot = next;
            scope.connection = "ready";
            publish(scope);
          }
        } catch {
          if (valid(scope, key) && scope.refreshing === control) {
            scope.connection = "unavailable";
            scope.snapshot = undefined; // never keep a view after host authority is no longer confirmed
            scope.pendingIntent = undefined; scope.pendingRunId = undefined;
            publish(scope);
          }
          return;
        }
      } while (control.again && valid(scope, key) && scope.refreshing === control);
    })().finally(() => { if (scope.refreshing === control) scope.refreshing = undefined; });
    return control.promise;
  }
  function receive(scope: Scope, event: SideEvent): void {
    if (!current(scope)) return;
    if (event.type === "revoked") {
      // A gap never defers retirement to status: the Main record may already be gone.
      // Explicit Clear has already erased the view and will only reopen after its close ACK.
      if (scope.connection === "closing" || scope.blocked) return;
      if (scope.key) {
        if (sameKey(scope.key, event) && (!scope.snapshot || event.seq > scope.snapshot.seq)) invalidate(scope);
      } else if (scope.connection === "connecting") {
        const name = keyName(event);
        if (!scope.revokedKeys.has(name) && scope.revokedKeys.size >= MAX_PENDING_REVOCATIONS) invalidate(scope, "open-failed");
        else scope.revokedKeys.add(name); // match even when the original open ACK arrives later
      }
      return;
    }
    if (!scope.key || !valid(scope, scope.key) || !sameKey(scope.key, event)) return;
    const snapshot = scope.snapshot;
    if (snapshot && event.seq <= snapshot.seq) return;
    // Frames that arrive before ACK, terminal frames, and any sequence gap are recovered from
    // the single Main snapshot. No renderer history, replayed user send or speculative ID.
    if (!snapshot || event.seq !== snapshot.seq + 1 || snapshot.phase !== "running"
        || event.intentId !== snapshot.intentId || event.runId !== snapshot.runId
        || event.assistantTurnId !== snapshot.assistantTurnId || event.type !== "text-delta"
        || typeof event.text !== "string") {
      void refresh(scope);
      return;
    }
    const target = snapshot.messages.find(row => row.role === "assistant" && row.id === event.assistantTurnId);
    if (!target) { void refresh(scope); return; }
    scope.snapshot = { ...snapshot, seq: event.seq,
      messages: snapshot.messages.map(row => row === target ? { ...row, text: row.text + event.text } : row) };
    publish(scope);
  }

  useEffect(() => {
    if (!api || !parent) {
      setView({ parent, connection: "unavailable" });
      return;
    }
    const scope: Scope = { api, parent, mounted: true, connection: "connecting", revokedKeys: new Set() };
    active.current = scope;
    publish(scope);
    const unsubscribe = api.onEvent(event => receive(scope, event)); // subscribe before opening or sending
    queue(() => open(scope));
    return () => {
      scope.mounted = false;
      if (active.current === scope) active.current = undefined;
      unsubscribe();
      queue(async () => { await close(scope); });
    };
  }, [api, parent, expectedBinding]);

  const visible: View = view.parent === parent ? view : { parent, connection: api && parent ? "connecting" : "unavailable" };
  const send = (text: string): boolean => {
    const scope = active.current, key = scope?.key, intentId = scope?.snapshot?.nextIntentId;
    if (!scope || !key || !intentId || scope.parent !== parent || !valid(scope, key)
        || scope.connection !== "ready" || scope.pendingIntent || scope.snapshot?.phase === "running") return false;
    if (!text.trim() || new TextEncoder().encode(text).length > 16 * 1024) {
      scope.notice = "sideChat.limitReached"; publish(scope); return false;
    }
    scope.pendingIntent = intentId; scope.pendingRunId = undefined; scope.notice = undefined; publish(scope);
    void (async () => {
      try {
        const sent = scope.api.send({ ...key, intentId, text });
        void refresh(scope);
        const identity = await sent;
        if (!valid(scope, key)) return;
        if (!sameKey(identity, key) || identity.intentId !== intentId || !identity.runId) return unavailable();
        // The host has acknowledged its exact run even if the view status is still in transit.
        scope.pendingRunId = identity.runId;
        await refresh(scope);
      } catch {
        if (valid(scope, key)) { scope.notice = "sideChat.sendFailed"; await refresh(scope); }
      } finally {
        if (valid(scope, key) && scope.pendingIntent === intentId) {
          scope.pendingIntent = undefined; scope.pendingRunId = undefined; publish(scope);
        }
      }
    })();
    return true;
  };
  const cancel = () => {
    const scope = active.current, key = scope?.key;
    if (!scope || !key || scope.parent !== parent || !valid(scope, key) || scope.stopping) return;
    const run = scope.snapshot?.phase === "running" ? scope.snapshot : undefined;
    const intentId = scope.pendingIntent ?? run?.intentId;
    if (!intentId) return;
    const runId = (scope.pendingIntent === intentId ? scope.pendingRunId : undefined)
      ?? (run?.intentId === intentId ? run.runId : undefined);
    scope.stopping = true; publish(scope);
    void (async () => {
      try {
        const result = await scope.api.cancel({ ...key, intentId, ...(runId ? { runId } : {}) });
        if (!valid(scope, key)) return;
        if (!result.ok) scope.notice = "sideChat.sendFailed";
        await refresh(scope);
      } catch { if (valid(scope, key)) scope.notice = "sideChat.sendFailed"; }
      finally { if (valid(scope, key)) { scope.stopping = false; publish(scope); } }
    })();
  };
  const clear = () => {
    const scope = active.current;
    if (!scope || scope.parent !== parent || !current(scope) || scope.connection === "closing" || scope.blocked) return;
    scope.connection = "closing"; scope.snapshot = undefined; scope.pendingIntent = undefined; scope.pendingRunId = undefined;
    scope.stopping = false; scope.approvalPending = undefined; scope.notice = undefined; scope.refreshing = undefined;
    publish(scope);
    queue(async () => {
      if (!await close(scope)) { scope.connection = "unavailable"; publish(scope); return; }
      if (current(scope)) await open(scope);
    });
  };
  const configure = async (patch: SideControlPatch) => {
    const scope = active.current, key = scope?.key;
    if (!scope || !key || scope.parent !== parent || !valid(scope, key) || !scope.snapshot?.controls) return unavailable();
    try {
      const reply = await scope.api.configure({ ...key, ...patch });
      if (!valid(scope, key) || !sameKey(reply, key)) return unavailable();
      await refresh(scope); // reads the effective host state; never apply an optimistic patch over a newer turn
    } catch (error) {
      if (valid(scope, key)) await refresh(scope);
      throw error;
    }
  };
  const resolveApproval = async (approvalId: string, allowed: boolean): Promise<void> => {
    const scope = active.current, key = scope?.key, snap = scope?.snapshot;
    if (!scope || !key || !snap || scope.parent !== parent || !valid(scope,key) || scope.stopping
        || scope.approvalPending || snap.phase !== "running" || !snap.runId || !snap.intentId
        || !snap.pendingApprovals?.some(card=>card.id===approvalId && card.runId===snap.runId)) return;
    scope.approvalPending = approvalId; scope.notice = undefined; publish(scope);
    try {
      const result = await scope.api.resolveApproval({...key,intentId:snap.intentId,runId:snap.runId,approvalId,allowed});
      if (!valid(scope,key)) return;
      if (!result.ok) scope.notice = "interaction.approvalStale";
      await refresh(scope); // Main decides whether the pending waiter was settled.
    } catch {
      if (valid(scope,key)) { scope.notice = "interaction.approvalUnknown"; await refresh(scope); }
    } finally {
      if (valid(scope,key)) { scope.approvalPending = undefined; publish(scope); }
    }
  };
  return { view: visible, send, cancel, clear, configure, resolveApproval };
}
