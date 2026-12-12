import { sameWindowIdentity } from "./lease-gate";
import { policyForTool } from "../permission/permission-policy";
import { getCurrentLevel, requestApproval } from "../permission/permission";
import { DEFAULT_EMERGENCY_STOP_ACCELERATOR } from "./emergency-stop";
import type { DirectControlAction } from "./direct-control-action";
import type { EnsureComputerUseGrantResult } from "./grant-flow";
import { isTrustedRunSource, type ComputerUseLeaseGate, type RunSourceKind, type TargetWindowIdentity } from "./lease-gate";

interface ScopedApprovalInput {
  gate: ComputerUseLeaseGate;
  conversationId: string;
  runId: string;
  source: RunSourceKind;
  targetApp: DirectControlAction["app"];
  target: TargetWindowIdentity;
  readCurrentWindow(): Promise<TargetWindowIdentity | null>;
  readTargetAfterApproval?(): Promise<TargetWindowIdentity | null>;
  isRunActive(): boolean;
  signal?: AbortSignal;
  requestApprovalFn?: typeof requestApproval;
}

const approvedWindowTtlMs = 5 * 60_000;
const descriptions = {
  calculator: { name: "计算器", capabilities: "点按标准计算键" },
  notepad: { name: "记事本", capabilities: "点击编辑区或输入纯文本" },
} as const;

function sameWindow(a: TargetWindowIdentity | null | undefined, b: TargetWindowIdentity): boolean {
  return !!a && a.appId === b.appId && sameWindowIdentity(a, b) === null;
}

/** Main invokes with its own trusted foreground window provider, never model window parameters. */
export async function ensureDirectControlGrant(input: ScopedApprovalInput): Promise<EnsureComputerUseGrantResult> {
  const { gate, source, target, targetApp, conversationId, runId, signal } = input;
  if (!gate.isEnabled()) return { ok: false, reason: "feature-disabled", prompted: false };
  if (!gate.isInputEnabled()) return { ok: false, reason: "input-disabled", prompted: false };
  if (!isTrustedRunSource(source)) return { ok: false, reason: "untrusted-source", prompted: false };
  const allowsInput = () => {
    if (policyForTool(getCurrentLevel(), { risk: "input-control" }) !== "deny") return true;
    gate.revoke("settings-tightened");
    return false;
  };
  if (!allowsInput()) return { ok: false, reason: "input-disabled", prompted: false };
  const active = () => !signal?.aborted && input.isRunActive();
  if (!conversationId.trim() || !runId.trim() || !active()) {
    return { ok: false, reason: "run-inactive", prompted: false };
  }
  if (!Object.hasOwn(descriptions, targetApp) || target?.appId !== targetApp
      || !/^[1-9]\d{0,9}$/.test(target.hwnd) || Number(target.hwnd) > 0xffffffff
      || ![target.pid, target.windowsSessionId].every(id => Number.isInteger(id) && id > 0 && id <= 0xffffffff)
      || !Number.isSafeInteger(target.processStartTime) || target.processStartTime <= 0) {
    gate.revoke("target-changed");
    return { ok: false, reason: "window-mismatch", prompted: false };
  }
  const beforeProbe = gate.getGeneration();
  const observed = await input.readCurrentWindow().catch(() => null);
  if (gate.getGeneration() !== beforeProbe) return { ok: false, reason: "stale-generation", prompted: false };
  if (!allowsInput()) return { ok: false, reason: "input-disabled", prompted: false };
  if (!sameWindow(observed, target)) {
    gate.revoke("target-changed");
    return { ok: false, reason: "window-mismatch", prompted: false };
  }
  if (!active()) return { ok: false, reason: "run-inactive", prompted: false };
  const old = gate.getConversationGrant(conversationId);
  if (old?.source === source && old.approvedRunId === runId
      && old.targetApp === targetApp && sameWindow(old.approvedWindow, target)) {
    return { ok: true, grant: old, prompted: false };
  }
  if (old?.approvedWindow) gate.revoke("target-changed");
  const generation = gate.getGeneration();
  const { name, capabilities } = descriptions[targetApp];
  const stopHint = `可按 ${DEFAULT_EMERGENCY_STOP_ACCELERATOR} 或点击停止横幅撤权。`;
  let approval = false;
  try {
    approval = await (input.requestApprovalFn ?? requestApproval)({
      toolId: "computer_use",
      toolName: "电脑操作",
      toolDescription: `允许在当前${name}窗口${capabilities}？换窗需重新授权。${stopHint}`,
      approvalTarget: name,
      risk: "input-control",
      runId,
      args: { targetApp: name, capabilities, stopHint, scope: "仅本次任务的当前前台窗口，最长 5 分钟" },
    }, signal);
  } catch {
    return { ok: false, reason: "approval-required", prompted: true };
  }
  if (!approval) return { ok: false, reason: "approval-required", prompted: true };
  if (!active()) return { ok: false, reason: "run-inactive", prompted: true };
  if (gate.getGeneration() !== generation) return { ok: false, reason: "stale-generation", prompted: true };
  if (!allowsInput()) return { ok: false, reason: "input-disabled", prompted: true };
  const current = await (input.readTargetAfterApproval
    ? input.readTargetAfterApproval() : input.readCurrentWindow()).catch(() => null);
  if (gate.getGeneration() !== generation) return { ok: false, reason: "stale-generation", prompted: true };
  if (!active()) return { ok: false, reason: "run-inactive", prompted: true };
  if (!sameWindow(current, target)) {
    gate.revoke("target-changed");
    return { ok: false, reason: "window-mismatch", prompted: true };
  }
  if (!allowsInput()) return { ok: false, reason: "input-disabled", prompted: true };
  if (!gate.isInputEnabled()) return { ok: false, reason: "input-disabled", prompted: true };
  const recorded = gate.recordUserApprovalGrant({
    conversationId, runId, source, targetApp,
    approvedByUser: true, grantOrigin: "user-prompt", approvedWindow: target, ttlMs: approvedWindowTtlMs,
  });
  return { ...recorded, prompted: true };
}
