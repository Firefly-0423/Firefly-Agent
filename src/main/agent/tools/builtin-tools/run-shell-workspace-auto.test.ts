import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolContext } from "../../../tooling/registry/tool-context";
import { RunExecutionCoordinator } from "../../../tooling/execution/execution-coordinator";
import { CommandSandboxClient, CommandSandboxQueueError, type ClientReceipts, type HelperChannel } from "../../../platform/command-sandbox/client";
import { deriveCommandSandboxPolicy } from "../../../platform/command-sandbox/policy";
import type { WindowsCommandSandbox, WindowsRunInput } from "../../../platform/command-sandbox/mxc-host";
import { runWorkspaceAutoShell, setWorkspaceAutoShellSandbox } from "../../sandbox/workspace-auto-shell";
import { isPlanReadOnly, enterPlanDiscussing, resetPlanSessionsForTest } from "../plan-mode";
import { runShellTool } from "./run-shell-tool";

const mocks = vi.hoisted(() => ({ level: "full", spawn: vi.fn(() => { throw new Error("legacy spawn forbidden"); }),
  wrap: vi.fn(), background: vi.fn(), resolve: vi.fn() }));
vi.mock("../../../platform/permission/permission", () => ({ getCurrentLevel: () => mocks.level }));
vi.mock("child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../../sandbox/sandbox-exec", () => ({ wrapWithSandbox: mocks.wrap }));
vi.mock("../shell-runtime", () => ({ resolveShellExecutable: mocks.resolve, buildDirectShellInvocation: vi.fn() }));
vi.mock("./shell-job-manager", () => ({ killTree: vi.fn(), startShellJob: mocks.background }));

const root = "C:\\workspace";
const identity = { deviceId: "1".repeat(32), fileId: "2".repeat(32) };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function context(): ToolContext {
  return { userQuery: "strict", conversationId: "strict-shell", fileAccessLevel: "full", permissionMode: "allow_all",
    strictWorkspacePolicy: { taskId: "task", runId: "run", grantId: "grant", grantGeneration: 1,
      rootPath: root, rootIdentity: identity, policyVersion: "workspace-auto-v1", allowedToolIds: new Set(["run_shell"]),
      allowReplay: false, isGrantActive: () => true } };
}
// The dormant adapter remains testable in isolation, never via the product dispatcher.
async function dormantAdapter(args: Record<string, unknown>, ctx: ToolContext) {
  return runWorkspaceAutoShell({
    command: String(args.command), cwd: args.cwd, shell: args.shell,
    background: args.run_in_background, timeoutMs: Number(args.timeout_ms ?? 1800000), context: ctx,
    recheck: () => {
      if (ctx.signal?.aborted) return "E_ABORTED";
      if (!ctx.strictWorkspacePolicy!.allowedToolIds.has("run_shell")) return "E_WORKSPACE_TOOL_NOT_ALLOWED";
      if (!ctx.strictWorkspacePolicy!.isGrantActive()) return "E_WORKSPACE_GRANT_REVOKED";
      if (isPlanReadOnly(ctx.conversationId!)) return "E_PLAN_READ_ONLY";
      if (ctx.fileAccessLevel === "read-only" || mocks.level === "read-only") return "E_FILESYSTEM_READ_ONLY";
      return undefined;
    },
  });
}

it.each([false, true])("production strict shell refuses even with an injected backend and approval: background=%s", async background => {
  const p = platform();
  await expect(runShellTool.execute({ command: "echo denied", run_in_background: background }, context()))
    .rejects.toMatchObject({ code: "E_WORKSPACE_TOOL_NOT_ALLOWED", category: "permission_denied", effectState: "not_applied", retryable: false });
  for (const fn of [p.run, p.spawn, mocks.resolve, mocks.wrap, mocks.spawn, mocks.background]) expect(fn).not.toHaveBeenCalled();
});

