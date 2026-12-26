import { describe, expect, it, vi } from "vitest";
import { RunExecutionCoordinator, type ExecutionScope, type LeafPermit } from "../../../tooling/execution/execution-coordinator";
import type { ToolContext, WorkspaceRunAuthority } from "../../../tooling/registry/tool-context";
import { deriveDirectBackgroundJobCreation } from "./shell-job-origin";
import type { HostBackgroundJobControl } from "./shell-job-manager";

const args = { command: "fixture", run_in_background: true };
const scope: ExecutionScope = { workspaceId: "host-canonical-workspace", parentRunId: "parent", groupId: "parent", agentId: "main", childRunId: "parent", toolCallId: "call" };
const started = { jobId: "private-job-id", completion: Promise.resolve() };
const control: HostBackgroundJobControl = { snapshot: vi.fn(() => null), stop: vi.fn(() => null) };
function fixture() {
  const coordinator = new RunExecutionCoordinator(scope.workspaceId);
  const directoryCurrent = vi.fn(() => true);
  const authority: WorkspaceRunAuthority = {
    binding: { workspaceRoot: "D:\\root", bindingId: "original-binding", boundAt: 1, displayName: "root" },
    observedDirectoryKey: () => true, directoryCurrent,
  };
  return {
    coordinator, directoryCurrent, authority,
    context(permit: LeafPermit): ToolContext {
      return {
        userQuery: "fixture", conversationId: "session", runId: "parent", caller: "firefly", mode: "work",
        toolCallId: "call", workspaceAuthority: authority, resolvedWorkspaceRoot: authority.binding.workspaceRoot,
        authorizedToolCall: { args, toolId: "run_shell", approvalRequired: true },
        execution: { scope, coordinator, permit },
      };
    },
  };
}

describe("direct host-owned background job origin", () => {
  it("uses a currently active real direct leaf and original captured authority, not model fields or a new binding", async () => {
    const f = fixture();
    const captureControl = vi.fn(() => control);
    await f.coordinator.runLeaf(scope, "exclusive", undefined, async permit => {
      const context = f.context(permit);
      const origin = deriveDirectBackgroundJobCreation(args, context, started, captureControl);
      expect(origin).toMatchObject({ sessionId: "session", runId: "parent", mode: "work", scope, control });
      expect(origin?.workspaceAuthority).toBe(f.authority);
      expect(origin?.workspaceAuthority.binding.bindingId).toBe("original-binding");
      expect(captureControl).toHaveBeenCalledWith(started, scope);
    });
  });

  it("excludes synthetic, expired, wrong-call, wrong role, delegated or unbound contexts", async () => {
    const f = fixture();
    const captureControl = vi.fn(() => control);
    let expired!: ToolContext;
    await f.coordinator.runLeaf(scope, "exclusive", undefined, async permit => {
      const context = f.context(permit);
      expired = context;
      const canceled = new AbortController(); canceled.abort();
      for (const invalid of [
        undefined,
        { ...context, caller: { partnerId: "plugin", partnerName: "partner" } },
        { ...context, caller: undefined },
        { ...context, mode: "chat" },
        { ...context, workspaceAuthority: undefined },
        { ...context, workspaceAuthority: { ...f.authority, binding: { ...f.authority.binding, bindingId: undefined } } },
        { ...context, authorizedToolCall: { ...context.authorizedToolCall!, args: { ...args } } },
        { ...context, authorizedToolCall: { ...context.authorizedToolCall!, toolId: "other" } },
        { ...context, signal: canceled.signal },
        { ...context, execution: { scope, coordinator: f.coordinator } },
        { ...context, execution: { ...context.execution!, scope: { ...scope, agentId: "researcher" } } },
        { ...context, execution: { ...context.execution!, scope: { ...scope, groupId: "delegated" } } },
        { ...context, execution: { ...context.execution!, scope: { ...scope, toolCallId: "different" } } },
      ]) expect(deriveDirectBackgroundJobCreation(args, invalid as ToolContext | undefined, started, captureControl)).toBeNull();
      f.directoryCurrent.mockReturnValueOnce(false);
      expect(deriveDirectBackgroundJobCreation(args, context, started, captureControl)).toBeNull();
    });
    expect(deriveDirectBackgroundJobCreation(args, expired, started, captureControl)).toBeNull();
    expect(captureControl).not.toHaveBeenCalled();
  });

  it("denies control if the host cannot prove the exact new shell job record, even for a real run and valid scope", async () => {
    const f = fixture();
    await f.coordinator.runLeaf(scope, "exclusive", undefined, async permit => {
      expect(deriveDirectBackgroundJobCreation(args, f.context(permit), started, () => null)).toBeNull();
    });
  });
});
