import path from "node:path";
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
import { delegatedFileReadFor, isIssuedOrdinaryWorkspaceRead, type ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import { toolRegistry, type ToolDefinition } from "../../tooling/registry/tool-registry";
import { isPlanReadOnly } from "../tools/plan-mode";
import { isOrdinaryFileReadSource } from "../tools/file-read-source";
import { isFileWriteSource } from "../tools/file-write-source";
import { assertUnprotectedFileTargets } from "../tools/protected-file-targets";
import { isCatastrophicCommand } from "../tools/shell-execution-policy";
import {
  applyClassifierTightening,
  type AutoModeClassifierInput,
  type AutoModeClassifierResult,
} from "./auto-mode-classifier";
import { assessHighRiskAction, type HighRiskAssessment } from "./high-risk-policy";
import type { InboundProbeResult } from "./inbound-injection-probe";
import { canAutoAllowOfflineBuild } from "./offline-build-policy";
import {
  areAllTargetsStrictlyInsideWorkspace,
  assessWorkspaceTrust,
  resolveTargetStrictlyInsideWorkspace,
  type WorkspaceTrustProbe,
} from "./workspace-trust";

export type GovernanceVerdict = "deny" | "force_ask" | "soft_reject" | "ask" | "allow";

export interface GovernanceEvaluation {
  verdict: GovernanceVerdict;
  reason?: string;
  errorCode?: string;
  highRisk?: HighRiskAssessment;
  rejectContent?: string;
  governedAutoAllow?: boolean;
  governedVerifiedCwd?: string;
  ownerWorkspaceRead?: true;
  ownerWorkspaceWrite?:(files?:readonly string[])=>boolean;
}

export interface GovernanceAuthorizationResult {
  allowed: boolean;
  verdict: GovernanceVerdict;
  reason?: string;
  receiptIssued?: boolean;
  ownerWorkspaceWrite?:(files:readonly string[])=>boolean;
  rejectContent?: string;
  governedAutoAllow?: boolean;
  governedVerifiedCwd?: string;
}

export interface AutoAllowSandboxPolicy {
  enabled: boolean;
  probe?: WorkspaceTrustProbe;
}

export interface SoftRejectDecision {
  rejectContent: string;
  reason?: string;
}

export type SoftRejectEvaluator = (input: GovernanceToolInput) => SoftRejectDecision | undefined;

const ROUTINE_FILE_READ_TOOLS = new Set(["read_file", "list_dir"]);
const ROUTINE_FILE_WRITE_TOOLS = new Set(["write_file", "apply_patch", "str_replace"]);
const SOFT_REJECT_FUSE_LIMIT = 3;

export interface GovernanceToolInput {
  tool: Pick<
    ToolDefinition,
    "id" | "name" | "description" | "risk" | "risks" | "effectKind" | "effectResolver" | "pluginMeta" | "fileTargets"
  >;
  args: Record<string, unknown>;
  toolContext?: ToolContext;
  conversationId?: string;
  fileAccessLevel?: AgentFileAccessLevel;
  permissionMode?: "normal" | "allow_all";
  getCurrentLevel?: () => AgentFileAccessLevel;
  inboundTaint?: InboundProbeResult;
  /** Trusted external registration/scope generation; not supplied by tool arguments. */
  ownerGeneration?: string;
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
  ownerGeneration?: string;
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
 * 确定性 L7 治理策略求值：严格遵循 `deny > force_ask > soft_reject > ask > allow`。
 * 硬拒绝（受保护路径、只读档位写入、计划只读模式、灾难性命令）永不降级为弹窗或软拒绝。
 */
/** This is the ordinary foreground workspace selection, not sandbox Auto Allow.
 * Only a live registered host read of one current file or directory may use the existing
 * Main-issued authority. All hard denials and classifier tightening still apply. */
function isOwnerWorkspaceRead(input:GovernanceToolInput):boolean{
  const {tool,toolContext:ctx,args}=input;
  const access=ctx?.caller==="firefly"?ctx.localRetrieval:delegatedFileReadFor(ctx);
  if((tool.id!=="read_file"&&tool.id!=="list_dir")||!access||!ctx?.workspaceAuthority
    ||(ctx.mode!=="work"&&ctx.mode!=="code")||!ctx.conversationId||!ctx.runId||!ctx.signal||ctx.signal.aborted||!ctx.revalidateToolPermission
    ||(input.conversationId!==undefined&&input.conversationId!==ctx.conversationId)
    ||ctx.strictWorkspacePolicy||ctx.codeWritePilot||ctx.workReadScopes?.length)return false;
  try{
    const registered=toolRegistry.getById(tool.id);
    if(!registered||registered!==tool||!isOrdinaryFileReadSource(registered)||!registered.enabled||registered.deprecated||registered.isAvailable
      ||registered.mcpServerId||registered.pluginMeta||registered.risk!=="fs-read"||registered.risks?.length
      ||registered.effectKind!=="read"||registered.effectResolver||!registered.fileTargets)return false;
    const targets=registered.fileTargets(args,ctx);
    return targets.length===1&&isIssuedOrdinaryWorkspaceRead(access,{workspace:ctx.workspaceAuthority,
      session:ctx.conversationId,mode:ctx.mode,file:targets[0],toolId:tool.id});
  }catch{return false;}
}
const writePathKey=(file:string)=>process.platform==="win32"?path.resolve(file).toLowerCase():path.resolve(file);
/** Ordinary writes use the selected Owner, not the old sandbox Auto Allow
 * lane or a file/attachment consent. The exact built-in target parser remains authoritative. */
function ownerWorkspaceWrite(input:GovernanceToolInput):((files?:readonly string[])=>boolean)|undefined{
  const {tool,args,toolContext:ctx}=input;
  try{
    const registered=toolRegistry.getById(tool.id),root=ctx?.workspaceAuthority?.binding.workspaceRoot;
    if(!ctx||!root||!ctx.ownerWorkspaceWriteEligible||!ctx.revalidateToolPermission||ctx.strictWorkspacePolicy||ctx.codeWritePilot
      ||!registered||registered!==tool||!registered.enabled||registered.deprecated||registered.isAvailable||registered.pluginMeta||registered.mcpServerId
      ||registered.risk!=="fs-write"||registered.risks?.length||registered.effectKind!=="mutation"||registered.effectResolver||!registered.fileTargets
      ||!isFileWriteSource(registered,args))return undefined;
    const targets=registered.fileTargets(args,ctx);
    if(!targets.length||targets.some(file=>!path.isAbsolute(file)))return undefined;
    const authorized=new Map<string,string>();
    const canonicalTargets:string[]=[];
    for(const file of targets){
      const canonical=resolveTargetStrictlyInsideWorkspace(file,root);
      if(!canonical)return undefined;
      canonicalTargets.push(canonical);authorized.set(writePathKey(file),writePathKey(canonical));
    }
    if(!ctx.ownerWorkspaceWriteEligible(tool.id,[...targets,...canonicalTargets]))return undefined;
    let retired=false;
    const current=(files:readonly string[])=>{
      try{
        if(!files.length||toolRegistry.getById(tool.id)!==registered||!registered.enabled||registered.deprecated||registered.isAvailable
          ||registered.pluginMeta||registered.mcpServerId||registered.risk!=="fs-write"||registered.risks?.length
          ||registered.effectKind!=="mutation"||registered.effectResolver||!isFileWriteSource(registered,args))return false;
        const actual:string[]=[];
        for(const file of files){
          const canonical=resolveTargetStrictlyInsideWorkspace(file,root);
          if(!canonical||authorized.get(writePathKey(file))!==writePathKey(canonical))return false;
          actual.push(canonical);
        }
        return ctx.ownerWorkspaceWriteEligible!(tool.id,[...files,...actual]);
      }catch{return false;}
    };
    return (files=targets)=>{if(retired)return false;if(current(files))return true;retired=true;return false;};
  }catch{return undefined;}
}
export function evaluateGovernancePolicy(input: GovernanceToolInput): GovernanceEvaluation {
  const { args, toolContext } = input;
  const tool = input.tool;
  if (!tool.pluginMeta && ["invoke_skill", "read_skill_reference"].includes(tool.id)) return { verdict: "deny", reason: "retired_host_tool" };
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
    if(isOwnerWorkspaceRead(input))return {verdict:"allow",ownerWorkspaceRead:true,reason:"owner_workspace_read"};
    const ownerWrite=ownerWorkspaceWrite(input);
    if(ownerWrite)return {verdict:"allow",ownerWorkspaceWrite:ownerWrite,reason:"owner_workspace_write"};
    return { verdict: "ask" };
  }

  // 7. allow
  return { verdict: "allow" };
}

function collectRoutineFileTargets(input: GovernanceToolInput): string[] {
  const { tool, args, toolContext } = input;
  if (tool.fileTargets) {
    return [...tool.fileTargets(args, toolContext)];
  }
  const targets: string[] = [];
  for (const key of ["path", "file", "target", "destination", "dir", "directory"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) targets.push(value);
  }
  if (targets.length === 0 && tool.id === "list_dir") {
    targets.push(".");
  }
  return targets;
}

function canGovernedAutoAllow(
  input: GovernanceToolInput,
  policy: AutoAllowSandboxPolicy,
): { allowed: boolean; verifiedCwd?: string } {
  if (!policy.enabled) return { allowed: false };
  const workspaceRoot = input.toolContext?.resolvedWorkspaceRoot?.trim();
  if (!workspaceRoot) return { allowed: false };

  const trust = assessWorkspaceTrust(workspaceRoot, {
    probe: policy.probe,
    toolContext: input.toolContext,
  });
  if (!trust.allSatisfied) return { allowed: false };

  const { tool, args } = input;
  if (ROUTINE_FILE_READ_TOOLS.has(tool.id) || ROUTINE_FILE_WRITE_TOOLS.has(tool.id)) {
    const targets = collectRoutineFileTargets(input);
    return { allowed: areAllTargetsStrictlyInsideWorkspace(targets, trust.workspaceRoot) };
  }

  const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
  const requestedCwd = cwd && cwd.trim() !== "" ? cwd : ".";
  if (tool.id === "run_shell") {
    if (typeof args.command !== "string") return { allowed: false };
    const allowed = canAutoAllowOfflineBuild({
      command: args.command,
      trust,
      cwd,
      workspaceRoot: trust.workspaceRoot,
    });
    if (!allowed) return { allowed: false };
    const verifiedCwd = resolveTargetStrictlyInsideWorkspace(requestedCwd, trust.workspaceRoot);
    return verifiedCwd ? { allowed: true, verifiedCwd } : { allowed: false };
  }

  if (tool.id === "run_verification") {
    const verifiedCwd = resolveTargetStrictlyInsideWorkspace(requestedCwd, trust.workspaceRoot);
    if (!verifiedCwd) return { allowed: false };
    if (typeof args.command === "string") {
      const allowed = canAutoAllowOfflineBuild({
        command: args.command,
        trust,
        cwd: verifiedCwd,
        workspaceRoot: trust.workspaceRoot,
      });
      return allowed ? { allowed: true, verifiedCwd } : { allowed: false };
    }
    return { allowed: true, verifiedCwd };
  }

  return { allowed: false };
}

export interface GovernanceEngine {
  evaluate: (input: GovernanceToolInput) => GovernanceEvaluation;
  authorize: (input: GovernanceAuthorizeInput) => Promise<GovernanceAuthorizationResult>;
  revalidate: (input: GovernanceToolInput & {
    approvalRequired: boolean;
    governedAutoAllow?: boolean;
    toolCallId?: string;
    runId?: string;
    phase?: "check" | "consume";
  }) => boolean;
}

/**
 * 创建带一次性审批凭据账本、软拒绝熔断与受控沙箱自动放行门控的 L7 治理引擎实例（每个运行时会话独立一份）。
 */
export function createGovernanceEngine(defaults?: {
  getCurrentLevel?: () => AgentFileAccessLevel;
  requestApprovalFn?: typeof requestApproval;
  checkPermissionFn?: typeof checkPermission;
  autoAllowSandboxPolicy?: AutoAllowSandboxPolicy;
  softRejectEvaluator?: SoftRejectEvaluator;
  autoModeClassifier?: {
    enabled: boolean;
    classify: (input: AutoModeClassifierInput) => Promise<AutoModeClassifierResult>;
  };
}): GovernanceEngine {
  const autoAllowSandboxPolicy: AutoAllowSandboxPolicy = defaults?.autoAllowSandboxPolicy ?? { enabled: false };
  const softRejectEvaluator = defaults?.softRejectEvaluator;
  const autoModeClassifier = defaults?.autoModeClassifier ?? {
    enabled: false,
    classify: async () => ({ verdict: "allow" as const }),
  };
  const receiptsByArgs = new WeakMap<Record<string, unknown>, ForceAskReceipt>();
  const receiptsByKey = new Map<string, ForceAskReceipt>();
  const softRejectStreaks = new Map<string, number>();

  const streakKeyFor = (input: GovernanceToolInput): string =>
    `${input.conversationId ?? input.toolContext?.conversationId ?? "default"}:${input.tool.id}`;

  const resetSoftRejectStreak = (input: GovernanceToolInput): void => {
    softRejectStreaks.delete(streakKeyFor(input));
  };

  const receiptKey = (toolId: string, fingerprint: string, runId?: string, toolCallId?: string): string | undefined =>
    runId && toolCallId ? stableStringify([runId, toolCallId, toolId, fingerprint]) : undefined;

  const issueReceipt = (toolId: string, args: Record<string, unknown>, runId?: string, toolCallId?: string,
    ownerGeneration?: string): void => {
    const fingerprint = stableStringify(args);
    const receipt: ForceAskReceipt = { toolId, fingerprint, runId, toolCallId, ownerGeneration, used: false };
    receiptsByArgs.set(args, receipt);
    // External dispatch retains one parsed args object from the actual approval through dispatch.
    // Do not lend an abandoned external approval to a later newly parsed invocation.
    const key = ownerGeneration ? undefined : receiptKey(toolId, fingerprint, runId, toolCallId);
    if (key) receiptsByKey.set(key, receipt);
  };

  const checkReceipt = (toolId: string, args: Record<string, unknown>, runId?: string, toolCallId?: string,
    ownerGeneration?: string, phase: "check" | "consume" = "consume"): boolean => {
    if (ownerGeneration && (!runId || !toolCallId)) return false;
    const fingerprint = stableStringify(args);
    const matches = (r: ForceAskReceipt | undefined): r is ForceAskReceipt => !!r && !r.used &&
      r.toolId === toolId && r.fingerprint === fingerprint && r.runId === runId &&
      r.toolCallId === toolCallId && r.ownerGeneration === ownerGeneration;
    const byArgs = receiptsByArgs.get(args);
    const key = ownerGeneration ? undefined : receiptKey(toolId, fingerprint, runId, toolCallId);
    const byKey = key ? receiptsByKey.get(key) : undefined;
    const receipt = matches(byArgs) ? byArgs : matches(byKey) ? byKey : undefined;
    if (!receipt) return false;
    // The pre-lookup authority check never spends a one-use approval. Spend it only at dispatch
    // or when disclosing a matching cached result, after a fresh policy and ownership check.
    if (phase === "consume") {
      receipt.used = true;
      if (key && receiptsByKey.get(key) === receipt) receiptsByKey.delete(key);
    }
    return true;
  };

  const evaluateBase = (input: GovernanceToolInput): GovernanceEvaluation =>
    evaluateGovernancePolicy({
      ...input,
      getCurrentLevel: input.getCurrentLevel ?? defaults?.getCurrentLevel,
    });

  const evaluate = (input: GovernanceToolInput): GovernanceEvaluation => {
    const base = evaluateBase(input);
    // 硬拒绝与 force_ask 优先级最高：绝不可被 soft_reject 或受控自动放行改写
    if (base.verdict === "deny" || base.verdict === "force_ask") {
      return base;
    }

    if (softRejectEvaluator) {
      const soft = softRejectEvaluator(input);
      if (soft) {
        const streak = softRejectStreaks.get(streakKeyFor(input)) ?? 0;
        if (streak >= SOFT_REJECT_FUSE_LIMIT - 1) {
          return {
            verdict: "ask",
            reason: `连续软拒绝达到上限（${SOFT_REJECT_FUSE_LIMIT} 次），已升级为人工审批。`,
            rejectContent: soft.rejectContent,
          };
        }
        return {
          verdict: "soft_reject",
          rejectContent: soft.rejectContent,
          reason: soft.reason ?? soft.rejectContent,
        };
      }
    }

    if (base.verdict === "ask") {
      const autoAllow = canGovernedAutoAllow(input, autoAllowSandboxPolicy);
      if (autoAllow.allowed) {
        return {
          verdict: "allow",
          governedAutoAllow: true,
          ...(autoAllow.verifiedCwd ? { governedVerifiedCwd: autoAllow.verifiedCwd } : {}),
          reason: "governed_auto_allow",
        };
      }
    }

    return base;
  };

  const authorize = async (input: GovernanceAuthorizeInput): Promise<GovernanceAuthorizationResult> => {
    if (input.signal?.aborted) throw createAbortError();
    let evaluation = evaluate(input);
    const { args, runId, origin, signal } = input;
    const tool = input.tool;
    const risk: ToolRiskLevel = tool.risk ?? "safe";
    let classifierRequiredApproval = false;

    if (
      autoModeClassifier.enabled === true &&
      evaluation.verdict !== "deny" &&
      evaluation.verdict !== "force_ask"
    ) {
      let outcome: AutoModeClassifierResult;
      try {
        outcome = await autoModeClassifier.classify({
          tool,
          args,
          baseVerdict: evaluation.verdict,
          inboundTaint: input.inboundTaint,
          conversationId: input.conversationId ?? input.toolContext?.conversationId,
        });
      } catch {
        outcome = { verdict: "ask", reason: "classifier_fail_closed", failClosed: true };
      }

      if (signal?.aborted) throw createAbortError();

      const tightened = applyClassifierTightening(evaluation.verdict, outcome);
      if (tightened === "deny") {
        evaluation = {
          verdict: "deny",
          reason: outcome.reason ?? "Auto Mode classifier denied this tool call.",
          errorCode: "E_CLASSIFIER_DENY",
        };
      } else if (tightened === "soft_reject") {
        const streak = softRejectStreaks.get(streakKeyFor(input)) ?? 0;
        if (streak >= SOFT_REJECT_FUSE_LIMIT - 1) {
          classifierRequiredApproval = true;
          evaluation = {
            verdict: "ask",
            reason: `连续软拒绝达到上限（${SOFT_REJECT_FUSE_LIMIT} 次），已升级为人工审批。`,
            rejectContent: outcome.rejectContent ?? outcome.reason,
          };
        } else {
          evaluation = {
            verdict: "soft_reject",
            rejectContent: outcome.rejectContent ?? outcome.reason ?? "Auto Mode classifier rejected this tool call.",
            reason: outcome.reason ?? outcome.rejectContent,
          };
        }
      } else if (tightened === "ask" && evaluation.verdict !== "ask") {
        classifierRequiredApproval = true;
        evaluation = {
          verdict: "ask",
          reason: outcome.reason ?? "Auto Mode classifier requires human approval.",
        };
      }
    }

    if (evaluation.verdict === "deny") {
      logger.info(LogTag.Permission, `L7 governance deny: ${tool.id} (${evaluation.errorCode ?? "policy"})`);
      return { allowed: false, verdict: "deny", reason: evaluation.reason };
    }

    if (evaluation.verdict === "soft_reject") {
      const key = streakKeyFor(input);
      softRejectStreaks.set(key, (softRejectStreaks.get(key) ?? 0) + 1);
      return {
        allowed: false,
        verdict: "soft_reject",
        reason: evaluation.reason,
        rejectContent: evaluation.rejectContent,
      };
    }

    if (evaluation.verdict === "allow") {
      resetSoftRejectStreak(input);
      // The formal workspace-read decision, after any asynchronous classifier,
      // must remain valid under the same live owner and file policy. Do not
      // synthesize an approval or enter the unrelated sandbox auto-allow lane.
      if(evaluation.ownerWorkspaceRead){
        const now=evaluateBase(input);
        return {allowed:now.verdict==="allow"&&now.ownerWorkspaceRead===true,verdict:now.ownerWorkspaceRead?"allow":"deny",reason:now.reason};
      }
      if(evaluation.ownerWorkspaceWrite){
        const current=evaluation.ownerWorkspaceWrite;
        return evaluateBase(input).ownerWorkspaceWrite&&current() ? {allowed:true,verdict:"allow",ownerWorkspaceWrite:current} : {allowed:false,verdict:"deny"};
      }
      if (evaluation.governedAutoAllow) {
        return {
          allowed: true,
          verdict: "allow",
          governedAutoAllow: true,
          ...(evaluation.governedVerifiedCwd ? { governedVerifiedCwd: evaluation.governedVerifiedCwd } : {}),
        };
      }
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
          : (evaluation.reason ?? "非交互式运行拒绝需要审批的操作。"),
      };
    }

    if (evaluation.verdict === "force_ask" || classifierRequiredApproval) {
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
        return {
          allowed: false,
          verdict: evaluation.verdict,
          reason: evaluation.verdict === "force_ask"
            ? "用户拒绝了此次高风险操作。"
            : (evaluation.reason ?? "用户拒绝了此次审批请求。"),
        };
      }

      // 审批返回后重新核查策略：若期间收紧为 deny 或进入计划只读模式，仍然拒绝
      const postCheck = evaluateBase(input);
      if (postCheck.verdict === "deny") {
        return { allowed: false, verdict: "deny", reason: postCheck.reason };
      }

      resetSoftRejectStreak(input);
      if (evaluation.verdict === "force_ask") {
        issueReceipt(tool.id, args, runId, origin?.toolCallId, input.ownerGeneration);
        return { allowed: true, verdict: "force_ask", receiptIssued: true };
      }
      return { allowed: true, verdict: "ask" };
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

    const postCheck = evaluateBase(input);
    if (postCheck.verdict === "deny") {
      return { allowed: false, verdict: "deny", reason: postCheck.reason };
    }
    resetSoftRejectStreak(input);
    return { allowed: true, verdict: "ask" };
  };

  const revalidate = (
    input: GovernanceToolInput & {
      approvalRequired: boolean;
      governedAutoAllow?: boolean;
      toolCallId?: string;
      runId?: string;
      phase?: "check" | "consume";
    },
  ): boolean => {
    const base = evaluateBase(input);
    if (base.verdict === "deny") return false;
    if (base.verdict === "force_ask") {
      return checkReceipt(input.tool.id, input.args, input.runId ?? input.toolContext?.runId,
        input.toolCallId ?? input.toolContext?.toolCallId, input.ownerGeneration, input.phase);
    }
    if (base.verdict === "ask") {
      if (input.approvalRequired) return true;
      return Boolean(input.governedAutoAllow && canGovernedAutoAllow(input, autoAllowSandboxPolicy).allowed);
    }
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