function leaf(ctx = context()) {
  const coordinator = new RunExecutionCoordinator(root);
  const scope = { workspaceId: root, parentRunId: "run", childRunId: "run", groupId: "group", agentId: "main", toolCallId: "shell" };
  return { ctx, coordinator, scope,
    run: (args: Record<string, unknown> = { command: "echo hello" }) => coordinator.runLeaf(scope, "exclusive", ctx.signal,
      async permit => dormantAdapter(args, { ...ctx, execution: { coordinator, scope, permit } })) };
}
class Helper implements HelperChannel {
  sent: Record<string, unknown>[] = [];
  data?: (chunk: string) => void;
  close?: () => void;
  send(line: string) { this.sent.push(JSON.parse(line)); }
  onData(listener: (chunk: string | Uint8Array) => void) { this.data = listener; }
  onClose(listener: () => void) { this.close = listener; }
  terminate = vi.fn();
  emit(id: string, frame: Record<string, unknown>) { this.data!(`${JSON.stringify({ v: 2, executionId: id, ...frame })}\n`); }
  started(id: string, coverage = "unavailable") { this.emit(id, { type: "started", identity: { pid: 100, startTime: "t0" }, denialCoverage: coverage }); }
  exit(id: string, code = 0) { this.emit(id, { type: "exit", code, signal: null }); }
}
function platform(recoverScratch?: ConstructorParameters<typeof CommandSandboxClient>[0]["recoverScratch"]) {
  const helper = new Helper();
  const receipts: ClientReceipts = { read: vi.fn(() => ({ state: "missing" as const })), writeIntent: vi.fn(), writeStarted: vi.fn(), writeTerminal: vi.fn() };
  const spawn = vi.fn(() => helper);
  const client = new CommandSandboxClient({ spawnHelper: spawn, receipts, recoverScratch });
  let launch!: WindowsRunInput;
  let releases = 0;
  const run = vi.fn(async (input: WindowsRunInput) => {
    launch = input;
    const decision = deriveCommandSandboxPolicy({ profile: input.profile,
      host: { platform: "win32", arch: "x64", windowsBuild: 26100, systemRoot: "C:\\Windows", programFiles: "C:\\Program Files" },
      workspaceRoot: input.workspaceRoot, workspaceIdentity: input.workspaceIdentity, cwd: input.cwd, executionId: input.executionId,
      interpreter: { kind: "cmd", executable: "C:\\Windows\\System32\\cmd.exe" }, runtimeReadOnlyPaths: [],
      protectedPaths: { dataDir: "C:\\Data", installDir: "C:\\Install", helperPaths: ["C:\\Helper"] } });
    if (!decision.ok) throw new Error(decision.code);
    return { ok: true as const, result: await client.run({ policy: decision.policy, argv: ["/d", "/s", "/c", input.command],
      timeoutMs: input.timeoutMs, signal: input.signal, recheckBeforeLaunch: input.recheckBeforeLaunch,
      permit: { release() { releases++; input.permit.release(); } } }) };
  });
  const backend: WindowsCommandSandbox = { checkReady: vi.fn(), run };
  setWorkspaceAutoShellSandbox(backend);
  return { helper, receipts, spawn, run, get launch() { return launch; }, get releases() { return releases; } };
}
beforeEach(() => { vi.clearAllMocks(); mocks.level = "full"; resetPlanSessionsForTest(); setWorkspaceAutoShellSandbox(undefined); });
afterEach(() => {
  expect(mocks.spawn).not.toHaveBeenCalled(); expect(mocks.wrap).not.toHaveBeenCalled();
  expect(mocks.background).not.toHaveBeenCalled(); expect(mocks.resolve).not.toHaveBeenCalled();
  setWorkspaceAutoShellSandbox(undefined); resetPlanSessionsForTest();
});

it("strict_shell_spawns_only_mxc_with_the_permit_root", async () => {
  const p = platform(), l = leaf();
  const controller = new AbortController(); l.ctx.signal = controller.signal;
  const pending = l.run({ command: "echo hello", timeout_ms: 4321 });
  await tick();
  expect(p.run.mock.calls).toEqual([[{
    profile: { kind: "unattended-workspace" }, workspaceRoot: root, workspaceIdentity: identity, cwd: root,
    executionId: expect.stringMatching(/^[a-f0-9-]{36}$/), command: "echo hello", interpreter: "cmd", timeoutMs: 4321,
    signal: controller.signal, permit: { release: expect.any(Function) }, recheckBeforeLaunch: expect.any(Function),
  }]]);
  expect(p.helper.sent).toHaveLength(1);
  expect(p.helper.sent[0].policy).toMatchObject({ profile: "unattended-workspace", lane: "strict", fallback: "never",
    network: { mode: "deny-all" }, workspace: { root, identity, access: "read-write" } });
  const id = p.launch.executionId; p.helper.started(id); p.helper.exit(id); p.helper.emit(id, { type: "cleanup", verified: true });
  expect(JSON.parse(await pending)).toMatchObject({ success: true, shell: "cmd", cwd: root, sandboxed: true });
  expect(p.releases).toBe(1);
});

