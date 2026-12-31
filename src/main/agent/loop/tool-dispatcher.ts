import { observeRetrieval, bindHistoricalReadProof, carryHistoricalReadProof, historicalReadOutputDigest } from "./observe-retrieval";
import { isLocalRetrievalId, isOrdinaryWorkspaceReadId } from "../../tooling/registry/local-retrieval-ids";
import type { ToolCall } from "../../model/providers/types";
import { toolRegistry, type ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ApprovalOrigin } from "../../../shared/permission-approval";
import type { ToolCallResult, ToolExecutionOutcome } from "../../tooling/registry/tool-call-types";
import type { ToolObservation, ToolPermissionDecision, AgentLoopEvent, AgentState } from "./types";
import type { BeginBuiltinAction } from "./lifecycle-hooks";
import { parseToolCallArgs, toolCallFingerprint, ToolCallArgumentsError, invalidToolCallArguments } from "./types";
import { isAgentLoopBuiltin, isInteractiveAgentLoopBuiltin, DELEGATE_AGENT_TOOL_ID,
  executeUpdateTodo, executeAskUser, executeDelegateAgent, executeConfirmUncertainEffect, CONFIRM_UNCERTAIN_EFFECT_TOOL_ID } from "./builtin-tools";
import { ENTER_PLAN_MODE_TOOL_ID, WRITE_PLAN_TOOL_ID, executeEnterPlanMode, executeWritePlan } from "./plan-tools";
import { canReadArtifacts, executeLoadArtifact, LOAD_ARTIFACT_TOOL_ID, type ArtifactTurnWindow, type ArtifactToolObservation } from "./tool-output/load-artifact";
import { executeReadToolResult, READ_TOOL_RESULT_TOOL_ID } from "./tool-output/read-tool-result";
import { resolveSideEffect } from "./side-effect-resolver";
import { extractFileChangesFromOutput } from "../../tooling/registry/tool-evidence";
import { digestInvocation } from "./external-recovery-identity";
import { findBlockingUncertainEffect, isNonWritingDesktopCall } from "./uncertain-effect-guard";
import { externalArgumentError } from "../../tooling/registry/external-argument-error";
import { isExternalDefinition, externalDefinitionPresent, externalOwnerGeneration } from "../../tooling/registry/disclosure-catalog";
import { ExecutionLedger } from "./execution-ledger";
import { executeToolDefinition } from "../../tooling/registry/tool-executor";
import type { ToolOutputStore } from "./tool-output/tool-output-store";
import { ToolOutputPersistenceError } from "./tool-output/file-tool-output-store";
import { getCurrentLevel } from "../../platform/permission/permission";
import { isPlanReadOnly } from "../tools/plan-mode";
import { classifyToolExecutionMode } from "./tool-call-scheduler";
import { isShellJobControlAuthorized } from "../tools/builtin-tools/shell-job-manager";
import { shellJobTool } from "../tools/builtin-tools/shell-job-tool";
import { runShellTool } from "../tools/builtin-tools/run-shell-tool";
import { beginTaskEffectCapture, bindTaskEffectProof, carryTaskEffectProof, taskEffectKey, type TaskEffectCapture } from "./task-effect-key";
import { workCodeBackgroundEffectId } from "./run-recovery";
import type { DelegationCapability, DelegationScope } from "./run-ports";
import { isAbortError, raceWithSignal } from "../../base/utils/abort-utils";
import type { LeafPermit } from "../../tooling/execution/execution-coordinator";
import { policyForTool } from "../../platform/permission/permission-policy";
import { beginLocalRetrievalCall, createToolInvocationContext, delegatedFileReadFor, type ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import { ContextError } from "../../model/context/context-contracts";
import { assertUnprotectedFileTargets } from "../tools/protected-file-targets";
import { evaluateToolDispatchGovernance } from "../governance/governance-engine";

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
  delegationCapabilities?: readonly DelegationCapability[];
  allowedBuiltinToolIds?: ReadonlySet<string>;
  agentExecutor?: import("./types").AgentLoopInput["agentExecutor"];
  executionLedger?: ExecutionLedger;
  deferOutputPersistence?: boolean;
  trackTaskContinuation?: boolean;
  toolOutputStore?: ToolOutputStore;
  artifactWindow?: ArtifactTurnWindow;
  truncation?: TruncationConfig;
  toolContext?: import("../../tooling/registry/tool-context").ToolContext;
  isExternalAdmitted?: (tool:ToolDefinition)=>boolean;
  externalSchemaRef?: string;
  checkPermission?: (toolId: string, args: Record<string, unknown>, signal?: AbortSignal, origin?: ApprovalOrigin) => Promise<ToolPermissionDecision>;
  includeInteractiveTools?: boolean;
  requestUserClarification?: (card: unknown) => Promise<unknown>;
  onEvent?: (event: AgentLoopEvent) => void;
  tools: ToolDefinition[];
  state: AgentState;
};
export type ToolDispatchResult = ArtifactToolObservation & { rawResult?: ToolCallResult; artifactRef?: string; retrievalCurrent?:()=>boolean };

