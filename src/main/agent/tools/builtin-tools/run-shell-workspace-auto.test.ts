import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolContext } from "../../../tooling/registry/tool-context";
import { RunExecutionCoordinator } from "../../../tooling/execution/execution-coordinator";
import * as workspaceAutoShell from "../../sandbox/workspace-auto-shell";
import { enterPlanDiscussing, resetPlanSessionsForTest } from "../plan-mode";
import { runShellTool } from "./run-shell-tool";

const mocks = vi.hoisted(() => ({ level: "full", spawn: vi.fn(() => { throw new Error("shell spawn forbidden"); }),
  wrap: vi.fn(), background: vi.fn(), resolve: vi.fn(), direct: vi.fn() }));
vi.mock("../../../platform/permission/permission", () => ({ getCurrentLevel: () => mocks.level }));
vi.mock("child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../../sandbox/sandbox-exec", () => ({ wrapWithSandbox: mocks.wrap }));
vi.mock("../shell-runtime", () => ({ resolveShellExecutable: mocks.resolve, buildDirectShellInvocation: mocks.direct }));
vi.mock("./shell-job-manager", () => ({ killTree: vi.fn(), startShellJob: mocks.background }));

const root = "C:\\workspace";
const identity = { deviceId: "1".repeat(32), fileId: "2".repeat(32) };
function context(): ToolContext {
  return { userQuery: "strict", conversationId: "strict-shell", fileAccessLevel: "full", permissionMode: "allow_all",
    strictWorkspacePolicy: { taskId: "task", runId: "run", grantId: "grant", grantGeneration: 1,
      rootPath: root, rootIdentity: identity, policyVersion: "workspace-auto-v1", allowedToolIds: new Set(["run_shell"]),
      allowReplay: false, isGrantActive: () => true } };
}
function leaf(ctx = context()) {
  const coordinator = new RunExecutionCoordinator(root);
  const scope = { workspaceId: root, parentRunId: "run", childRunId: "run", groupId: "group", agentId: "main", toolCallId: "shell" };
  return { coordinator, scope,
    run: (args: Record<string, unknown>) => coordinator.runLeaf(scope, "exclusive", ctx.signal,
      async permit => runShellTool.execute(args, { ...ctx, execution: { coordinator, scope, permit } })) };
}
beforeEach(() => { vi.clearAllMocks(); mocks.level = "full"; resetPlanSessionsForTest(); });
afterEach(() => {
  expect(mocks.spawn).not.toHaveBeenCalled(); expect(mocks.wrap).not.toHaveBeenCalled();
  expect(mocks.background).not.toHaveBeenCalled(); expect(mocks.resolve).not.toHaveBeenCalled();
  expect(mocks.direct).not.toHaveBeenCalled(); resetPlanSessionsForTest();
});

async function assertRefusal(pending: Promise<unknown>, code: string) {
  const result = await pending.then(() => undefined, error => error);
  expect(result).toMatchObject({ code, category: "permission_denied", effectState: "not_applied", retryable: false });
  expect(JSON.parse(result.message)).toMatchObject({ success: false, errorCode: code, effectState: "not_applied", retryable: false });
}

it("does not expose a retired backend setter that could activate strict shell", () => {
  expect(workspaceAutoShell).not.toHaveProperty("setWorkspaceAutoShellSandbox");
});

it.each(["cmd", "powershell7", "powershell5"])("strict shell with an active grant refuses %s without any fallback", async shell => {
  const l = leaf();
  await assertRefusal(l.run({ command: "echo hello", cwd: root, shell }), "E_WORKSPACE_SHELL_CAPABILITY_UNAVAILABLE");
  // Nothing launched or retained. The real coordinator remains usable after refusal.
  await expect(l.coordinator.runLeaf({ ...l.scope, toolCallId: "later" }, "exclusive", undefined, async () => "next")).resolves.toBe("next");
});

it.each(["full", "per-action"] as const)("strict shell does not fall back under %s access, even without an injected permit", async level => {
  const ctx = context();
  ctx.permissionMode = "normal"; ctx.fileAccessLevel = level; mocks.level = level;
  const input = { command: "echo hello" };
  // A normal authorized call must not become native or SRT execution in the unavailable strict lane.
  ctx.authorizedToolCall = { toolId: "run_shell", args: input, approvalRequired: true };
  await assertRefusal(runShellTool.execute(input, ctx), "E_WORKSPACE_SHELL_CAPABILITY_UNAVAILABLE");
});

it.each([
  { name: "background", args: { run_in_background: true }, code: "E_WORKSPACE_SHELL_BACKGROUND_FORBIDDEN" },
  { name: "background string", args: { run_in_background: "true" }, code: "E_WORKSPACE_SHELL_BACKGROUND_FORBIDDEN" },
  { name: "bash", args: { shell: "bash" }, code: "E_WORKSPACE_SHELL_INTERPRETER_FORBIDDEN" },
  { name: "store powershell", args: { shell: "powershell7-store" }, code: "E_WORKSPACE_SHELL_INTERPRETER_FORBIDDEN" },
  { name: "custom exe", args: { shell: "C:\\custom\\cmd.exe" }, code: "E_WORKSPACE_SHELL_INTERPRETER_FORBIDDEN" },
  { name: "plan", code: "E_PLAN_READ_ONLY" },
  { name: "live read-only", code: "E_FILESYSTEM_READ_ONLY" },
  { name: "snapshot read-only", code: "E_FILESYSTEM_READ_ONLY" },
  { name: "revoked", code: "E_WORKSPACE_GRANT_REVOKED" },
  { name: "tool removed", code: "E_WORKSPACE_TOOL_NOT_ALLOWED" },
  { name: "abort", code: "E_ABORTED" },
  { name: "empty command", args: { command: " " }, code: "E_WORKSPACE_SHELL_COMMAND_INVALID" },
  { name: "invalid command", args: { command: "echo\0hello" }, code: "E_WORKSPACE_SHELL_COMMAND_INVALID" },
  { name: "relative cwd", args: { cwd: "subdir" }, code: "E_WORKSPACE_SHELL_CAPABILITY_UNAVAILABLE" },
  { name: "outside cwd", args: { cwd: "C:\\workspace-other" }, code: "E_WORKSPACE_SHELL_CAPABILITY_UNAVAILABLE" },
])("strict shell refuses without execution or retry: $name", async ({ name, args, code }) => {
  const ctx = context();
  if (name === "plan") enterPlanDiscussing(ctx.conversationId!);
  if (name === "live read-only") mocks.level = "read-only";
  if (name === "snapshot read-only") ctx.fileAccessLevel = "read-only";
  if (name === "revoked") ctx.strictWorkspacePolicy = { ...ctx.strictWorkspacePolicy!, isGrantActive: () => false };
  if (name === "tool removed") ctx.strictWorkspacePolicy = { ...ctx.strictWorkspacePolicy!, allowedToolIds: new Set() };
  if (name === "abort") ctx.signal = AbortSignal.abort();
  const input = { command: "echo hello", ...args };
  await assertRefusal(runShellTool.execute(input, ctx), code);
});