it("recovered scratch releases coordinator isolation once while the tool effect stays unknown", async () => {
  let complete!: () => void;
  const recoverScratch = vi.fn(() => new Promise<void>(resolve => { complete = resolve; }));
  const p = platform(recoverScratch), l = leaf();
  const pending = l.run().catch(error => error);
  await tick();
  const id = p.launch.executionId; p.helper.started(id); p.helper.close!();
  const later = vi.fn(async () => "next");
  const abort = new AbortController();
  const next = l.coordinator.runLeaf({ ...l.scope, toolCallId: "later" }, "exclusive", abort.signal, later).catch(error => error);
  await tick(); expect(later).not.toHaveBeenCalled(); expect(p.releases).toBe(0);
  complete();
  const result = await pending; await tick();
  expect(result).toMatchObject({ effectState: "unknown", retryable: false, sandboxResult: { outcome: { cleanup: "verified-by-recovery", effect: "unknown" } } });
  expect(p.receipts.writeTerminal).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ cleanup: "verified-by-recovery", effect: "unknown" }));
  expect(p.releases).toBe(1); expect(recoverScratch).toHaveBeenCalledTimes(1); expect(p.spawn).toHaveBeenCalledTimes(1);
  // Abort a blocked successor before asserting, so a regression cannot leave a hanging test.
  if (later.mock.calls.length === 0) abort.abort();
  expect(await next).toBe("next"); expect(later).toHaveBeenCalledTimes(1);
  await l.coordinator.closeGroup(l.scope.groupId);
});

it.each([
  { name: "background", args: { run_in_background: true }, code: "E_WORKSPACE_SHELL_BACKGROUND_FORBIDDEN" },
  { name: "bash", args: { shell: "bash" }, code: "E_WORKSPACE_SHELL_INTERPRETER_FORBIDDEN" },
  { name: "store powershell", args: { shell: "powershell7-store" }, code: "E_WORKSPACE_SHELL_INTERPRETER_FORBIDDEN" },
  { name: "custom exe", args: { shell: "C:\\custom\\cmd.exe" }, code: "E_WORKSPACE_SHELL_INTERPRETER_FORBIDDEN" },
  { name: "plan", code: "E_PLAN_READ_ONLY" },
  { name: "live read-only", code: "E_FILESYSTEM_READ_ONLY" },
  { name: "snapshot read-only", code: "E_FILESYSTEM_READ_ONLY" },
  { name: "revoked", code: "E_WORKSPACE_GRANT_REVOKED" },
  { name: "tool removed", code: "E_WORKSPACE_TOOL_NOT_ALLOWED" },
  { name: "abort", code: "E_ABORTED" },
  { name: "capability unavailable", code: "E_WORKSPACE_SHELL_CAPABILITY_UNAVAILABLE" },
  { name: "relative cwd", args: { cwd: "subdir" }, code: "E_WORKSPACE_SHELL_CWD_INVALID" },
  { name: "outside cwd", args: { cwd: "C:\\workspace-other" }, code: "E_WORKSPACE_SHELL_CWD_OUTSIDE_WORKSPACE" },
  { name: "missing permit", code: "E_WORKSPACE_SHELL_PERMIT_REQUIRED" },
])("strict_shell_refusals_never_spawn_or_retry: $name", async ({ name, args, code }) => {
  const p = platform(), ctx = context();
  if (name === "plan") enterPlanDiscussing(ctx.conversationId!);
  if (name === "live read-only") mocks.level = "read-only";
  if (name === "snapshot read-only") ctx.fileAccessLevel = "read-only";
  if (name === "revoked") ctx.strictWorkspacePolicy = { ...ctx.strictWorkspacePolicy!, isGrantActive: () => false };
  if (name === "tool removed") ctx.strictWorkspacePolicy = { ...ctx.strictWorkspacePolicy!, allowedToolIds: new Set() };
  if (name === "abort") ctx.signal = AbortSignal.abort();
  if (name === "capability unavailable") setWorkspaceAutoShellSandbox(undefined);
  const input = { command: "echo hello", ...args };
  const pending = name === "missing permit" || name === "abort" ? dormantAdapter(input, ctx) : leaf(ctx).run(input);
  await expect(pending).rejects.toMatchObject({ code, effectState: "not_applied", retryable: false });
  expect(p.run).not.toHaveBeenCalled(); expect(p.spawn).not.toHaveBeenCalled();
});

