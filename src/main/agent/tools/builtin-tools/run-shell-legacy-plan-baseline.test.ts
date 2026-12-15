import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { AgentFileAccessLevel } from "../../../platform/permission/permission-policy";

// Restricted foreground and background calls must never downgrade to a naked shell.
const mocks = vi.hoisted(() => ({ spawn: vi.fn(), wrap: vi.fn(), background: vi.fn() }));
vi.mock("../../../platform/permission/permission", () => ({ getCurrentLevel: () => "full" }));
vi.mock("child_process", async (original) => {
  const actual = await original<typeof import("child_process")>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => { mocks.spawn(args[0], args[1]); return actual.spawn(...args); } };
});
vi.mock("../../sandbox/sandbox-exec", () => ({ wrapWithSandbox: (...args: unknown[]) => mocks.wrap(...args) }));
vi.mock("./shell-job-manager", () => ({ killTree: vi.fn(), startShellJob: (...args: unknown[]) => mocks.background(...args) }));
vi.mock("../../../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, LogTag: { BuiltinTools: "test" } }));
import { runShellTool } from "./run-shell-tool";

type Outcome = "ok" | "disabled" | "not_ready" | "wrap_failed" | "throws";
interface Row { level: "read-only" | "per-action"; outcome: Outcome; lane: "sandboxed" | "direct" | "rejected"; stderr?: string }
const rows: Row[] = [
  { level: "read-only", outcome: "ok", lane: "sandboxed" },
  { level: "per-action", outcome: "ok", lane: "sandboxed" },
  { level: "read-only", outcome: "disabled", lane: "rejected", stderr: "沙箱未启用" },
  { level: "per-action", outcome: "disabled", lane: "rejected", stderr: "沙箱未启用" },
  { level: "read-only", outcome: "not_ready", lane: "rejected", stderr: "沙箱不可用" },
  { level: "per-action", outcome: "not_ready", lane: "rejected", stderr: "沙箱不可用" },
  { level: "read-only", outcome: "wrap_failed", lane: "rejected", stderr: "沙箱包装失败" },
  { level: "per-action", outcome: "wrap_failed", lane: "rejected", stderr: "沙箱包装失败" },
  { level: "read-only", outcome: "throws", lane: "rejected", stderr: "沙箱包装异常" },
  { level: "per-action", outcome: "throws", lane: "rejected", stderr: "沙箱包装异常" },
];

describe.runIf(process.platform === "win32")("legacy run_shell execution plan baseline", () => {
  let root: string;
  const cmd = process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe";
  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-shell-baseline-"));
  });
  afterEach(() => {
    if (path.basename(root).startsWith("firefly-shell-baseline-")) fs.rmSync(root, { recursive: true, force: true });
  });
  function arrange(outcome: Outcome): void {
    if (outcome === "ok") mocks.wrap.mockImplementation(async (command: string) => ({ ok: true, argv: [cmd, "/d", "/s", "/c", command], env: process.env }));
    else if (outcome === "throws") mocks.wrap.mockRejectedValue(new Error("injected"));
    else mocks.wrap.mockResolvedValue({ ok: false, reason: outcome });
  }
  async function run(level: AgentFileAccessLevel, background = false) {
    // per-action 的 shell 需要绑定到当前调用参数的审批授权。
    const args = { command: "echo BASELINE", shell: "cmd", run_in_background: background };
    return JSON.parse(await runShellTool.execute(args, {
      userQuery: "baseline", conversationId: "legacy-baseline", resolvedWorkspaceRoot: root, fileAccessLevel: level,
      authorizedToolCall: { toolId: "run_shell", args, approvalRequired: true },
    } as never)) as { success: boolean; sandboxed: boolean; exitCode: number; stdout: string; stderr: string; errorCode?: string };
  }

  it.each(rows.filter(row => row.lane === "rejected"))("background refuses $level / $outcome", async ({ level, outcome }) => {
    arrange(outcome);
    expect(await run(level, true)).toMatchObject({ success: false, errorCode: "E_SHELL_REJECTED", exitCode: -1, sandboxed: false });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.background).not.toHaveBeenCalled();
  });
  it.each(rows)("$level with sandbox outcome $outcome uses the $lane lane", async ({ level, outcome, lane, stderr }) => {
    arrange(outcome);
    const result = await run(level);
    expect(mocks.wrap).toHaveBeenCalledTimes(1);
    const real = fs.realpathSync(root);
    expect(mocks.wrap.mock.calls[0].slice(0, 5)).toEqual(["echo BASELINE", real, undefined, level, real]);
    expect(mocks.background).not.toHaveBeenCalled();
    if (lane === "rejected") {
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, errorCode: "E_SHELL_REJECTED", exitCode: -1, sandboxed: false, stdout: "" });
      expect(result.stderr).toContain(stderr);
      return;
    }
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, exitCode: 0, sandboxed: lane === "sandboxed" });
    expect(result.stdout).toContain("BASELINE");
    expect(mocks.spawn.mock.calls[0][0]).toMatch(/powershell\.exe$/i);
    expect(mocks.spawn.mock.calls[0][1]).toContain("-EncodedCommand");
  });

  it("full never asks the sandbox and runs directly", async () => {
    const result = await run("full");
    expect(mocks.wrap).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, exitCode: 0, sandboxed: false });
  });
});
