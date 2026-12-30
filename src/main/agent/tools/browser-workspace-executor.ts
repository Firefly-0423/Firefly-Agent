import type { ToolContext } from "../../tooling/registry/tool-context";
import type { BrowserRunLease, createBrowserService, TrustedBrowserOwner } from "../../platform/browser/browser-service";
import type { BrowserObservation, BrowserScrollReceipt, BrowserOwnedPageDto, BrowserReply } from "../../../shared/manual-browser";
export type BrowserWorkspaceExecutor = (command: Record<string, unknown>, context?: ToolContext) => Promise<BrowserReply<BrowserOwnedPageDto | BrowserObservation | BrowserScrollReceipt | null>>;
/** Main composition injects the real host binding and active-run registry. No
 * renderer WebContents IDs, browser DTOs or model-supplied owners are authority. */
export function createBrowserWorkspaceExecutor(options: {
  currentOwner(conversationId?: string): TrustedBrowserOwner | null;
  service(): Pick<ReturnType<typeof createBrowserService>, "executeAgent">;
  isRunCurrent(conversationId: string, runId: string): boolean;
  getRunLease?(conversationId: string, runId: string): BrowserRunLease | null;
  retainRunLease?(owner: TrustedBrowserOwner, input: { conversationId: string; runId: string }): BrowserRunLease | null;
}): BrowserWorkspaceExecutor {
  return async (command, context) => {
    const conversationId = context?.conversationId, runId = context?.runId, signal = context?.signal;
    if (signal?.aborted) return { ok: false, code: "cancelled" };
    if (!conversationId || !runId || !(signal instanceof AbortSignal) || !options.isRunCurrent(conversationId, runId)) {
      return { ok: false, code: "owner_mismatch" };
    }
    let result: Awaited<ReturnType<ReturnType<typeof options.service>["executeAgent"]>>;
    if (options.retainRunLease) {
      let lease = options.getRunLease?.(conversationId, runId) ?? null;
      if (!lease) {
        const owner = options.currentOwner(conversationId);
        if (!owner || owner.conversationId !== conversationId || owner.signal.aborted) {
          return { ok: false, code: "owner_mismatch" };
        }
        lease = options.retainRunLease?.(owner, { conversationId, runId }) ?? null;
      }
      if (!lease || lease.signal.aborted || !lease.isCurrent()) {
        return { ok: false, code: "owner_mismatch" };
      }
      const activeLease = lease;
      result = await options.service().executeAgent(activeLease, command, {
        conversationId, runId, signal,
        isCurrent: () => !signal.aborted && !activeLease.signal.aborted && activeLease.isCurrent() && options.isRunCurrent(conversationId, runId),
      });
    } else {
      const lease = options.getRunLease?.(conversationId, runId) ?? null;
      if (lease && !lease.signal.aborted && lease.isCurrent()) {
        result = await options.service().executeAgent(lease, command, {
          conversationId, runId, signal,
          isCurrent: () => !signal.aborted && !lease.signal.aborted && lease.isCurrent() && options.isRunCurrent(conversationId, runId),
        });
      } else {
        const owner = options.currentOwner(conversationId);
        if (!owner || (owner.workspaceId === undefined && owner.conversationId !== conversationId) || owner.signal.aborted) {
          return { ok: false, code: "owner_mismatch" };
        }
        result = await options.service().executeAgent(owner, command, {
          conversationId, runId, signal,
          isCurrent: () => !signal.aborted && !owner.signal.aborted && options.currentOwner(conversationId) === owner && options.isRunCurrent(conversationId, runId),
        });
      }
    }
    if (!result.ok) return result;
    const value = result.value;
    // A non-agent-controlled manual workspace page can never become Agent authority.
    if (value && "workspaceId" in value) {
      if (value.agentControlled !== true && value.closed !== true) return { ok: false, code: "owner_mismatch" };
    } else if (value && "conversationId" in value && value.conversationId !== null && value.conversationId !== conversationId) {
      return { ok: false, code: "owner_mismatch" };
    }
    return { ok: true, value };
  };
}
