import type { TrustedBrowserOwner } from "../browser/browser-service";

// Main-only preflight hints, NOT grants or executable commands. No registration.
// The host must establish identity, permission, current focus and risk independently.
// documentKey is a per-navigation BrowserToolTarget.key or native window incarnation.
export type DesktopSurface = {
  readonly owner: Pick<TrustedBrowserOwner, "ownerSessionId" | "generation" | "signal">;
  readonly run: object;
  readonly epoch: number;
  readonly documentKey: object;
} & (
  | { readonly kind: "managed-tab"; readonly tabId: string; readonly frame: object; readonly origin: string }
  | { readonly kind: "native"; readonly appId: "calculator" | "notepad"; readonly hwnd: string; readonly pid: number }
);

interface RouteEvidence {
  readonly actor: "main" | "worker";
  readonly decision: "allow" | "ask" | "deny";
  readonly risk: "ordinary" | "sensitive" | "unknown";
  readonly intent: "observe" | "input";
  readonly adapter: "available" | "unsupported" | "unknown" | "denied";
  readonly visualObservation: boolean;
}

type Route = "managed-dom" | "native-uia" | "visual-candidate" | "blocked";
const ref = (value: unknown) => typeof value === "object" && value !== null;
const id = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const ordinal = (value: number) => Number.isSafeInteger(value) && value >= 0;

function valid(target: DesktopSurface): boolean {
  if (!ref(target.run) || !ref(target.documentKey) || !ordinal(target.epoch)
    || !id(target.owner?.ownerSessionId) || !ordinal(target.owner.generation)
    || target.owner.signal?.aborted !== false) return false;
  if (target.kind === "native") {
    return (target.appId === "calculator" || target.appId === "notepad")
      && id(target.hwnd) && /^[1-9][0-9]*$/.test(target.hwnd) && ordinal(target.pid) && target.pid > 0;
  }
  if (target.kind !== "managed-tab" || !id(target.tabId) || !ref(target.frame)) return false;
  try {
    const url = new URL(target.origin);
    return url.protocol === "https:" && !url.port && url.origin === target.origin;
  } catch {
    return false;
  }
}

export function bindDesktopRoute(initial: DesktopSurface) {
  const bound = { ...initial };
  const { generation, ownerSessionId, signal } = initial.owner;
  const ready = valid(bound);
  return (live: DesktopSurface, evidence: RouteEvidence): Route => {
    if (!ready || !valid(live) || live.owner !== bound.owner || live.owner.generation !== generation
      || live.owner.ownerSessionId !== ownerSessionId || live.owner.signal !== signal
      || live.epoch !== bound.epoch || live.run !== bound.run || live.documentKey !== bound.documentKey
      || evidence.actor !== "main" || evidence.decision !== "allow" || evidence.risk !== "ordinary"
      || (evidence.intent !== "observe" && evidence.intent !== "input")) return "blocked";

    if (bound.kind === "managed-tab") {
      return live.kind === "managed-tab" && live.tabId === bound.tabId && live.frame === bound.frame
        && live.origin === bound.origin && evidence.adapter === "available" ? "managed-dom" : "blocked";
    }
    if (live.kind !== "native" || live.pid !== bound.pid || live.hwnd !== bound.hwnd
      || live.appId !== bound.appId) return "blocked";
    if (evidence.adapter === "available") return "native-uia";
    return evidence.adapter === "unsupported" && evidence.intent === "observe"
      && evidence.visualObservation === true ? "visual-candidate" : "blocked";
  };
}

// Folded summary of route decisions only. Never implies execution or success.
export function foldRouteTrace(events: readonly unknown[]) {
  const steps = events.slice(-16).map((event): Route =>
    event === "managed-dom" || event === "native-uia" || event === "visual-candidate" ? event : "blocked");
  return { collapsed: true, total: events.length, steps };
}
