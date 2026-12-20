import { expect, it, vi } from "vitest";
import { createBrowserWorkspaceExecutor } from "./browser-workspace-executor";
import type { TrustedBrowserOwner } from "../../platform/browser/browser-service";

it("rejects non-agent-controlled window workspace DTOs at the Agent executor boundary", async () => {
  const signal = new AbortController().signal;
  const owner = { conversationId: "conversation", signal } as TrustedBrowserOwner;
  const executeAgent = vi.fn(async () => ({ ok: true as const, value: {
    browserId: "manual", conversationId: null, workspaceId: "window", requestId: 1,
    closed: false, loading: false, url: "https://example.com/", pendingUrl: null,
    canGoBack: false, canGoForward: false, error: null,
  } }));
  const execute = createBrowserWorkspaceExecutor({ currentOwner: () => owner,
    service: () => ({ executeAgent }), isRunCurrent: () => true });
  expect(await execute({ operation: "open" }, { userQuery: "", conversationId: "conversation", runId: "run", signal }))
    .toEqual({ ok: false, code: "owner_mismatch" });
});

it("allows agent-controlled window workspace DTOs at the Agent executor boundary", async () => {
  const signal = new AbortController().signal;
  const owner = { conversationId: null, workspaceId: "window", signal } as TrustedBrowserOwner;
  const executeAgent = vi.fn(async () => ({ ok: true as const, value: {
    browserId: "manual", conversationId: null, workspaceId: "window", tabId: "tab-1", requestId: 1,
    closed: false, loading: false, url: "https://example.com/", pendingUrl: null,
    canGoBack: false, canGoForward: false, error: null, agentControlled: true,
  } }));
  const execute = createBrowserWorkspaceExecutor({ currentOwner: () => owner,
    service: () => ({ executeAgent }), isRunCurrent: () => true });
  expect(await execute({ operation: "navigate", url: "https://example.com/" }, { userQuery: "", conversationId: "conversation", runId: "run", signal }))
    .toMatchObject({ ok: true, value: { workspaceId: "window", tabId: "tab-1", agentControlled: true } });
});
