import type { ToolCall } from "../../model/providers/types";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ApprovalOrigin } from "../../../shared/permission-approval";
import type { ToolCallResult, ToolExecutionOutcome } from "../../tooling/registry/tool-call-types";
import type { ToolObservation, AgentLoopEvent, AgentState } from "./types";
import type { BeginBuiltinAction } from "./lifecycle-hooks";
import { parseToolCallArgs, toolCallFingerprint, ToolCallArgumentsError, invalidToolCallArguments } from "./types";
import { isAgentLoopBuiltin, isInteractiveAgentLoopBuiltin, DELEGATE_AGENT_TOOL_ID,
  executeUpdateTodo, executeAskUser, executeDelegateAgent, executeConfirmUncertainEffect, CONFIRM_UNCERTAIN_EFFECT_TOOL_ID } from "./builtin-tools";
import { ENTER_PLAN_MODE_TOOL_ID, WRITE_PLAN_TOOL_ID, executeEnterPlanMode, executeWritePlan } from "./plan-tools";
import { executeReadToolResult, READ_TOOL_RESULT_TOOL_ID } from "./tool-output/read-tool-result";
import { resolveSideEffect } from "./side-effect-resolver";
import { extractFileChangesFromOutput } from "../../tooling/registry/tool-evidence";
import { findBlockingUncertainEffect, isNonWritingDesktopCall } from "./uncertain-effect-guard";
import { taskEffectKey } from "./task-effect-key";
import { ExecutionLedger } from "./execution-ledger";
import { executeToolDefinition } from "../../tooling/registry/tool-executor";
import type { ToolOutputStore } from "./tool-output/tool-output-store";
import { ToolOutputPersistenceError } from "./tool-output/file-tool-output-store";
import { getCurrentLevel } from "../../platform/permission/permission";
import { isPlanReadOnly } from "../tools/plan-mode";
import { classifyToolExecutionMode } from "./tool-call-scheduler";
import { isShellJobControlAuthorized } from "../tools/builtin-tools/shell-job-manager";
import { shellJobTool } from "../tools/builtin-tools/shell-job-tool";
import type { DelegationScope } from "./run-ports";
import { isAbortError, raceWithSignal } from "../../base/utils/abort-utils";
import type { LeafPermit } from "../../tooling/execution/execution-coordinator";
import { policyForTool } from "../../platform/permission/permission-policy";
import { createToolInvocationContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import { assertUnprotectedFileTargets } from "../tools/protected-file-targets";

export type TruncationConfig = { tailChars: number; headChars: number; thresholdChars: number };
export const DEFAULT_TRUNCATION: TruncationConfig = { thresholdChars: 30_000, headChars: 12_000, tailChars: 8_000 };
export const TOOL_RESULT_PRUNE_MARKER = "\n\n[... tool result middle pruned ...]\n\n";
export function truncateOutput(output: string, config: TruncationConfig, _toolCallId: string): {
  preview: string; truncated: boolean; fullOutputRef?: string;
} {
  const characters = Array.from(output);
  if (characters.length <= config.thresholdChars) return { preview: output, truncated: false };
  const excerpt = characters.slice(0, config.headChars).join("") + TOOL_RESULT_PRUNE_MARKER + characters.slice(-config.tailChars).join("");
  return { preview: excerpt, truncated: true, fullOutputRef: undefined };
}
export type ToolDispatchContext = {
  onExecutionStarted?: () => void;
  allowPreToolUse?: () => boolean;
  delegationScope?: DelegationScope;
  allowedBuiltinToolIds?: ReadonlySet<string>;
  agentExecutor?: import("./types").AgentLoopInput["agentExecutor"];
  executionLedger?: ExecutionLedger;
  deferOutputPersistence?: boolean;
  trackTaskContinuation?: boolean;
  toolOutputStore?: ToolOutputStore;
  truncation?: TruncationConfig;
  toolContext?: import("../../tooling/registry/tool-context").ToolContext;
  checkPermission?: (toolId: string, args: Record<string, unknown>, signal?: AbortSignal, origin?: ApprovalOrigin) => Promise<boolean>;
  includeInteractiveTools?: boolean;
  requestUserClarification?: (card: unknown) => Promise<unknown>;
  onEvent?: (event: AgentLoopEvent) => void;
  tools: ToolDefinition[];
  state: AgentState;
};
export type ToolDispatchResult = ToolObservation & { rawResult?: ToolCallResult; shellEffectKey?: string };
function cancelledBeforeDispatch(call: ToolCall): ToolDispatchResult {
  return { outcome: "not_executed", category: "runtime_safety", tool: call.name, message: "aborted_before_dispatch" };
}
function deniedByPreToolUse(call: ToolCall): ToolDispatchResult {
  return { outcome: "not_executed", category: "permission_denied", tool: call.name,
    message: "当前运行规则不允许使用该工具", retryDecision: "no_retry" };
}

function toolPolicyTarget(tool: ToolDefinition) {
  return { risk: tool.risk, risks: tool.risks, isPlugin: Boolean(tool.pluginMeta) };
}
function isComputerUseTool(toolId: string): boolean {
  return toolId === "computer_use" || toolId.startsWith("computer_use_");
}
function revalidateToolPermission(ctx: ToolDispatchContext, tool: ToolDefinition, args: Record<string, unknown>, approvalRequired: boolean): boolean {
  if (ctx.toolContext?.revalidateToolPermission) return ctx.toolContext.revalidateToolPermission(tool.id, args, approvalRequired);
  const risk = tool.risk ?? "safe";
  const target = toolPolicyTarget(tool);
  if (ctx.toolContext?.conversationId && isPlanReadOnly(ctx.toolContext.conversationId)
    && (risk === "shell" || policyForTool("read-only", target) !== "allow")) return false;
  const strict = ctx.toolContext?.strictWorkspacePolicy;
  if (strict) {
    if (!strict.allowedToolIds.has(tool.id)) return false;
    const level = getCurrentLevel();
    if (policyForTool(level, target) === "deny" || policyForTool(ctx.toolContext?.fileAccessLevel ?? level, target) === "deny") return false;
    return strict.isGrantActive();
  }
  if (ctx.toolContext?.permissionMode === "allow_all" && !isComputerUseTool(tool.id)) return true;
  if (!ctx.checkPermission) return true;
  const level = getCurrentLevel();
  const decisions = [policyForTool(level, target), policyForTool(ctx.toolContext?.fileAccessLevel ?? level, target)];
  return !decisions.includes("deny") && (!decisions.includes("ask") || approvalRequired);
}
export async function dispatchToolCall(call: ToolCall, ctx: ToolDispatchContext): Promise<ToolDispatchResult> {
  if (ctx.toolContext?.signal?.aborted) return cancelledBeforeDispatch(call);
  let parsed: Record<string, unknown>;
  try { parsed = parseToolCallArgs(call); }
  catch (cause) {
    if (!(cause instanceof ToolCallArgumentsError)) throw cause;
    return invalidToolCallArguments(call);
  }
  if (isAgentLoopBuiltin(call.name)) {
    if (ctx.allowedBuiltinToolIds && !ctx.allowedBuiltinToolIds.has(call.name)) return {
      outcome: "not_executed", category: "runtime_safety", tool: call.name, message: "当前运行未授权该控制工具",
    };
    if (ctx.includeInteractiveTools === false && isInteractiveAgentLoopBuiltin(call.name)) return {
      outcome: "failure", category: "not_found", tool: call.name, message: "当前渠道不支持交互式工具",
    };
    const owner = ctx.toolContext?.execution;
    const invoke = async (): Promise<ToolDispatchResult> => {
      if (ctx.toolContext?.signal?.aborted) return cancelledBeforeDispatch(call);
      return executeAgentLoopBuiltin(call, ctx, () => {
        if (ctx.toolContext?.signal?.aborted) return cancelledBeforeDispatch(call);
        if (ctx.allowPreToolUse?.() === false) return deniedByPreToolUse(call);
        ctx.onExecutionStarted?.();
        // Interactive built-ins use the tool round's user-wait clock and event.
        if (!isInteractiveAgentLoopBuiltin(call.name)) {
          ctx.onEvent?.({ type: "tool_start", toolCallId: call.id, toolName: call.name, args: parsed });
        }
        return undefined;
      });
    };
    const observed = owner && call.name !== DELEGATE_AGENT_TOOL_ID && !isInteractiveAgentLoopBuiltin(call.name)
      ? await owner.coordinator.runLeaf({ ...owner.scope, toolCallId: call.id },
        classifyToolExecutionMode(call, ctx.tools) === "parallel" ? "shared" : "exclusive", ctx.toolContext?.signal, invoke)
      : await invoke();
    return ctx.deferOutputPersistence ? observed : persistToolDispatchResult(call, observed, ctx);
  }
  const definition = ctx.tools.find((entry) => entry.id === call.name);
  const identity = toolCallFingerprint(call.name, parsed);
  const prior = ctx.state.priorCompletedEffectKeys;
  if (call.name !== "run_shell" && prior?.includes(taskEffectKey(call.name, parsed))) {
    return { outcome: "not_executed", category: "runtime_safety", tool: call.name, retryDecision: "no_retry",
      message: "这项操作已在同一任务的前次执行中完成；请从尚未完成的步骤继续，不要重复执行。" };
  }
  // A stranded Shell may have changed anything in its permitted workspace. Keep later Shell
  // commands on hold until the user resolves the uncertainty; structured reads and job status remain available.
  const strandedShell = prior !== undefined && call.name === "run_shell"
    ? ctx.state.uncertainEffects.find(entry => entry.toolName === "run_shell") : undefined;
  if (strandedShell) return { outcome: "not_executed", category: "runtime_safety", tool: call.name, retryDecision: "no_retry",
    message: `上一条 Shell 的结果不明（${strandedShell.id}）。先用只读的文件检查或后台任务状态查证；如需继续执行命令，先请用户确认，且不能沿用旧审批。` };
  // snapshotId changes even for an otherwise identical physical write.
  const uncertain = call.name === "computer_use_desktop"
    ? !isNonWritingDesktopCall(call.name, parsed) && ctx.state.uncertainEffects.find(entry => entry.toolName === call.name)
    : findBlockingUncertainEffect(ctx.state, identity, call.name);
  if (uncertain) return { outcome: "not_executed", category: "runtime_safety", tool: call.name,
    message: call.name === "computer_use_desktop"
      ? `桌面操作结果未确认（${uncertain.id}），可先 observe 核对；继续写入前必须通过 confirm_uncertain_effect 获得明确同意。`
      : `该副作用已有一次未确认结果（${uncertain?.id ?? "unknown"}），在 reconcile 或 ask 用户前不能重复执行` };
  if (!definition) return { outcome: "failure", category: "not_found", tool: call.name, message: `工具 "${call.name}" 未注册` };
  const unknownJob = ctx.trackTaskContinuation && ctx.state.uncertainEffects.find(entry => entry.backgroundJobId !== undefined);
  if (unknownJob && resolveSideEffect(definition, parsed) !== "read_only") {
    return { outcome: "not_executed", category: "runtime_safety", tool: call.name, retryDecision: "no_retry",
      message: `原后台任务的状态待确认（${unknownJob.id}）。先查询相关结果或询问用户，不要开始后续写入。` };
  }
  if (definition.validateArgs) {
    const checked = definition.validateArgs(parsed);
    if (!checked.valid) {
      const detail = `ERR_INVALID_ARGUMENT: ${checked.message}`;
      return {
        outcome: "not_executed",
        category: "invalid_arguments",
        tool: call.name,
        message: detail,
        rawResult: {
          toolId: definition.id,
          args: parsed,
          status: "failed",
          output: detail,
          errorCode: "ERR_INVALID_ARGUMENT",
          category: "invalid_arguments",
          effectState: "not_applied",
          toolExecuted: false,
        },
      };
    }
  }
  const protectedTargetDenial = (): ToolCallResult | undefined => {
    if (!definition.fileTargets) return undefined;
    try {
      assertUnprotectedFileTargets(definition.fileTargets(parsed, ctx.toolContext));
    } catch (error) {
      if (!(error instanceof ToolExecutionError) || error.code !== "E_PROTECTED_TARGET") throw error;
      return { toolId: definition.id, args: parsed, status: "failed", output: error.message,
        category: error.category, errorCode: error.code, effectState: "not_applied", toolExecuted: false };
    }
  };
  const beforeApproval = protectedTargetDenial();
  if (beforeApproval) return { outcome: "not_executed", tool: call.name, category: "permission_denied",
    message: beforeApproval.output, retryDecision: "no_retry", rawResult: beforeApproval };
  if (ctx.allowPreToolUse?.() === false) return deniedByPreToolUse(call);
  let approvalRequired = false;
  if (ctx.checkPermission) {
    const level = getCurrentLevel();
    const target = toolPolicyTarget(definition);
    approvalRequired = (ctx.toolContext?.permissionMode !== "allow_all" || isComputerUseTool(definition.id))
      && (isComputerUseTool(definition.id) || policyForTool(level, target) === "ask" || policyForTool(ctx.toolContext?.fileAccessLevel ?? level, target) === "ask");
    let permitted: boolean;
    try {
      const signal = ctx.toolContext?.signal;
      const answer = signal ? ctx.checkPermission(definition.id, parsed, signal) : ctx.checkPermission(definition.id, parsed);
      permitted = await raceWithSignal(answer, signal);
    } catch (cause) {
      if (isAbortError(cause) || ctx.toolContext?.signal?.aborted) return cancelledBeforeDispatch(call);
      throw cause;
    }
    if (!permitted) return { outcome: "failure", category: "permission_denied", tool: call.name, message: `工具 "${definition.id}" 被权限系统拒绝` };
  }
  if (ctx.toolContext?.signal?.aborted) return cancelledBeforeDispatch(call);
  let executed: ToolCallResult;
  let shellEffectKey: string | undefined;
  const targets = parsed.path !== undefined ? [String(parsed.path)] : parsed.file !== undefined ? [String(parsed.file)]
    : parsed.url !== undefined ? [String(parsed.url)] : [];
  const owner = ctx.toolContext?.execution;
  const scope = owner ? { ...owner.scope, toolCallId: call.id } : undefined;
  const denied = (): ToolCallResult => ({ toolId: definition.id, args: parsed, status: "failed",
    output: `工具 "${definition.id}" 当前策略不再允许执行`, category: "permission_denied", errorCode: "E_PERMISSION_CHANGED", effectState: "not_applied" });
  const invoke = async (permit?: LeafPermit): Promise<ToolExecutionOutcome> => {
    if (ctx.toolContext?.signal?.aborted) return { status: "failed", output: "aborted_before_dispatch", category: "runtime_safety", effectState: "not_applied" };
    const beforeExecution = protectedTargetDenial();
    if (beforeExecution) return beforeExecution;
    if (!revalidateToolPermission(ctx, definition, parsed, approvalRequired)) return denied();
    const context = ctx.toolContext ? createToolInvocationContext(ctx.toolContext, {
      ...(owner && scope ? { execution: { coordinator: owner.coordinator, scope, ...(permit ? { permit } : {}) } } : {}),
      toolCallId: call.id,
      ...(definition.id === "run_shell" && !definition.pluginMeta && (ctx.trackTaskContinuation || prior !== undefined)
        ? { guardShellTaskEffect: effect => {
          const key = taskEffectKey("run_shell", effect);
          if (prior?.includes(key)) throw new ToolExecutionError("E_TASK_EFFECT_ALREADY_COMPLETED",
            "此命令在同一任务中已执行或已发起，不能自动重跑；后台命令请先查询原 jobId。", "runtime_safety", false, "not_applied", false);
          shellEffectKey = key;
        } } : {}),
      authorizedToolCall: ctx.checkPermission ? { toolId: definition.id, args: parsed, approvalRequired } : undefined,
    }) : undefined;
    ctx.onExecutionStarted?.();
    ctx.onEvent?.({ type: "tool_start", toolCallId: call.id, toolName: call.name, args: parsed, displayName: definition.name });
    return executeToolDefinition(definition, parsed, context);
  };
  const coordinate = (): Promise<ToolExecutionOutcome> => {
    if (!owner || !scope) return invoke();
    const job = typeof parsed.job_id === "string" ? parsed.job_id.trim() : "";
    const ownedControl = !ctx.toolContext?.strictWorkspacePolicy
      && definition === shellJobTool && (parsed.action === undefined || parsed.action === "status" || parsed.action === "stop")
      && isShellJobControlAuthorized(job, scope);
    if (ownedControl) return invoke();
    return owner.coordinator.runLeaf(scope, classifyToolExecutionMode(call, ctx.tools) === "parallel" ? "shared" : "exclusive", ctx.toolContext?.signal, invoke);
  };
  if (ctx.executionLedger) {
    const cached = await ctx.executionLedger.execute({ logicalInvocationId: `${ctx.toolContext?.runId ?? "unknown"}:${call.id}`,
      capability: definition.id, targetRefs: targets, args: parsed }, coordinate);
    executed = { toolId: definition.id, args: parsed, ...cached.outcome, ...(cached.cached ? { deduplicated: true } : {}) };
  } else executed = { toolId: definition.id, args: parsed, ...await coordinate() };
  const limits = ctx.truncation ?? DEFAULT_TRUNCATION;
  const strictNoReplay = Boolean(ctx.toolContext?.strictWorkspacePolicy);
  const baseEffect = resolveSideEffect(definition, parsed);
  const effect = strictNoReplay && baseEffect === "idempotent_mutation" ? "non_idempotent_side_effect" : baseEffect;
  const projected = truncateOutput(executed.output, limits, call.id);
  const outcome: ToolObservation["outcome"] = executed.status === "succeeded" ? "success"
    : executed.toolExecuted === false ? "not_executed"
    : executed.effectState === "unknown" && (strictNoReplay || effect === "non_idempotent_side_effect") ? "unknown" : "failure";
  if (outcome === "unknown") {
    const effectId = `${ctx.toolContext?.runId ?? "unknown-run"}:${call.id}`;
    if (!ctx.state.uncertainEffects.some((entry) => entry.id === effectId)) ctx.state.uncertainEffects.push({
      id: effectId, toolCallId: call.id, fingerprint: identity, toolName: call.name, message: "副作用已发起，但 Runtime 无法确认是否生效",
    });
  }
  const observed: ToolDispatchResult = {
    outcome, category: executed.category, toolSideEffect: effect, retryDecision: strictNoReplay ? "no_retry" : (executed.retryable ? "retry" : "no_retry"), tool: call.name,
    target: (parsed.path as string | undefined) ?? (parsed.command as string | undefined) ?? (parsed.query as string | undefined),
    message: projected.preview, output: executed.output, truncated: projected.truncated, preview: projected.preview, rawResult: executed,
    ...(shellEffectKey ? { shellEffectKey } : {}),
  };
  const durable = ctx.deferOutputPersistence ? observed : await persistToolDispatchResult(call, observed, ctx);
  if (!ctx.deferOutputPersistence) ctx.onEvent?.({ type: "tool_end", toolCallId: call.id,
    outcome: executed.status === "succeeded" ? "success" : "failure", preview: projected.preview.slice(0, 200), changes: extractFileChangesFromOutput(executed.output) });
  return durable;
}
function shouldPersistResult(call: ToolCall, result: ToolDispatchResult): result is ToolDispatchResult & {
  output: string; outcome: "success" | "failure" | "unknown";
} {
  return (call.name === DELEGATE_AGENT_TOOL_ID || !isAgentLoopBuiltin(call.name)) && result.output !== undefined
    && (result.outcome === "success" || result.outcome === "failure" || result.outcome === "unknown");
}
export async function persistToolDispatchResult(call: ToolCall, result: ToolDispatchResult, ctx: ToolDispatchContext): Promise<ToolDispatchResult> {
  if (!shouldPersistResult(call, result) || !ctx.toolOutputStore || result.toolOutputRef) return result;
  const conversation = ctx.toolContext?.conversationId;
  const run = ctx.toolContext?.runId;
  if (!conversation || !run) throw new ToolOutputPersistenceError("工具结果保存缺少会话或运行标识");
  const content = result.output;
  if (content === undefined) return result;
  const projected = result.preview !== undefined && result.truncated !== undefined
    ? { preview: result.preview, truncated: result.truncated } : truncateOutput(content, ctx.truncation ?? DEFAULT_TRUNCATION, call.id);
  const saved = await ctx.toolOutputStore.put({ conversationId: conversation, ownerSessionId: ctx.toolContext?.ownerSessionId,
    runId: run, toolCallId: call.id, toolName: call.name, outcome: result.outcome, output: content, truncatedForModel: projected.truncated });
  return { ...result, preview: projected.preview, truncated: projected.truncated, fullOutputRef: saved.resultRef, toolOutputRef: saved };
}
async function executeAgentLoopBuiltin(call: ToolCall, ctx: ToolDispatchContext, beginAction: BeginBuiltinAction): Promise<ToolDispatchResult> {
  if (call.name === "update_todo") return executeUpdateTodo(call, ctx.state, ctx.onEvent, beginAction);
  if (call.name === "ask_user") return executeAskUser(call, ctx.requestUserClarification, ctx.onEvent, beginAction);
  if (call.name === CONFIRM_UNCERTAIN_EFFECT_TOOL_ID) return executeConfirmUncertainEffect(call, ctx.state, ctx.requestUserClarification, ctx.toolContext?.signal, beginAction);
  if (ctx.toolContext?.mode === "chat" && (call.name === ENTER_PLAN_MODE_TOOL_ID || call.name === WRITE_PLAN_TOOL_ID)) {
    return { outcome: "failure", category: "runtime_safety", tool: call.name, message: "Chat 模式不支持计划工具" };
  }
  if (call.name === ENTER_PLAN_MODE_TOOL_ID) return executeEnterPlanMode(call, ctx.toolContext, ctx.onEvent, beginAction);
  if (call.name === WRITE_PLAN_TOOL_ID) return executeWritePlan(call, ctx.toolContext, ctx.onEvent, beginAction);
  if (call.name === DELEGATE_AGENT_TOOL_ID) return executeDelegateAgent(call, ctx.agentExecutor, ctx.delegationScope, beginAction);
  if (call.name === READ_TOOL_RESULT_TOOL_ID) return executeReadToolResult(call, ctx.toolOutputStore, ctx.toolContext, beginAction);
  return { outcome: "failure", category: "not_found", tool: call.name, message: `未知的运行循环内置工具: ${call.name}` };
}
