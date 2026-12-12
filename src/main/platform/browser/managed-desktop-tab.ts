import { bindDesktopRoute } from "../computer-use/desktop-route";
import type { BrowserPageDto, createBrowserService, TrustedBrowserOwner, TrustedBrowserRun } from "./browser-service";

interface ManagedTab {
  owner: TrustedBrowserOwner;
  run: TrustedBrowserRun;
  page: BrowserPageDto;
  frame: object;
  documentKey: object;
  epoch: number;
}
type Command = { operation: "observe" } | { operation: "click"; snapshotId: string; ref: string };
const denied = { ok: false, code: "permission_denied" } as const;

function surface(tab: ManagedTab) {
  return { kind: "managed-tab" as const, owner: tab.owner, run: tab.run, tabId: tab.page.browserId,
    documentKey: tab.documentKey, frame: tab.frame, origin: new URL(tab.page.url).origin, epoch: tab.epoch };
}

// Opt-in Main adapter. No renderer input, lease fallback, global browser discovery or route retry.
// Resolve against the presented guest's live document (not a cached renderer DTO).
// allows must be a synchronous, repeatable Main risk + approval check for the exact action.
// BrowserService independently checks its user grant, foreground, snapshot and one-shot ref.
export function bindManagedDesktopTab(
  service: Pick<ReturnType<typeof createBrowserService>, "executeAgent">,
  resolve: () => ManagedTab | null,
  allows: (action: Readonly<Command>) => boolean,
) {
  const initial = resolve();
  if (!initial || !URL.canParse(initial.page.url)) return async () => denied;
  const { owner, run } = initial;
  const { conversationId, runId, signal } = run;
  const { browserId, requestId, url } = initial.page;
  const route = bindDesktopRoute(surface(initial));
  return async (input: Command) => {
    if (input.operation !== "observe" && input.operation !== "click") return denied;
    const action: Readonly<Command> = Object.freeze(input.operation === "observe"
      ? { operation: "observe" as const }
      : { operation: "click" as const, ref: input.ref, snapshotId: input.snapshotId });
    const isCurrent = () => {
      const tab = resolve();
      if (!tab || tab.page.requestId !== requestId || tab.page.url !== url || tab.page.closed
        || tab.page.loading || tab.page.pendingUrl !== null || tab.page.error !== null || tab.page.pausedByUser
        || tab.page.conversationId !== conversationId || owner.conversationId !== conversationId
        || run.runId !== runId || run.conversationId !== conversationId || run.signal !== signal
        || signal.aborted || run.isCurrent() !== true || allows(action) !== true) return false;
      return route(surface(tab), { actor: "main", decision: "allow", risk: "ordinary",
        intent: action.operation === "observe" ? "observe" : "input",
        adapter: "available", visualObservation: false }) === "managed-dom";
    };
    if (!isCurrent()) return denied;
    const result = await service.executeAgent(owner, { ...action, browserId }, { conversationId, runId, signal, isCurrent });
    return result.ok && !isCurrent() ? denied : result;
  };
}
