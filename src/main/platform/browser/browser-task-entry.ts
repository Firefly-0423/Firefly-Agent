import { randomUUID } from "node:crypto";
import type { BrowserTaskEntryDto } from "../../../shared/manual-browser";

type Request = {
  sessionId: string;
  runId: string;
  origin: string | null;
  signals: readonly AbortSignal[];
};
type Pending = {
  dto: Omit<BrowserTaskEntryDto, "tabId">;
  witness?: { tabId: string; page: string };
  deciding: boolean;
  finish(tabId: string | null): void;
};

/** A foreground UI rendezvous, not a grant. Only the existing tab consent path may enable control. */
export function createBrowserTaskEntry(notify: () => void) {
  let pending: Pending | undefined;

  function cancel(sessionId?: string, runId?: string) {
    if (pending && (!sessionId || pending.dto.sessionId === sessionId)
      && (!runId || pending.dto.runId === runId)) pending.finish(null);
  }

  function request(input: Request): Promise<string | null> {
    if (pending || input.signals.some(signal => signal.aborted)) return Promise.resolve(null);
    return new Promise(resolve => {
      const stop = () => next.finish(null);
      const next: Pending = {
        dto: { id: randomUUID(), sessionId: input.sessionId, runId: input.runId, origin: input.origin },
        deciding: false,
        finish(value) {
          if (pending !== next) return;
          pending = undefined;
          clearTimeout(timeout);
          for (const signal of input.signals) signal.removeEventListener("abort", stop);
          resolve(value);
          notify();
        },
      };
      const timeout = setTimeout(stop, 120_000);
      pending = next;
      for (const signal of input.signals) signal.addEventListener("abort", stop, { once: true });
      notify();
    });
  }

  function checkPage(tabId: string, page: string) {
    const witness = pending?.witness;
    if (witness?.tabId === tabId && witness.page !== page) cancel();
  }

  function present(tabId: string, page: string): BrowserTaskEntryDto | null {
    const p = pending;
    if (!p) return null;
    if (p.witness && (p.witness.tabId !== tabId || p.witness.page !== page)) {
      p.finish(null);
      return null;
    }
    p.witness ??= { tabId, page };
    return { ...p.dto, tabId };
  }

  async function respond(
    id: string, tabId: string, page: string, allow: boolean,
    confirm: (stillWaiting: () => boolean) => Promise<boolean>,
  ): Promise<boolean> {
    const p = pending;
    if (!p || p.dto.id !== id || p.deciding || !p.witness) return false;
    if (!allow || p.witness.tabId !== tabId || p.witness.page !== page) {
      p.finish(null);
      return false;
    }
    p.deciding = true;
    try {
      const ok = await confirm(() => p === pending);
      if (p !== pending) return false;
      p.finish(ok ? tabId : null);
      return ok;
    } catch {
      p.finish(null);
      return false;
    }
  }

  return { request, present, checkPage, respond, cancel };
}