// Only the pre-execution permission branch below can issue this process-local witness.
// Receipt text, plugin output, cached observations and copied results cannot mint one.
type DenialOrigin = {session:string; runId:string; name:string; call:string; args:string; lease:object};
const refusedBeforeExecution = new WeakMap<ToolDispatchResult,DenialOrigin>();
export function retrievalDenialOrigin(result:ToolDispatchResult):Readonly<DenialOrigin>|undefined {
  return refusedBeforeExecution.get(result);
}
const retrievalLedgerProofs=new WeakMap<ExecutionLedger,Map<string,{owner:NonNullable<ToolContext["localRetrieval"]>;current:()=>boolean}>>();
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
function revokedLocalAttachment(error: unknown, ctx: ToolDispatchContext, definition:ToolDefinition): boolean {
  return error instanceof ContextError && error.code==="MEMORY_ATTACHMENT_DENIED" && !!ctx.toolContext?.localRetrieval &&
    isLocalRetrievalId(definition.id) && !isExternalDefinition(definition);
}
function revalidateToolPermission(
  ctx: ToolDispatchContext,
  tool: ToolDefinition,
  args: Record<string, unknown>,
  approvalRequired: boolean,
  governedAutoAllow = false,
  revalidation?: { toolCallId: string; phase: "check" | "consume" },
): boolean {
  const retrieval=ctx.toolContext?.localRetrieval;
  if(retrieval && isLocalRetrievalId(tool.id)){
    if(!retrieval.current(tool.id))return false;
    if((tool.id==="read_file"||tool.id==="list_dir")&&typeof args.path==="string"&&!retrieval.assertCandidate(tool.id,args.path))return false;
  }
  if(isExternalDefinition(tool) && ctx.isExternalAdmitted?.(tool)===false)return false;
  if (isExternalDefinition(tool) && !externalDefinitionPresent(tool)) return false;
  if (ctx.toolContext?.revalidateToolPermission) return ctx.toolContext.revalidateToolPermission(tool.id, args, approvalRequired, governedAutoAllow, revalidation);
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
  const evaluation = evaluateToolDispatchGovernance({ tool, args, toolContext: ctx.toolContext });
  if (evaluation.errorCode === "E_PROTECTED_TARGET" || evaluation.errorCode === "E_PLAN_READ_ONLY" || evaluation.errorCode === "E_SHELL_REJECTED") {
    return false;
  }
  if (!ctx.checkPermission) return true;
  if (evaluation.verdict === "deny") return false;
  if (evaluation.verdict === "force_ask") return approvalRequired;
  if (evaluation.verdict === "ask") return approvalRequired || governedAutoAllow;
  return true;
}
export async function dispatchToolCall(call: ToolCall, ctx: ToolDispatchContext): Promise<ToolDispatchResult> {
  if (ctx.toolContext?.signal?.aborted) return cancelledBeforeDispatch(call);
  const childRead=isOrdinaryWorkspaceReadId(call.name)?delegatedFileReadFor(ctx.toolContext):undefined;
  if(childRead&&ctx.toolContext)ctx={...ctx,toolContext:{...ctx.toolContext,localRetrieval:childRead,workspaceSearchOnly:true}};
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
  const taskContext=ctx.toolContext;
  const taskTracking=ctx.trackTaskContinuation===true&&taskContext?.caller==="firefly"&&!!taskContext.runId&&!!taskContext.conversationId&&
    (taskContext.mode==="work"||taskContext.mode==="code")&&!taskContext.strictWorkspacePolicy&&!taskContext.codeWritePilot&&!!ctx.checkPermission;
  const prior=taskTracking?ctx.state.priorCompletedEffectKeys:undefined;
  const jobId=typeof parsed.job_id==="string"?parsed.job_id.trim():"";
  const actualJobControl=definition?.execute===shellJobTool.execute&&call.name==="shell_job"&&ctx.state.pendingShellJobIds?.includes(jobId)&&
    (parsed.action===undefined||parsed.action==="status"||parsed.action==="stop");
  const pendingJob=taskTracking&&ctx.state.uncertainEffects.some(e=>ctx.state.pendingShellJobIds?.some(id=>e.id===workCodeBackgroundEffectId(id)));
  const blocked=(message:string):ToolDispatchResult=>({outcome:"not_executed",category:"runtime_safety",tool:call.name,message,retryDecision:"no_retry"});
  if(taskTracking&&definition&&resolveSideEffect(definition,parsed)!=="read_only"){
    if(call.name!=="run_shell"&&call.name!=="computer_use_desktop"&&prior?.includes(taskEffectKey(definition.id,parsed)))
      return blocked("该项操作已在同一任务的前次执行中完成；继续尚未完成的步骤。");
    if(pendingJob&&!actualJobControl)return blocked("原后台任务结果待确认；先查询实际状态，不要自动重新开始或执行后续写入。");
    if(prior&&call.name==="run_shell"&&ctx.state.uncertainEffects.some(e=>e.toolName==="run_shell"))
      return blocked("原 Shell 的实际结果不明；请先通过结构化只读工具核对，不能自动重新执行命令。");
  }
  const actualJobStatus=definition?.execute===shellJobTool.execute&&call.name==="shell_job"&&(parsed.action===undefined||parsed.action==="status");
  const guardState=taskTracking&&(actualJobControl||actualJobStatus)?{...ctx.state,
    uncertainEffects:ctx.state.uncertainEffects.filter(e=>e.id!==workCodeBackgroundEffectId(jobId)&&!(actualJobStatus&&e.toolName==="shell_job"))}:ctx.state;
  // snapshotId changes even for an otherwise identical physical write.
  const uncertain = call.name === "computer_use_desktop"
    ? !isNonWritingDesktopCall(call.name, parsed) && ctx.state.uncertainEffects.find(entry => entry.toolName === call.name)
    : findBlockingUncertainEffect(guardState, identity, call.name, Boolean(definition && isExternalDefinition(definition) && resolveSideEffect(definition,parsed)!=="read_only"));
  if (uncertain) return { outcome: "not_executed", category: "runtime_safety", tool: call.name,
    message: call.name === "computer_use_desktop"
      ? `桌面操作结果未确认（${uncertain.id}），可先 observe 核对；继续写入前必须通过 confirm_uncertain_effect 获得明确同意。`
      : `该副作用已有一次未确认结果（${uncertain?.id ?? "unknown"}），在 reconcile 或 ask 用户前不能重复执行` };
  if (!definition) return { outcome: "failure", category: "not_found", tool: call.name, message: `工具 "${call.name}" 未注册` };
  if (isExternalDefinition(definition) && ctx.isExternalAdmitted?.(definition)===false)return {outcome:"not_executed",category:"permission_denied",tool:call.name,message:"External tool is outside the current scope.",retryDecision:"no_retry"};
  if (isExternalDefinition(definition) && !externalDefinitionPresent(definition))
    return {outcome:"not_executed",category:"permission_denied",tool:call.name,message:"External tool is no longer available.",retryDecision:"no_retry"};
  if (definition.validateArgs) {
    const checked = definition.validateArgs(parsed);
    if (!checked.valid) {
      const external = isExternalDefinition(definition);
      const detail = external ? JSON.stringify(externalArgumentError(definition,ctx.externalSchemaRef,checked)) : `ERR_INVALID_ARGUMENT: ${checked.message}`;
      return {
        outcome: "not_executed",
        category: "invalid_arguments",
        tool: call.name,
        message: detail,
        ...(external ? {output:detail,retryDecision:"no_retry" as const}:{}),
        rawResult: {
          toolId: definition.id,
          args: external ? {} : parsed,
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
  if (isExternalDefinition(definition) && !ctx.checkPermission) return {outcome:"not_executed",category:"permission_denied",tool:call.name,message:"No authorization service is available for this external call.",retryDecision:"no_retry"};
  const attachmentDenial = (): ToolCallResult => ({ toolId:definition.id,args:parsed,status:"failed",
    output:"附件授权已失效，请重新选择附件后再执行。",category:"permission_denied",errorCode:"MEMORY_ATTACHMENT_DENIED",effectState:"not_applied",toolExecuted:false });
  const originalLocalOwner=!isExternalDefinition(definition)&&isLocalRetrievalId(definition.id)?ctx.toolContext?.localRetrieval:undefined;
  const localOwner=originalLocalOwner?beginLocalRetrievalCall(originalLocalOwner,definition.id,call.id,parsed):undefined;
  if(originalLocalOwner&&!localOwner)return {outcome:"not_executed",category:"permission_denied",tool:call.name,message:"本次检索记录已达上限，请开启新的运行。",retryDecision:"no_retry"};
  const protectedTargetDenial = (): ToolCallResult | undefined => {
    if (!definition.fileTargets) return undefined;
    try {
      assertUnprotectedFileTargets(definition.fileTargets(parsed, ctx.toolContext));
    } catch (error) {
      if (revokedLocalAttachment(error,ctx,definition))return attachmentDenial();
      if (!(error instanceof ToolExecutionError) || error.code !== "E_PROTECTED_TARGET") throw error;
      return { toolId: definition.id, args: parsed, status: "failed", output: error.message,
        category: error.category, errorCode: error.code, effectState: "not_applied", toolExecuted: false };
    }
  };
  const beforeApproval = protectedTargetDenial();
  if (beforeApproval) return { outcome: "not_executed", tool: call.name, category: "permission_denied",
    message: beforeApproval.output, retryDecision: "no_retry", rawResult: beforeApproval };
  if (ctx.allowPreToolUse?.() === false) return deniedByPreToolUse(call);
  const governance = evaluateToolDispatchGovernance({ tool: definition, args: parsed, toolContext: ctx.toolContext });
  if (governance.verdict === "deny" && governance.reason === "retired_host_tool")
    return {outcome:"not_executed",category:"permission_denied",tool:call.name,message:"This host tool is retired.",retryDecision:"no_retry"};
  if (governance.errorCode === "E_SHELL_REJECTED" || (!ctx.checkPermission && governance.errorCode === "E_PLAN_READ_ONLY")) {
    return {
      outcome: "not_executed",
      tool: call.name,
      category: "permission_denied",
      message: governance.reason ?? `工具 "${definition.id}" 被 L7 治理引擎拒绝`,
      retryDecision: "no_retry",
    };
  }
  let approvalRequired = false;
  let governedAutoAllow = false;
  let governedVerifiedCwd: string | undefined;
  let ownerWorkspaceWrite:((files:readonly string[])=>boolean)|undefined;
  if (ctx.checkPermission) {
    if (!ctx.toolContext?.strictWorkspacePolicy && governance.verdict === "deny") {
      return { outcome: "failure", category: "permission_denied", tool: call.name, message: governance.reason ?? `工具 "${definition.id}" 被权限系统拒绝` };
    }
    approvalRequired = governance.verdict === "force_ask" || governance.verdict === "ask";
    let permissionResult: ToolPermissionDecision;
    try {
      const signal = ctx.toolContext?.signal;
      const answer = signal ? ctx.checkPermission(definition.id, parsed, signal) : ctx.checkPermission(definition.id, parsed);
      permissionResult = await raceWithSignal(answer, signal);
    } catch (cause) {
      if (isAbortError(cause) || ctx.toolContext?.signal?.aborted) return cancelledBeforeDispatch(call);
      throw cause;
    }
    const refused = (result:ToolDispatchResult):ToolDispatchResult => {
      const scope=ctx.toolContext;
      if(originalLocalOwner && scope?.conversationId && scope.runId && !scope.signal?.aborted)
        refusedBeforeExecution.set(result,{session:scope.conversationId,runId:scope.runId,
          name:definition.id,call:call.id,args:call.arguments,lease:originalLocalOwner});
      return result;
    };
    if (typeof permissionResult === "boolean") {
      if (!permissionResult) return refused({ outcome: "failure", category: "permission_denied", tool: call.name, message: `工具 "${definition.id}" 被权限系统拒绝` });
    } else if (permissionResult.softReject === true) {
      return refused({
        outcome: "not_executed",
        category: "permission_denied",
        tool: call.name,
        message: permissionResult.rejectContent ?? "工具调用被软拒绝，请调整参数后重试",
        rejectContent: permissionResult.rejectContent,
        softRejected: true,
        retryDecision: "no_retry",
      });
    } else if (!permissionResult.allowed) {
      return refused({ outcome: "failure", category: "permission_denied", tool: call.name, message: `工具 "${definition.id}" 被权限系统拒绝` });
    } else if (permissionResult.ownerWorkspaceWrite) {
      ownerWorkspaceWrite=permissionResult.ownerWorkspaceWrite;
      approvalRequired=false;
    } else if ((definition.id==="read_file"||definition.id==="list_dir"||governance.ownerWorkspaceWrite)&&permissionResult.approvalRequired===true) {
      approvalRequired=true;
    } else if (permissionResult.governedAutoAllow === true) {
      // 自动放行与人工审批严格分离：清除 approvalRequired，确保 revalidate 必须在执行前重新核验沙箱与工作区授权
      approvalRequired = false;
      governedAutoAllow = true;
      governedVerifiedCwd = permissionResult.governedVerifiedCwd;
    }
  }
  if (ctx.toolContext?.signal?.aborted) return cancelledBeforeDispatch(call);
  let executed: ToolCallResult;
  const targets = parsed.path !== undefined ? [String(parsed.path)] : parsed.file !== undefined ? [String(parsed.file)]
    : parsed.url !== undefined ? [String(parsed.url)] : [];
  const owner = ctx.toolContext?.execution;
  const scope = owner ? { ...owner.scope, toolCallId: call.id } : undefined;
  const denied = (): ToolCallResult => ({ toolId: definition.id, args: parsed, status: "failed",
    output: `工具 "${definition.id}" 当前策略不再允许执行`, category: "permission_denied", errorCode: "E_PERMISSION_CHANGED", effectState: "not_applied" });
  const revalidationDenial = (phase: "check" | "consume" = "consume"): ToolCallResult | undefined => {
    try { return revalidateToolPermission(ctx,definition,parsed,approvalRequired,governedAutoAllow,{toolCallId:call.id,phase})?undefined:denied(); }
    catch(error){if(revokedLocalAttachment(error,ctx,definition))return attachmentDenial();throw error;}
  };
  // Only a real admitted Main builtin may return a prior read. Do not borrow a
  // scheduled permit, re-execute the tool, or consume a second approval at send.
  const registered=toolRegistry.getById(definition.id),execute=definition.execute,callContext=ctx.toolContext;
  const fileRead=definition.id==="read_file",risk=fileRead?"fs-read":"safe";
  // A one-call approval permits that already-read result, not a second execution. A permission-level change invalidates it.
  const readLevel=fileRead&&localOwner?getCurrentLevel():undefined;
  // The current dispatcher/runtime policy admitted this read under the
  // original host workspace. Its existing read-time authority independently
  // validates final disclosure; no manual approval or historical grant is made up.
  const ownerWorkspaceRead=fileRead&&governance.ownerWorkspaceRead===true;
  const admittedVerdict=(v:string)=>v==="allow"||fileRead&&v==="ask"&&(approvalRequired||ownerWorkspaceRead);
  const ordinaryPermission=localOwner&&(fileRead||definition.id==="search_text"||definition.id==="search_code"&&callContext?.mode==="code")&&registered&&registered.execute===execute&&!registered.isAvailable&&
    definition.risk===risk&&!definition.risks?.length&&definition.effectKind==="read"&&
    (callContext?.mode==="work"||callContext?.mode==="code")&&(!callContext.caller||callContext.caller==="firefly"||!!childRead)&&!!callContext.conversationId&&!!callContext.runId&&
    !callContext.strictWorkspacePolicy&&!callContext.codeWritePilot&&
    !!ctx.checkPermission&&admittedVerdict(governance.verdict)&&!governedAutoAllow
    ?()=>toolRegistry.getById(definition.id)===registered&&registered.execute===execute&&!registered.isAvailable&&registered.enabled===true&&registered.risk===risk&&
      !registered.risks?.length&&registered.effectKind==="read"&&
      (!fileRead||getCurrentLevel()===readLevel)&&
      admittedVerdict(policyForTool(getCurrentLevel(),toolPolicyTarget(registered)))&&
      admittedVerdict(policyForTool(callContext.fileAccessLevel??getCurrentLevel(),toolPolicyTarget(registered)))
    :undefined;
  const retrieval=localOwner?observeRetrieval(localOwner,definition.id,ctx.toolContext?.signal,ordinaryPermission):undefined;
  const logicalInvocationId=`${ctx.toolContext?.runId ?? "unknown"}:${call.id}`;
  let retrievalCurrent=retrieval?.current;
  let capturedTaskEffect:TaskEffectCapture|undefined;
  const invoke = async (permit?: LeafPermit): Promise<ToolExecutionOutcome> => {
    if (ctx.toolContext?.signal?.aborted) return { status: "failed", output: "aborted_before_dispatch", category: "runtime_safety", effectState: "not_applied" };
    const beforeExecution = protectedTargetDenial();
    if (beforeExecution) return beforeExecution;
    const afterApproval=revalidationDenial();
    if(afterApproval)return afterApproval;
    const context = ctx.toolContext ? createToolInvocationContext(ctx.toolContext, {
      ...(retrieval ? {localRetrieval:retrieval.access} : {}),
      ...(owner && scope ? { execution: { coordinator: owner.coordinator, scope, ...(permit ? { permit } : {}) } } : {}),
      toolCallId: call.id,
      authorizedToolCall: ctx.checkPermission
        ? {
          toolId: definition.id,
          args: parsed,
          approvalRequired,
          ...(ownerWorkspaceWrite?{ownerWorkspaceWrite}:{}),
          ...(governedAutoAllow ? { governedAutoAllow: true } : {}),
          ...(governedVerifiedCwd ? { governedVerifiedCwd } : {}),
        }
        : undefined,
    }) : undefined;
    // Capture only the actual admitted Main invocation; results cannot mint identities.
    const nativeShell=definition.id==="run_shell"&&definition.execute===runShellTool.execute;
    const nativeJob=definition.id==="shell_job"&&definition.execute===shellJobTool.execute;
    const actualDefinition=isExternalDefinition(definition)?externalDefinitionPresent(definition)&&ctx.isExternalAdmitted?.(definition)!==false:registered?.execute===definition.execute;
    if(taskTracking&&context&&(actualDefinition||nativeShell||nativeJob)&&definition.id!=="computer_use_desktop"&&
      (nativeShell||nativeJob||resolveSideEffect(definition,parsed)!=="read_only")){
      capturedTaskEffect=beginTaskEffectCapture(context,new Set(prior??[]));
      if(!nativeShell&&actualDefinition&&resolveSideEffect(definition,parsed)!=="read_only"&&definition.id!=="run_shell")
        capturedTaskEffect.effectKey=taskEffectKey(definition.id,parsed);
    }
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
  // A cached success can contain output. Recheck the live target before looking it up, not just when executing.
  const external=isExternalDefinition(definition);
  const beforeLookup=(external||ctx.toolContext?.localRetrieval&&isLocalRetrievalId(definition.id))?revalidationDenial(external?"check":"consume"):undefined;
  if(beforeLookup)return {outcome:"not_executed",category:"permission_denied",tool:call.name,retryDecision:"no_retry",
    ...(beforeLookup.errorCode==="MEMORY_ATTACHMENT_DENIED"?{message:beforeLookup.output,rawResult:beforeLookup}:{message:"External tool is no longer authorized."})};
  if (ctx.executionLedger) {
    const cached = await ctx.executionLedger.execute({ logicalInvocationId,
      ...(isExternalDefinition(definition)?{ownerGeneration:externalOwnerGeneration(definition,ctx.toolContext?.mode)}:{}),capability: definition.id, targetRefs: targets, args: parsed }, coordinate);
    // Cached external output can itself disclose data. A preflight was not a receipt spend;
    // validate again at the actual disclosure boundary, and never replay stale owner output.
    if(cached.cached && external && revalidationDenial())return {outcome:"not_executed",category:"permission_denied",
      tool:call.name,retryDecision:"no_retry",message:"External tool is no longer authorized."};
    if(localOwner){
      const history=retrievalLedgerProofs.get(ctx.executionLedger)??new Map();
      retrievalLedgerProofs.set(ctx.executionLedger,history);
      if(cached.cached){const prior=history.get(logicalInvocationId);retrievalCurrent=prior?.owner===localOwner?prior.current:undefined;}
      else if(retrievalCurrent&&history.size<2048)history.set(logicalInvocationId,{owner:localOwner,current:retrievalCurrent});
    }
    executed = { toolId: definition.id, args: parsed, ...cached.outcome, ...(cached.cached ? { deduplicated: true } : {}) };
  } else executed = { toolId: definition.id, args: parsed, ...await coordinate() };
  const limits = ctx.truncation ?? DEFAULT_TRUNCATION;
  const strictNoReplay = Boolean(ctx.toolContext?.strictWorkspacePolicy || ctx.toolContext?.codeWritePilot);
  const baseEffect = resolveSideEffect(definition, parsed);
  const effect = strictNoReplay && baseEffect === "idempotent_mutation" ? "non_idempotent_side_effect" : baseEffect;
  if(ctx.toolContext?.localRetrieval && isLocalRetrievalId(definition.id) &&
      (!ctx.toolContext.localRetrieval.current(definition.id) || ((definition.id==="read_file"||definition.id==="list_dir")&&typeof parsed.path==="string"&&!ctx.toolContext.localRetrieval.assertCandidate(definition.id,parsed.path))))
    return {outcome:"failure",category:"permission_denied",tool:call.name,message:"Retrieval authority changed; no result was disclosed.",retryDecision:"no_retry"};
  if(localOwner&&executed.status==="succeeded"&&!retrievalCurrent?.())
    return {outcome:"failure",category:"permission_denied",tool:call.name,message:"Retrieval authority changed; no result was disclosed.",retryDecision:"no_retry"};
  const projected = truncateOutput(executed.output, limits, call.id);
  const outcome: ToolObservation["outcome"] = executed.status === "succeeded" ? "success"
    : executed.toolExecuted === false ? "not_executed"
    : executed.effectState === "unknown" && (strictNoReplay || effect === "non_idempotent_side_effect") ? "unknown" : "failure";
  if (outcome === "unknown") {
    const effectId = `${ctx.toolContext?.runId ?? "unknown-run"}:${call.id}`;
    if (!ctx.state.uncertainEffects.some((entry) => entry.id === effectId)) ctx.state.uncertainEffects.push({
      id: effectId, toolCallId: call.id, fingerprint: digestInvocation(identity), toolName: call.name, message: "副作用已发起，但 Runtime 无法确认是否生效",
    });
  }
  const observed: ToolDispatchResult = {
    outcome, category: executed.category, toolSideEffect: effect, retryDecision: strictNoReplay ? "no_retry" : (executed.retryable ? "retry" : "no_retry"), tool: call.name,
    target: (parsed.path as string | undefined) ?? (parsed.command as string | undefined) ?? (parsed.query as string | undefined),
    message: projected.preview, output: executed.output, truncated: projected.truncated, preview: projected.preview, rawResult: executed,
    ...(outcome==="success"&&retrievalCurrent?{retrievalCurrent}:{}),
  };
  if(capturedTaskEffect&&!executed.deduplicated&&executed.toolExecuted!==false&&(executed as ToolCallResult & {recoveryReplay?:boolean}).recoveryReplay!==true){
    const proof=outcome==="success"&&executed.terminal!==false&&executed.effectState!=="unknown" ? capturedTaskEffect : {...capturedTaskEffect,effectKey:undefined,backgroundJobId:undefined};
    bindTaskEffectProof(observed,proof);
  }
  // History metadata from the actual producer, never a cached replay or
  // a replacement tool definition. The strict result gate already ran above.
  if(outcome==="success"&&definition.id==="read_file"&&registered&&registered.execute===execute&&registered.risk==="fs-read"&&registered.effectKind==="read"&&
    callContext?.conversationId&&callContext.runId&&(callContext.mode==="work"||callContext.mode==="code")&&(!callContext.caller||callContext.caller==="firefly")&&
    !callContext.strictWorkspacePolicy&&!callContext.codeWritePilot&&!callContext.workReadScopes?.length&&!!ctx.checkPermission&&governance.verdict==="allow"&&!approvalRequired&&!governedAutoAllow&&!executed.deduplicated&&!projected.truncated){
    const historical=retrieval?.historicalRead();
    if(historical&&historical.current===retrievalCurrent&&parsed.path===historical.file&&historicalReadOutputDigest(executed.output)===historical.outputSha)
      bindHistoricalReadProof(observed,historical,{sessionId:callContext.conversationId,runId:callContext.runId,callId:call.id,args:call.arguments});
  }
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
  // Child/strict scopes without the explicit load permission retain their original legacy store
  // behavior and do not create new paged artifacts they cannot read.
  const artifactPaging = Boolean(ctx.artifactWindow && canReadArtifacts(ctx.toolContext)
    && (!ctx.allowedBuiltinToolIds || ctx.allowedBuiltinToolIds.has(LOAD_ARTIFACT_TOOL_ID)));
  const saved = await ctx.toolOutputStore.put({ conversationId: conversation, ownerSessionId: ctx.toolContext?.ownerSessionId,
    runId: run, toolCallId: call.id, toolName: call.name, outcome: result.outcome, output: content,
    truncatedForModel: projected.truncated, ...((ctx.toolContext?.localRetrieval&&isLocalRetrievalId(call.name)||isOrdinaryWorkspaceReadId(call.name)&&delegatedFileReadFor(ctx.toolContext))?{requiresSourceLease:true}:{}), ...(artifactPaging ? {} : { artifactPaging:false }) });
  const ref = !result.retrievalCurrent && artifactPaging && canReadArtifacts(ctx.toolContext) ? saved.artifactRef : undefined;
  const persisted={ ...result, preview: projected.preview, truncated: projected.truncated, ...(!result.retrievalCurrent ? { fullOutputRef:saved.resultRef } : {}),
    toolOutputRef: saved, ...(ref ? { artifactRef: ref } : {}) };
  carryHistoricalReadProof(result,persisted);carryTaskEffectProof(result,persisted);return persisted;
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
  if (call.name === DELEGATE_AGENT_TOOL_ID) return executeDelegateAgent(call, ctx.agentExecutor, ctx.delegationScope, beginAction, ctx.delegationCapabilities);
  if (call.name === LOAD_ARTIFACT_TOOL_ID) return executeLoadArtifact(call, ctx.toolOutputStore, ctx.toolContext, ctx.artifactWindow, beginAction);
  if (call.name === READ_TOOL_RESULT_TOOL_ID) return executeReadToolResult(call, ctx.toolOutputStore, ctx.toolContext, beginAction, Boolean(ctx.artifactWindow)
    && canReadArtifacts(ctx.toolContext) && (!ctx.allowedBuiltinToolIds || ctx.allowedBuiltinToolIds.has(LOAD_ARTIFACT_TOOL_ID)));
  return { outcome: "failure", category: "not_found", tool: call.name, message: `未知的运行循环内置工具: ${call.name}` };
}
