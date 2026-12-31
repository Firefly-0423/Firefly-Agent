import type { HarnessTier } from "../../../shared/harness-tier";

export const DELEGATION_CAPABILITIES = ["researcher", "coder", "desktop-operator", "independent-reviewer"] as const;
export type DelegationCapabilityId = typeof DELEGATION_CAPABILITIES[number];
export const DELEGATED_BUILTINS = ["update_todo", "read_tool_result"] as const;
export const MAX_RESEARCH_ROUTES = 4;

/** Model-proposed task only: none of these fields selects a new permission, model, or local write path. */
export type DelegationIntent = Readonly<{
  capability: DelegationCapabilityId;
  /** Host-admitted identity only; never a tool, permission or model override. */
  partnerId?: string;
  objective: string;
  done_when: string;
  toolCallId: string;
}>;
/** One parser for admission and dispatch; the model cannot select a host research slot. */
export function parseDelegationIntent(
  parsed: Record<string, unknown>, offered: readonly { id: DelegationCapabilityId; partners?: readonly { id: string }[] }[], toolCallId: string,
): DelegationIntent | undefined {
  const offer = offered.find(role => role.id === parsed.capability);
  const capability = offer?.id;
  const partner = parsed.partner_id;
  if (Object.hasOwn(parsed, "partner_id") && (typeof partner !== "string" || !offer?.partners?.some(p => p.id === partner))) return undefined;
  const objective = typeof parsed.objective === "string" ? parsed.objective.trim() : "";
  const criterion = typeof parsed.done_when === "string" ? parsed.done_when.trim() : "";
  if (!capability || !objective || objective.length > 4_096 || !criterion || criterion.length > 1_024
    || Object.keys(parsed).some(key => key !== "capability" && key !== "objective" && key !== "done_when" && key !== "partner_id")) return undefined;
  return { capability, ...(typeof partner === "string" ? { partnerId: partner } : {}), objective, done_when: criterion, toolCallId };
}

type Access = "read-only" | "write-under-parent-policy" | "isolated-desktop" | "approved-diff";
const authorizedAccess: Readonly<Record<DelegationCapabilityId, Access>> = {
  researcher: "read-only", coder: "write-under-parent-policy",
  "desktop-operator": "isolated-desktop", "independent-reviewer": "approved-diff",
};
export type DelegationContract = Readonly<{
  version: 1;
  capability: DelegationCapabilityId;
  objective: string;
  done_when: string;
  scope_boundary: Readonly<{ mode: "work" | "code"; workspace: "parent-bound" | "unbound"; access: Access; authorization: "parent-permissions" }>;
  allowed_tools: readonly string[];
  output_format: "agent-result/v1";
  large_result_path: string;
  budget: "shared-parent" | "plugin-run-policy";
  effort: HarnessTier;
}>;

/** A Main description of existing authority, not a capability grant. Reserved IDs are not executable by this serializer. */
export function buildDelegationContract(intent: DelegationIntent, owner: {
  mode: "work" | "code";
  boundWorkspace: boolean;
  allowedTools: readonly string[];
  resultRef: string;
  budget: DelegationContract["budget"];
  effort: HarnessTier;
}): DelegationContract {
  return Object.freeze({
    version: 1, capability: intent.capability, objective: intent.objective, done_when: intent.done_when,
    scope_boundary: Object.freeze({ mode: owner.mode, workspace: owner.boundWorkspace ? "parent-bound" : "unbound",
      access: authorizedAccess[intent.capability], authorization: "parent-permissions" }),
    allowed_tools: Object.freeze([...new Set(owner.allowedTools)].sort()),
    output_format: "agent-result/v1", large_result_path: owner.resultRef, budget: owner.budget, effort: owner.effort,
  });
}

export function describeDelegationContract(contract: DelegationContract): string {
  return "[DELEGATION_CONTRACT]\n" + JSON.stringify(contract) + "\n[/DELEGATION_CONTRACT]\n"
    + "仅完成 objective 和 done_when。工作区、工具和批准由宿主独立检查；不能自行更改权限或写入 large_result_path。"
    + "请交回简要结果、实际证据和未完成项；父进程按既有 agent-result 回执保存长结果。"
    + (contract.effort === "standard" ? "按步骤核对现有结果，仅阅读必要片段，执行后验证。" : "");
}
