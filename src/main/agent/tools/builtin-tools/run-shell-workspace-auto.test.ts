import { expect, it, vi } from "vitest";
import type { ToolContext } from "../../../tooling/registry/tool-context";
import { runShellTool } from "./run-shell-tool";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(() => { throw new Error("legacy spawn forbidden"); }),
  wrap: vi.fn(), job: vi.fn(), background: vi.fn(), resolve: vi.fn() }));
vi.mock("../../../platform/permission/permission", () => ({ getCurrentLevel: () => "full" }));
vi.mock("child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../../sandbox/sandbox-exec", () => ({ wrapWithSandbox: mocks.wrap }));
vi.mock("../shell-runtime", () => ({ resolveShellExecutable: mocks.resolve, buildDirectShellInvocation: vi.fn() }));
vi.mock("./windows-shell-job", () => ({ spawnWindowsShellJob: mocks.job }));
vi.mock("./shell-job-manager", () => ({ killTree: vi.fn(), startShellJob: mocks.background }));

const root = "C:\\workspace";
const identity = { deviceId: "1".repeat(32), fileId: "2".repeat(32) };
function context(): ToolContext {
  return { userQuery: "strict", conversationId: "strict-shell", fileAccessLevel: "full", permissionMode: "allow_all",
    strictWorkspacePolicy: { taskId: "task", runId: "run", grantId: "grant", grantGeneration: 1,
      rootPath: root, rootIdentity: identity, policyVersion: "workspace-auto-v1", allowedToolIds: new Set(["run_shell"]),
      allowReplay: false, isGrantActive: () => true } };
}

it.each([false, true])("production strict shell refuses even with full access and an active grant: background=%s", async background => {
  vi.clearAllMocks();
  await expect(runShellTool.execute({ command: "echo denied", run_in_background: background }, context()))
    .rejects.toMatchObject({ code: "E_WORKSPACE_TOOL_NOT_ALLOWED", category: "permission_denied", effectState: "not_applied", retryable: false });
  for (const fn of [mocks.job, mocks.resolve, mocks.wrap, mocks.spawn, mocks.background]) expect(fn).not.toHaveBeenCalled();
});