it.each(["powershell7", "powershell5"])("strict shell passes explicit %s and cwd to platform without resolving an executable", async shell => {
  const run = vi.fn(async (input: WindowsRunInput) => { input.permit.release(); return { ok: false as const, code: "interpreter-unavailable" as const, detail: "not installed" }; });
  setWorkspaceAutoShellSandbox({ checkReady: vi.fn(), run });
  await expect(leaf().run({ command: "echo hello", cwd: `${root}\\subdir`, shell })).rejects.toMatchObject({
    code: "E_WORKSPACE_SHELL_INTERPRETER_UNAVAILABLE", effectState: "not_applied", retryable: false });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).toMatchObject({ interpreter: shell, cwd: `${root}\\subdir` });
});

it.each(["verified", "unverified", "EOF", "receipt failure", "malformed frame"])(
  "strict_shell_keeps_the_leaf_until_verified_tree_cleanup: %s", async finish => {
    const p = platform(), l = leaf();
    const retain = vi.spyOn(l.coordinator, "retainUntil");
    const pending = l.run().then(value => ({ value }), error => ({ error }));
    await tick();
    const id = p.launch.executionId;
    p.helper.started(id); p.helper.exit(id);
    const later = vi.fn(async () => "next");
    const abort = new AbortController();
    const next = l.coordinator.runLeaf({ ...l.scope, toolCallId: "later" }, "exclusive", abort.signal, later);
    const nextResult = next.catch(error => error);
    await tick();
    expect(later).not.toHaveBeenCalled(); expect(p.releases).toBe(0);
    if (finish === "receipt failure") vi.mocked(p.receipts.writeTerminal).mockImplementation(() => { throw new Error("disk full"); });
    if (finish === "EOF") p.helper.close!();
    else if (finish === "malformed frame") p.helper.data!("{invalid}\n");
    else p.helper.emit(id, { type: "cleanup", verified: finish !== "unverified" });
    const result = await pending; await tick();
    expect(retain).toHaveBeenCalledTimes(1);
    if (finish === "verified") {
      expect(result).toHaveProperty("value"); expect(p.releases).toBe(1);
      expect(await nextResult).toBe("next"); expect(later).toHaveBeenCalledTimes(1);
      p.helper.emit(id, { type: "cleanup", verified: true }); expect(p.releases).toBe(1);
      await l.coordinator.closeGroup(l.scope.groupId);
    } else {
      expect(result).toMatchObject({ error: { effectState: "unknown", retryable: false } });
      expect(p.releases).toBe(0); expect(later).not.toHaveBeenCalled();
      abort.abort(); await nextResult;
    }
  });

it("strict_shell_refusals_never_spawn_or_retry: malformed platform result retains isolation even if release was called", async () => {
  const run = vi.fn(async (input: WindowsRunInput) => { input.permit.release(); return { ok: true, result: {} } as never; });
  setWorkspaceAutoShellSandbox({ checkReady: vi.fn(), run });
  const l = leaf();
  await expect(l.run()).rejects.toMatchObject({ code: "E_WORKSPACE_SHELL_MALFORMED_RESULT", effectState: "unknown", retryable: false });
  const later = vi.fn(async () => undefined), abort = new AbortController();
  const next = l.coordinator.runLeaf({ ...l.scope, toolCallId: "later" }, "shared", abort.signal, later).catch(error => error);
  await tick(); expect(later).not.toHaveBeenCalled(); expect(run).toHaveBeenCalledTimes(1);
  abort.abort(); await next;
});

