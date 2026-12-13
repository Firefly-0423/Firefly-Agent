import { requestApproval } from "../permission/permission";
import { DEFAULT_EMERGENCY_STOP_ACCELERATOR } from "./emergency-stop";
import {
  isTrustedRunSource,
  type ComputerUseLeaseGate,
  type ConversationGrant,
  type GateRefusalReason,
  type RunSourceKind,
} from "./lease-gate";

export interface EnsureComputerUseGrantInput {
  gate: ComputerUseLeaseGate;
  conversationId: string;
  runId: string;
  source: RunSourceKind;
  targetApp: string;
  capabilities?: string;
  accelerator?: string;
  signal?: AbortSignal;
  /** Rejects any attempt to grant from model parameters without prompting. */
  fromModelParam?: boolean;
  /** Passed for audit/test verification: allow_all / full tool modes never skip the prompt. */
  permissionMode?: string;
  toolAccessLevel?: string;
  requestApprovalFn?: typeof requestApproval;
}

export type EnsureComputerUseGrantResult =
  | { ok: true; grant: ConversationGrant; prompted: boolean }
  | { ok: false; reason: GateRefusalReason; prompted: boolean };

const DEFAULT_CAPABILITIES = "观察目标应用窗口，并在授权后执行点击、输入、按键与滚动操作";

/**
 * Main-process approval flow for computer use:
 * - Master switch off -> no prompt, no grant.
 * - Forbidden sources / model params -> no prompt, no grant.
 * - Existing non-expired grant for the conversation -> reuse without re-prompting.
 * - Otherwise -> prompt once via Main approval UI, then record the 24h grant inside the gate.
 */
export async function ensureComputerUseConversationGrant(
  input: EnsureComputerUseGrantInput,
): Promise<EnsureComputerUseGrantResult> {
  if (!input.gate.isEnabled()) {
    return { ok: false, reason: "feature-disabled", prompted: false };
  }
  if (!isTrustedRunSource(input.source)) {
    return { ok: false, reason: "untrusted-source", prompted: false };
  }
  if (!input.conversationId.trim() || !input.runId.trim()) {
    return { ok: false, reason: "run-inactive", prompted: false };
  }
  if (input.fromModelParam) {
    return { ok: false, reason: "approval-required", prompted: false };
  }

  const existing = input.gate.getConversationGrant(input.conversationId);
  if (existing) {
    return { ok: true, grant: existing, prompted: false };
  }

  const targetApp = input.targetApp.trim() || "目标应用";
  const capabilities = input.capabilities?.trim() || DEFAULT_CAPABILITIES;
  const accelerator = input.accelerator?.trim() || DEFAULT_EMERGENCY_STOP_ACCELERATOR;
  const stopHint = `可随时点击状态横幅「停止」或按 ${accelerator} 立即急停`;
  const approve = input.requestApprovalFn ?? requestApproval;

  let allowed = false;
  try {
    allowed = await approve(
      {
        toolId: "computer_use",
        toolName: "电脑操作",
        toolDescription: `在「${targetApp}」中${capabilities}。${stopHint}。同意后在当前对话 24 小时内有效；换对话、急停或重启应用后需重新确认。`,
        approvalTarget: targetApp,
        risk: "input-control",
        runId: input.runId,
        args: {
          targetApp,
          capabilities,
          stopHint,
          scope: "当前对话（24 小时内有效）",
        },
      },
      input.signal,
    );
  } catch {
    return { ok: false, reason: "approval-required", prompted: true };
  }

  if (!allowed) {
    return { ok: false, reason: "approval-required", prompted: true };
  }
  if (!input.gate.isEnabled()) {
    return { ok: false, reason: "feature-disabled", prompted: true };
  }

  const recorded = input.gate.recordUserApprovalGrant({
    conversationId: input.conversationId,
    runId: input.runId,
    source: input.source,
    targetApp,
    approvedByUser: true,
    grantOrigin: "user-prompt",
  });
  if (!recorded.ok) {
    return { ok: false, reason: recorded.reason, prompted: true };
  }
  return { ok: true, grant: recorded.grant, prompted: true };
}
