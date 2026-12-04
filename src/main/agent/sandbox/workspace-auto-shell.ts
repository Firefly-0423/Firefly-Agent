import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import type { WindowsCommandSandbox, WindowsRunResult } from "../../platform/command-sandbox/mxc-host";
import { CommandSandboxQueueError, type CommandRunResult } from "../../platform/command-sandbox/client";
import type { ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";

// Deliberately unset in production. Only trusted Main assembly may supply this capability.
let sandbox: WindowsCommandSandbox | undefined;
export function setWorkspaceAutoShellSandbox(value: WindowsCommandSandbox | undefined): void { sandbox = value; }

export class WorkspaceAutoShellError extends ToolExecutionError {
  constructor(code: string, detail: string, effect: "not_applied" | "unknown", readonly executionId?: string,
    readonly sandboxResult?: CommandRunResult) {
    // Tool executor retains message as output; keep typed evidence available there as well.
    super(code, JSON.stringify({ success: false, errorCode: code, detail, effectState: effect, retryable: false,
      executionId, sandboxResult }), effect === "unknown" ? "runtime_safety" : "permission_denied", false, effect);
  }
}
const codeFor = (code: string): string => code.startsWith("E_") ? code : `E_WORKSPACE_SHELL_${code.replace(/-/g, "_").toUpperCase()}`;
export function refuseWorkspaceShell(code: string): never {
  throw new WorkspaceAutoShellError(codeFor(code), `严格工作区 Shell 拒绝：${code}`, "not_applied");
}

/** Validate the platform boundary before it can release coordinator isolation. */
function validResult(value: WindowsRunResult): boolean {
  if (!value || typeof value !== "object") return false;
  if (value.ok === false) return typeof value.code === "string" && typeof value.detail === "string";
  if (value.ok !== true) return false;
  const r = value.result, o = r?.outcome;
  return !!o && ["completed", "command-failure", "policy-denial", "infrastructure-failure", "unknown"].includes(o.kind)
    && ["not_applied", "applied", "unknown"].includes(o.effect)
    && ["verified", "verified-by-recovery", "unverified"].includes(o.cleanup)
    && (o.cleanup !== "verified-by-recovery" || (o.kind === "unknown" && o.effect === "unknown" && o.exitCode === null && o.signal === null))
    && ["unavailable", "trusted"].includes(o.denialCoverage)
    && ["exited", "timeout", "cancelled"].includes(o.stopReason)
    && (o.exitCode === null || Number.isInteger(o.exitCode)) && (o.signal === null || typeof o.signal === "string")
    && (o.denialCategory === undefined || ["filesystem", "network", "process"].includes(o.denialCategory))
    && typeof r.output?.stdout === "string" && typeof r.output.stderr === "string" && typeof r.output.truncated === "boolean"
    && typeof r.receiptPersisted === "boolean" && typeof r.permitReleased === "boolean";
}

export async function runWorkspaceAutoShell(input: {
  command: string; cwd?: unknown; shell?: unknown; background?: unknown; timeoutMs: number;
  context: ToolContext; recheck: () => string | undefined;
}): Promise<string> {
  if (input.background === true || input.background === "true") refuseWorkspaceShell("background-forbidden");
  const interpreter = input.shell === undefined ? "cmd" : input.shell;
  if (interpreter !== "cmd" && interpreter !== "powershell7" && interpreter !== "powershell5") refuseWorkspaceShell("interpreter-forbidden");
  const denied = input.recheck();
  if (denied) refuseWorkspaceShell(denied);
  const backend = sandbox;
  if (!backend) refuseWorkspaceShell("capability-unavailable");
  const policy = input.context.strictWorkspacePolicy!;
  const cwd = input.cwd === undefined ? policy.rootPath : input.cwd;
  if (typeof cwd !== "string" || !win32.isAbsolute(cwd) || cwd.includes("\0")) refuseWorkspaceShell("cwd-invalid");
  const relative = win32.relative(policy.rootPath, cwd);
  if (relative === ".." || relative.startsWith("..\\") || win32.isAbsolute(relative)) refuseWorkspaceShell("cwd-outside-workspace");
  const active = input.context.execution;
  if (!active?.permit) refuseWorkspaceShell("permit-required");
  active.coordinator.assertPermit(active.permit, "exclusive");
  const executionId = randomUUID();
  let releaseRequested = false;
  let complete!: () => void;
  const lifetime = new Promise<void>(resolve => { complete = resolve; });
  active.coordinator.retainUntil(active.permit, lifetime);
  // A release request alone is insufficient: malformed/unverified results must keep isolation.
  const permit = { release: () => { releaseRequested = true; } };
  let result: WindowsRunResult;
  try {
    result = await backend.run({
      profile: { kind: "unattended-workspace" }, workspaceRoot: policy.rootPath,
      workspaceIdentity: { ...policy.rootIdentity }, cwd, executionId, command: input.command,
      interpreter, timeoutMs: input.timeoutMs, signal: input.context.signal, permit,
      recheckBeforeLaunch: input.recheck,
    });
  } catch (error) {
    if (error instanceof CommandSandboxQueueError && releaseRequested) {
      // Refused before launch with the permit returned: settle the retained lifetime instead of isolating the workspace.
      complete();
      throw new WorkspaceAutoShellError(error.code === "queue-full" ? codeFor("queue-full") : "E_ABORTED", error.message, "not_applied", executionId);
    }
    throw new WorkspaceAutoShellError(codeFor("platform-failure"), "平台未能确认执行终态，工作区保持隔离", "unknown", executionId);
  }
  if (!validResult(result)) throw new WorkspaceAutoShellError(codeFor("malformed-result"), "平台返回无效结果，工作区保持隔离", "unknown", executionId);
  if (!result.ok) {
    if (!releaseRequested) throw new WorkspaceAutoShellError(codeFor("release-unverified"), result.detail, "unknown", executionId);
    complete();
    throw new WorkspaceAutoShellError(codeFor(result.code), result.detail, "not_applied", executionId);
  }
  const r = result.result, o = r.outcome;
  const released = releaseRequested && r.permitReleased && ["verified", "verified-by-recovery"].includes(o.cleanup)
    && (r.receiptPersisted || (o.effect === "not_applied" && o.kind === "infrastructure-failure"));
  if (released) complete();
  const trustedDenial = o.denialCoverage === "trusted" && o.denialCategory !== undefined;
  if (!released || o.kind !== "completed" || trustedDenial || o.exitCode !== 0 || o.signal !== null
    || o.stopReason !== "exited" || o.effect !== "applied") {
    const code = !released ? o.code ?? "cleanup-unverified" : trustedDenial || o.kind === "policy-denial" ? "policy-denial" : o.code ?? "command-failed";
    throw new WorkspaceAutoShellError(codeFor(code), "严格工作区 Shell 执行未成功", released && o.effect === "not_applied" ? "not_applied" : "unknown", executionId, r);
  }
  return JSON.stringify({ success: true, command: input.command, cwd, shell: interpreter, exitCode: o.exitCode,
    stdout: r.output.stdout, stderr: r.output.stderr, captureTruncated: r.output.truncated, sandboxed: true,
    executionId, sandboxResult: r });
}