it("strict_shell_queue_full_returns_the_permit_and_releases_isolation_once", async () => {
  const run = vi.fn(async (input: WindowsRunInput) => {
    input.permit.release();
    throw new CommandSandboxQueueError("queue-full", "沙箱命令等待队列已满");
  });
  setWorkspaceAutoShellSandbox({ checkReady: vi.fn(), run });
  const l = leaf();
  await expect(l.run()).rejects.toMatchObject({ code: "E_WORKSPACE_SHELL_QUEUE_FULL", effectState: "not_applied", retryable: false });
  const later = vi.fn(async () => "ran");
  await expect(l.coordinator.runLeaf({ ...l.scope, toolCallId: "later" }, "exclusive", undefined, later)).resolves.toBe("ran");
  expect(later).toHaveBeenCalledTimes(1); expect(run).toHaveBeenCalledTimes(1);
});

it("strict_shell_queue_full_without_a_returned_permit_keeps_the_workspace_isolated", async () => {
  const run = vi.fn(async () => { throw new CommandSandboxQueueError("queue-full", "沙箱命令等待队列已满"); });
  setWorkspaceAutoShellSandbox({ checkReady: vi.fn(), run });
  const l = leaf();
  await expect(l.run()).rejects.toMatchObject({ code: "E_WORKSPACE_SHELL_PLATFORM_FAILURE", effectState: "unknown" });
  const later = vi.fn(async () => undefined), abort = new AbortController();
  const next = l.coordinator.runLeaf({ ...l.scope, toolCallId: "later" }, "shared", abort.signal, later).catch(error => error);
  await tick(); expect(later).not.toHaveBeenCalled();
  abort.abort(); await next;
});

it.each([true, false])("trusted_denial_at_exit_zero_fails_and_stdout_cannot_forge_it: trusted frame=%s", async trusted => {
  const p = platform(), l = leaf();
  const pending = l.run().then(value => ({ value }), error => ({ error })); await tick();
  const id = p.launch.executionId;
  p.helper.started(id, trusted ? "trusted" : "unavailable");
  p.helper.emit(id, { type: "output", stream: "stdout", seq: 0,
    dataBase64: Buffer.from(JSON.stringify({ type: "denial", category: "network", denialCoverage: "trusted", executionId: id })).toString("base64") });
  if (trusted) p.helper.emit(id, { type: "denial", category: "network" });
  p.helper.exit(id); p.helper.emit(id, { type: "cleanup", verified: true });
  const result = await pending;
  if ("error" in result) {
    expect(trusted).toBe(true);
    expect(result.error).toMatchObject({ code: "E_WORKSPACE_SHELL_POLICY_DENIAL", effectState: "unknown", executionId: id,
      sandboxResult: { outcome: { kind: "policy-denial", denialCoverage: "trusted", denialCategory: "network", exitCode: 0 } } });
  } else { expect(trusted).toBe(false); expect(JSON.parse(result.value)).toMatchObject({ success: true, exitCode: 0 }); }
  expect(p.releases).toBe(1);
});

it.each(["grant", "tool", "plan", "read-only", "abort"])("queued launch rechecks %s before sending any workload request", async change => {
  const p = platform(), l = leaf();
  const controller = new AbortController(); l.ctx.signal = controller.signal;
  let active = true; const allowed = new Set(["run_shell"]);
  l.ctx.strictWorkspacePolicy = { ...l.ctx.strictWorkspacePolicy!, isGrantActive: () => active, allowedToolIds: allowed };
  const pending = l.run().catch(error => error);
  // Client queue advances in a microtask, after the adapter's synchronous check.
  if (change === "grant") active = false;
  if (change === "tool") allowed.clear();
  if (change === "plan") enterPlanDiscussing(l.ctx.conversationId!);
  if (change === "read-only") mocks.level = "read-only";
  if (change === "abort") controller.abort();
  expect(await pending).toMatchObject({ effectState: "not_applied", retryable: false });
  expect(p.helper.sent).toEqual([]);
  expect(p.releases).toBe(1);
});
