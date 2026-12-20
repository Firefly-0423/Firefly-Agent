import { createAbortError } from "../../base/utils/abort-utils";
import { logger, LogTag } from "../../base/logging/logger";
import {
  checkPermission,
  getCurrentLevel,
  requestApproval,
  type AgentFileAccessLevel,
  type PermissionCheckResult,
  type ToolRiskLevel,
} from "../../platform/permission/permission";
import { policyForTool, type ToolPolicyTarget } from "../../platform/permission/permission-policy";
import type { ApprovalOrigin } from "../../../shared/permission-approval";
import type { ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import { isPlanReadOnly } from "../tools/plan-mode";
import { assertUnprotectedFileTargets } from "../tools/protected-file-targets";
import { isCatastrophicCommand } from "../tools/shell-execution-policy";
import { assessHighRiskAction, type HighRiskAssessment } from "./high-risk-policy";

export type GovernanceVerdict = "deny" | "force_ask" | "ask" | "allow";

export interface GovernanceEvaluation {
  verdict: GovernanceVerdict;
  reason?: string;
  errorCode?: string;
  highRisk?: HighRiskAssessment;
}

export interface GovernanceAuthorizationResult {
  allowed: boolean;
  verdict: GovernanceVerdict;
  reason?: string;
  receiptIssued?: boolean;
}

export interface GovernanceToolInput {
  tool: Pick<
    ToolDefinition,
    "id" | "name" | "description" | "risk" | "risks" | "effectKind" | "pluginMeta" | "fileTargets"
  >;
  args: Record<string, unknown>;
  toolContext?: ToolContext;
  conversationId?: string;
  fileAccessLevel?: AgentFileAccessLevel;
  permissionMode?: "normal" | "allow_all";
  getCurrentLevel?: () => AgentFileAccessLevel;
}

export interface GovernanceAuthorizeInput extends GovernanceToolInput {
  runId?: string;
  origin?: ApprovalOrigin;
  signal?: AbortSignal;
  approvals?: "prompt" | "refuse";
  channelToolsOnly?: boolean;
  approvalTarget?: string;
  desktopStop?: Parameters<typeof requestApproval>[2];
  requestApprovalFn?: typeof requestApproval;
  checkPermissionFn?: typeof checkPermission;
}

interface ForceAskReceipt {
  toolId: string;
  fingerprint: string;
  runId?: string;
  toolCallId?: string;
  used: boolean;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

function buildPolicyTarget(tool: Pick<ToolDefinition, "risk" | "risks" | "pluginMeta">): ToolPolicyTarget {
  return {
    risk: tool.risk ?? "safe",
    risks: tool.risks,
    isPlugin: Boolean(tool.pluginMeta),
  };
}

/**
 * 确定性 L7 治理策略求值：严格遵循 `deny > force_ask > ask > allow`。
 * 硬拒绝（受保护路径、只读档位写入、计划只读模式、灾难性命令）永不降级为弹窗。
 */
export function evaluateGovernancePolicy(input: GovernanceToolInput): GovernanceEvaluation {
  const { tool, args, toolContext } = input;
  const conversationId = input.conversationId ?? toolContext?.conversationId;
  const permissionMode = input.permissionMode ?? toolContext?.permissionMode ?? "normal";
  const globalLevel = (input.getCurrentLevel ?? getCurrentLevel)();
  const sessionLevel = input.fileAccessLevel ?? toolContext?.fileAccessLevel ?? globalLevel;
  const risk: ToolRiskLevel = tool.risk ?? "safe";
  const policyTarget = buildPolicyTarget(tool);

  // 1. Hard deny: protected-file-targets
  if (tool.fileTargets) {
    try {
      assertUnprotectedFileTargets(tool.fileTargets(args, toolContext));
    } catch (error) {
      if (error instanceof ToolExecutionError && error.code === "E_PROTECTED_TARGET") {
        return { verdict: "deny", reason: error.message, errorCode: error.code };
      }
      throw error;
    }
  }

  // 2. Hard deny: plan read-only mode
  if (conversationId && isPlanReadOnly(conversationId)
    && (risk === "shell" || policyForTool("read-only", policyTarget) !== "allow")) {
    return {
      verdict: "deny",
      reason: `计划只读模式禁止执行工具 ${tool.id}（risk=${risk}）。`,
      errorCode: "E_PLAN_READ_ONLY",
    };
  }

  // 3. Hard deny: catastrophic shell command
  if ((tool.id === "run_shell" || risk === "shell") && typeof args.command === "string"
    && isCatastrophicCommand(args.command)) {
    return {
      verdict: "deny",
      reason: "检测到灾难性系统命令，L7 治理引擎已硬拒绝。",
      errorCode: "E_SHELL_REJECTED",
    };
  }

  // 4. Hard deny: read-only / policy deny (intersecting global & session snapshot)
  const sessionVerdict = policyForTool(sessionLevel, policyTarget);
  const globalVerdict = policyForTool(globalLevel, policyTarget);
  if (sessionVerdict === "deny" || (permissionMode !== "allow_all" && globalVerdict === "deny")) {
    return {
      verdict: "deny",
      reason: `当前权限策略拒绝执行工具 ${tool.id}（level=${globalLevel}, session=${sessionLevel}）。`,
      errorCode: "E_PERMISSION_DENIED",
    };
  }

  // 5. force_ask: irreversible / high-risk actions (bypasses full / allow_all short-circuit)
  const highRisk = assessHighRiskAction({ tool, args, toolContext });
  if (highRisk.isHighRisk) {
    return {
      verdict: "force_ask",
      highRisk,
      reason: `高风险操作需要人工强制确认（${highRisk.reason ?? "high_risk"}）。`,
    };
  }

  // 6. ask: standard per-action approval
  if (permissionMode !== "allow_all" && (sessionVerdict === "ask" || globalVerdict === "ask")) {
    return { verdict: "ask" };
  }

  // 7. allow
  return { verdict: "allow" };
}

export interface GovernanceEngine {
  evaluate: (input: GovernanceToolInput) => GovernanceEvaluation;
  authorize: (input: GovernanceAuthorizeInput) => Promise<GovernanceAuthorizationResult>;
  revalidate: (input: GovernanceToolInput & { approvalRequired: boolean; toolCallId?: string; runId?: string }) => boolean;
}

/**
 * 创建带一次性审批凭据账本的 L7 治理引擎实例（每个运行时会话独立一份）。
 */
export function createGovernanceEngine(defaults?: {
  getCurrentLevel?: () => AgentFileAccessLevel;
  requestApprovalFn?: typeof requestApproval;
  checkPermissionFn?: typeof checkPermission;
}): GovernanceEngine {
  const receiptsByArgs = new WeakMap<Record<string, unknown>, ForceAskReceipt>();
  const receiptsByKey = new Map<string, ForceAskReceipt>();

  const issueReceipt = (toolId: string, args: Record<string, unknown>, runId?: string, toolCallId?: string): void => {
    const fingerprint = stableStringify(args);
    const receipt: ForceAskReceipt = { toolId, fingerprint, runId, toolCallId, used: false };
    receiptsByArgs.set(args, receipt);
    if (runId && toolCallId) {
      receiptsByKey.set(`${runId}:${toolCallId}:${toolId}:${fingerprint}`, receipt);
    }
  };

  const consumeReceipt = (toolId: string, args: Record<string, unknown>, runId?: string, toolCallId?: string): boolean => {
    const fingerprint = stableStringify(args);
    const byArgs = receiptsByArgs.get(args);
    if (byArgs && !byArgs.used && byArgs.toolId === toolId && byArgs.fingerprint === fingerprint) {
      byArgs.used = true;
      if (byArgs.runId && byArgs.toolCallId) {
        receiptsByKey.delete(`${byArgs.runId}:${byArgs.toolCallId}:${toolId}:${fingerprint}`);
      }
      return true;
    }
    if (runId && toolCallId) {
      const key = `${runId}:${toolCallId}:${toolId}:${fingerprint}`;
      const byKey = receiptsByKey.get(key);
      if (byKey && !byKey.used) {
        byKey.used = true;
        receiptsByKey.delete(key);
        return true;
      }
    }
    return false;
  };

  const evaluate = (input: GovernanceToolInput): GovernanceEvaluation =>
    evaluateGovernancePolicy({
      ...input,
      getCurrentLevel: input.getCurrentLevel ?? defaults?.getCurrentLevel,
    });

  const authorize = async (input: GovernanceAuthorizeInput): Promise<GovernanceAuthorizationResult> => {
    if (input.signal?.aborted) throw createAbortError();
    const evaluation = evaluate(input);
    const { tool, args, runId, origin, signal } = input;
    const risk: ToolRiskLevel = tool.risk ?? "safe";

    if (evaluation.verdict === "deny") {
      logger.info(LogTag.Permission, `L7 governance deny: ${tool.id} (${evaluation.errorCode ?? "policy"})`);
      return { allowed: false, verdict: "deny", reason: evaluation.reason };
    }

    if (evaluation.verdict === "allow") {
      if (input.permissionMode !== "allow_all") {
        const passthroughCheck = input.checkPermissionFn ?? defaults?.checkPermissionFn ?? checkPermission;
        if (typeof passthroughCheck === "function") {
          const decision = await passthroughCheck({
            ...(input.desktopStop ? { desktopStop: input.desktopStop } : {}),
            toolId: tool.id,
            toolName: tool.name,
            toolDescription: tool.description,
            args,
            risk,
            ...(input.approvalTarget ? { approvalTarget: input.approvalTarget } : {}),
            ...(tool.risks?.length ? { risks: tool.risks } : {}),
            ...(tool.pluginMeta ? { isPlugin: true, declaredBy: tool.pluginMeta.pluginName } : {}),
            runId,
            origin,
            signal,
            level: input.fileAccessLevel,
          });
          if (signal?.aborted) throw createAbortError();
          return { allowed: decision.allowed, verdict: "allow", reason: decision.reason };
        }
      }
      return { allowed: true, verdict: "allow" };
    }

    // force_ask 与 ask 在非交互式运行中均直接拒绝，绝不挂起等待
    if (!runId || input.approvals === "refuse" || input.channelToolsOnly) {
      return {
        allowed: false,
        verdict: evaluation.verdict,
        reason: evaluation.verdict === "force_ask"
          ? "非交互式运行拒绝执行高风险操作。"
          : "非交互式运行拒绝需要审批的操作。",
      };
    }

    if (evaluation.verdict === "force_ask") {
      let resolvedRequestApproval = input.requestApprovalFn ?? defaults?.requestApprovalFn;
      if (!resolvedRequestApproval) {
        try {
          if (typeof requestApproval === "function") resolvedRequestApproval = requestApproval;
        } catch {
          // 局部 mock permission.ts 的单元测试可能未导出 requestApproval
        }
      }

      let approved = false;
      if (resolvedRequestApproval) {
        // 绕过 checkPermission 的 allow 短路，直接调用 requestApproval 强制人工确认
        approved = await resolvedRequestApproval({
          toolId: tool.id,
          toolName: tool.name,
          toolDescription: tool.description,
          args,
          risk,
          ...(tool.risks?.length ? { risks: [...tool.risks] } : {}),
          ...(tool.pluginMeta ? { declaredBy: tool.pluginMeta.pluginName } : {}),
          ...(input.approvalTarget ? { approvalTarget: input.approvalTarget } : {}),
          runId,
          ...origin,
        }, signal, input.desktopStop);
      } else {
        // 仅在单元测试局部 mock 了 permission.ts 且未提供 requestApproval 时回退到 checkPermission
        const fallbackCheck = input.checkPermissionFn ?? defaults?.checkPermissionFn ?? checkPermission;
        if (typeof fallbackCheck === "function") {
          const decision = await fallbackCheck({
            ...(input.desktopStop ? { desktopStop: input.desktopStop } : {}),
            toolId: tool.id,
            toolName: tool.name,
            toolDescription: tool.description,
            args,
            risk,
            ...(input.approvalTarget ? { approvalTarget: input.approvalTarget } : {}),
            ...(tool.risks?.length ? { risks: tool.risks } : {}),
            ...(tool.pluginMeta ? { isPlugin: true, declaredBy: tool.pluginMeta.pluginName } : {}),
            runId,
            origin,
            signal,
            level: input.fileAccessLevel,
          });
          approved = decision.allowed;
        }
      }

      if (signal?.aborted) throw createAbortError();
      if (!approved) {
        return { allowed: false, verdict: "force_ask", reason: "用户拒绝了此次高风险操作。" };
      }

      // 审批返回后重新核查策略：若期间收紧为 deny 或进入计划只读模式，仍然拒绝
      const postCheck = evaluate(input);
      if (postCheck.verdict === "deny") {
        return { allowed: false, verdict: "deny", reason: postCheck.reason };
      }

      issueReceipt(tool.id, args, runId, origin?.toolCallId);
      return { allowed: true, verdict: "force_ask", receiptIssued: true };
    }

    // verdict === "ask"
    const runCheckPermission = input.checkPermissionFn ?? defaults?.checkPermissionFn ?? checkPermission;
    const decision: PermissionCheckResult = await runCheckPermission({
      ...(input.desktopStop ? { desktopStop: input.desktopStop } : {}),
      toolId: tool.id,
      toolName: tool.name,
      toolDescription: tool.description,
      args,
      risk,
      ...(input.approvalTarget ? { approvalTarget: input.approvalTarget } : {}),
      ...(tool.risks?.length ? { risks: tool.risks } : {}),
      ...(tool.pluginMeta ? { isPlugin: true, declaredBy: tool.pluginMeta.pluginName } : {}),
      runId,
      origin,
      signal,
      level: input.fileAccessLevel,
    });
    if (signal?.aborted) throw createAbortError();
    if (!decision.allowed) {
      return { allowed: false, verdict: "ask", reason: decision.reason };
    }

    const postCheck = evaluate(input);
    if (postCheck.verdict === "deny") {
      return { allowed: false, verdict: "deny", reason: postCheck.reason };
    }
    return { allowed: true, verdict: "ask" };
  };

  const revalidate = (
    input: GovernanceToolInput & { approvalRequired: boolean; toolCallId?: string; runId?: string },
  ): boolean => {
    const evaluation = evaluate(input);
    if (evaluation.verdict === "deny") return false;
    if (evaluation.verdict === "force_ask") {
      return consumeReceipt(input.tool.id, input.args, input.runId ?? input.toolContext?.runId, input.toolCallId ?? input.toolContext?.toolCallId);
    }
    if (evaluation.verdict === "ask") return input.approvalRequired;
    return true;
  };

  return { evaluate, authorize, revalidate };
}

/**
 * 调度层（tool-dispatcher）使用的轻量 L7 治理前置检查：
 * 确保硬拒绝规则与策略求值在任何调度路径均不可绕过。
 */
export function evaluateToolDispatchGovernance(input: GovernanceToolInput): GovernanceEvaluation {
  return evaluateGovernancePolicy(input);
}
