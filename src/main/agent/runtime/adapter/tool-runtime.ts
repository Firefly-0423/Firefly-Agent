import { taskCharacterLeasePool } from "../../tasks/task-character-pool";
import { ordinaryCapability, researchPool } from "../companion-capability";
import { isOrdinaryFileReadSource } from "../../tools/file-read-source";
import path from "node:path";
import { desktopWindowObservation } from "../../../model/prompt/desktop-observation";
import { app } from "electron";
import { adviseCuaRoute } from "../../../platform/computer-use/cua-route-advisor";
import type { ChatMessage } from "../../../model/providers/types";
import { desktopToolId, type DesktopBackgroundFailureCode, type DesktopRunAccess } from "../desktop-control-owner";
import { desktopOperatorPreviews } from "../desktop-operator-preview";
import { createIndependentDesktopModel } from "../desktop-operator-model-port";
import type { MainMemoryRun } from "../../loop/run-ports";
import { registeredDesktopControl } from "../desktop-control-tool";
import type { BaseEvent } from "@ag-ui/core";
import type { ApprovalOrigin } from "../../../../shared/permission-approval";
import type { ToolDefinition } from "../../../tooling/registry/tool-registry";
import { toolRegistry } from "../../../tooling/registry/tool-registry";
import { externalOwnerGeneration, isExternalDefinition } from "../../../tooling/registry/disclosure-catalog";
import { getCurrentLevel, type ToolRiskLevel } from "../../../platform/permission/permission";
import { createGovernanceEngine } from "../../governance/governance-engine";
import { createAutoModeClassifier } from "../../governance/auto-mode-classifier";
import { getGovernanceSettings } from "../../../platform/settings/governance-settings";
import { policyForTool } from "../../../platform/permission/permission-policy";
import { isPlanReadOnly } from "../../tools/plan-mode";
import { createDelegatedFileRead, delegatedFileReadFor, isIssuedOrdinaryWorkspaceRead, isOriginalRetrievalSelection, contextRefRegistry, extractLastUserQuery, STRICT_WORKSPACE_AUTO_TOOL_IDS, type StrictWorkspacePolicy, type ToolContext } from "../../../tooling/registry/tool-context";
import type { AgentLoopInput } from "../../loop/index";
import { tryParseToolCallArgs } from "../../loop/types";
import { isLiveSideChatLease } from "../../../platform/interaction/side-chat-owner";
import { isOrdinaryWorkspaceReadId } from "../../../tooling/registry/local-retrieval-ids";
import { isNativeSearchTextSource } from "../../tools/search-code-tools";
import { allowsSideWorkspaceTool } from "../side-workspace-tools";
import { minimumLevel } from "../../tasks/live-child-controls";
import type { SideFileAccessLevel } from "../../../../shared/side-session-controls";
import { getTaskSessionStore } from "../../tasks/task-session-store";
import { createAgentExecutor } from "../persistent-agent-runtime";
import { createSpecialistProfiles } from "../specialist-profiles";
import { createDelegationRouting, selectCapabilityProfiles } from "../delegation-routing";
import { vendorConfigFromSettings } from "../../../model/providers/vendor-config";
import { loadModelSettings, resolveModelSettingsProfile } from "../../../model/config/model-settings";
import { FileToolOutputStore } from "../../loop/tool-output/file-tool-output-store";
import { sendTaskLifecycleAsAgui } from "./event-mapper";
import type { PreparedAgentLoopRun } from "./run-preparation";
import { getWorkspaceExecutionCoordinator } from "../../../tooling/execution/execution-coordinator";
import type { FireflyRunOptions } from "../firefly-agent";
import { logger, LogTag } from "../../../base/logging/logger";

/**
 * 为一次 Harness run 构造工具运行时（tool runtime）。
 * Main owns one internal stop controller. Its composite signal preserves external
 * cancellation and is shared by Harness, tools, approvals and delegated children.
 */
export interface PreparedToolRuntime {
  updateExternalAdmission?: (tools: readonly ToolDefinition[])=>void;
  signal: AbortSignal;
  /** Stop only this Main execution's owned work before error/cancellation drain. */
  quiesceExecution: () => void;
  takeDesktopImage(): ChatMessage | undefined;
  desktopOperatorModel?: MainMemoryRun;
  desktopBackgroundFailure(): DesktopBackgroundFailureCode | undefined;
  closeDesktop(): Promise<void>;
  foregroundDesktopState(): { observed: boolean; stopped: boolean; recoverable: boolean };
  toolContext: ToolContext;
  checkPermission: NonNullable<AgentLoopInput["checkPermission"]>;
  routeDesktopObservation: NonNullable<AgentLoopInput["routeDesktopObservation"]>;
  toolOutputStore: FileToolOutputStore;
  agentExecutor: AgentLoopInput["agentExecutor"];
  agentDefinitions: AgentLoopInput["agentDefinitions"];
  delegationRouting?: AgentLoopInput["delegationRouting"];
}

type ToolRuntimeInput = {
  sendBaseEvent: (event: BaseEvent) => void;
  prepared: PreparedAgentLoopRun;
  options: FireflyRunOptions;
  signal: AbortSignal;
  pilot?: { alive(): boolean; readonly directory: string; assertTarget(file: string): void };
};

// Only Main-owned structured operations with known semantics participate here.
const STRUCTURED_ROUTE_TOOLS = new Set(["read_file", "write_file", "lsp", "fetch_url"]);

const DESCRIBE_APPROVAL_TIMEOUT_MS = 1_000;

async function resolvePluginApprovalTarget(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!tool.describeApproval || signal.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const described = await Promise.race([
      Promise.resolve(tool.describeApproval(args, controller.signal)).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, DESCRIBE_APPROVAL_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (!described || typeof described.summary !== "string" || !described.summary.trim()) return undefined;
    const summary = described.summary.trim();
    const target = typeof described.target === "string" ? described.target.trim() : "";
    return target ? `${summary} — ${target}` : summary;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** Approval UI uses the parent run for routing; settlement also binds the actual caller and child run. */
function externalApprovalOwner(tool: ToolDefinition, context: ToolContext): string | undefined {
  if (!isExternalDefinition(tool)) return undefined;
  const caller = typeof context.caller === "object" ? context.caller.partnerId : context.caller;
  return JSON.stringify([externalOwnerGeneration(tool, context.mode), context.conversationId, context.runId, caller,
    context.workspaceAuthority?.binding.bindingId]);
}

export function prepareToolRuntime(input: ToolRuntimeInput): PreparedToolRuntime {
  const { options, prepared, pilot } = input;
  const owner = new AbortController();
  const signal = AbortSignal.any([input.signal, owner.signal]);
  const quiesceExecution = () => owner.abort();
  const { threadId, runId, systemPrompt, vendorConfig, tools } = prepared;
  let currentTools:readonly ToolDefinition[]=tools;
  const strictPermit = options.workspaceAutoPermit;
  const strictPolicy: StrictWorkspacePolicy | undefined = strictPermit ? Object.freeze({
    taskId: strictPermit.taskId,
    runId: strictPermit.runId,
    grantId: strictPermit.grantId,
    grantGeneration: strictPermit.grantGeneration,
    rootPath: strictPermit.workspaceCanonicalPath,
    rootIdentity: Object.freeze({ ...strictPermit.workspaceRootIdentity }),
    policyVersion: strictPermit.policyVersion,
    allowedToolIds: new Set(strictPermit.tools.map(t => t.id).filter(id => STRICT_WORKSPACE_AUTO_TOOL_IDS.has(id))),
    allowReplay: false as const,
    isGrantActive: strictPermit.isGrantActive,
  }) : undefined;
  // 会话权限由可信设置捕获一次；随后全局档位只能进一步限制，不能扩大该快照。
  const side = options.privateSide;
  if(side && (!isLiveSideChatLease(side) || side.sessionId!==options.conversationId || side.mode!==options.conversationMode))throw Error("SIDE_CHAT_UNAVAILABLE");
  const initialGlobalLevel=getCurrentLevel();
  const fileAccessLevel = side ? minimumLevel(initialGlobalLevel,side.parentFileAccessLevel) : !strictPolicy && options.permissionMode === "allow_all" ? "full" : initialGlobalLevel;
  const evaluateStrictToolPermission = (toolId: string): boolean => {
    if (!strictPolicy || !strictPermit) return false;
    if (!strictPolicy.allowedToolIds.has(toolId)) return false;
    const tool = strictPermit.tools.find(candidate => candidate.id === toolId);
    if (!tool) return false;
    const risk: ToolRiskLevel = (tool as ToolDefinition & { risk?: ToolRiskLevel }).risk ?? "safe";
    const policyTarget = { risk, risks: tool.risks, isPlugin: Boolean(tool.pluginMeta) };
    if (isPlanReadOnly(threadId) && (risk === "shell" || policyForTool("read-only", policyTarget) !== "allow")) {
      logger.info(LogTag.Runtime, `plan: read-only enforcement blocked strict tool=${toolId} risk=${risk}`);
      return false;
    }
    if (policyForTool(fileAccessLevel, policyTarget) === "deny" || policyForTool(getCurrentLevel(), policyTarget) === "deny") {
      return false;
    }
    return strictPolicy.isGrantActive();
  };
  const march7Requested = options.desktopOperatorRequest !== undefined;
  const desktopLane = march7Requested ? "march7" : "firefly";
  const desktopGoal = options.desktopOperatorRequest ?? prepared.foregroundDesktopGoal ?? extractLastUserQuery(options.messages).slice(0, 2400);
  let desktopRecoverable = false;
  let desktopObserved = false;
  let desktopStopped = false;
  let desktopBackgroundFailure: DesktopBackgroundFailureCode | undefined;
  let img: { message: ChatMessage; valid: () => boolean } | undefined;
  const desktop = tools.find(t => t.id === desktopToolId && !t.pluginMeta);
  const installedDesktop = desktop && registeredDesktopControl(desktop);
  const isRegisteredDesktop = () => {
    const live = toolRegistry.getById(desktopToolId);
    return live === desktop || (march7Requested && !!live && !live.pluginMeta && live.execute === desktop?.execute);
  };
  const targetSignal = options.desktopControlTargetSignal;
  const desktopMode = installedDesktop?.owner.selectedMode(desktopLane);
  const privateDesktop = march7Requested && desktopMode === "background" && options.executionMode === "work"
    && (options.conversationMode === "work" || options.conversationMode === "code")
    && !!options.isDesktopControlCurrent && !!targetSignal;
  const desktopSignal = privateDesktop && targetSignal ? AbortSignal.any([signal, targetSignal]) : signal;
  const isDesktopAllowed = () => !desktopSignal.aborted && app.isPackaged === false && !!installedDesktop
      && installedDesktop.available(desktopLane) && installedDesktop.owner.selectedMode(desktopLane) === desktopMode
      && (!march7Requested || privateDesktop)
      && !!(options.isDesktopControlCurrent ?? options.isDesktopApprovalCurrent)?.()
      && ((options.executionMode === "work" && (options.conversationMode === "work" || options.conversationMode === "code"))
        || (options.executionMode === "chat" && options.conversationMode === "chat"
          && !!options.isDesktopControlCurrent && installedDesktop.owner.selectedMode() === "foreground"))
      && threadId === options.conversationId && runId === options.runId && !strictPolicy
      && options.interactiveTools !== false && !options.channelToolsOnly && !options.usagePluginId
      && options.approvals !== "refuse" && !(privateDesktop && options.resumeFromRunId) && (!options.resumeFromRunId
        || (prepared.foregroundDesktopRecovery === true && installedDesktop.owner.selectedMode() === "foreground")) && !options.controlledResponses
      && !isPlanReadOnly(threadId) && isRegisteredDesktop()
      && policyForTool(getCurrentLevel(), { risk: "input-control" }) !== "deny";
  const routeDesktopObservation: PreparedToolRuntime["routeDesktopObservation"] = call => {
    if (call.name !== desktopToolId || march7Requested || pilot) return call;
    const args = tryParseToolCallArgs(call);
    if (!args || args.kind !== "observe" || Object.keys(args).length !== 3 || !isDesktopAllowed()) return call;

    const path = args.path;
    const browserId = args.browserId;
    const candidate = args.target === "file" && typeof path === "string" && path.trim() && path.length <= 4096
      ? { id: "read_file", input: { path } }
      : args.target === "browser_page" && typeof browserId === "string" && browserId.trim() && browserId.length <= 256
        ? { id: "browser_workspace", input: { operation: "observe", browserId } }
        : undefined;
    if (!candidate) return call;

    const tool = tools.find(entry => entry.id === candidate.id);
    if (!tool?.enabled || tool.pluginMeta || toolRegistry.getById(candidate.id)?.execute !== tool.execute
      || tool.isAvailable?.() === false) return call;
    // Preserve the exact target and call ID. The selected tool still runs through its own
    // validation and authorization; a failed structured/browser read never becomes screen capture.
    return { id: call.id, name: candidate.id, arguments: JSON.stringify(candidate.input) };
  };
  const isolatedDesktop = privateDesktop ? createIndependentDesktopModel({
    objective: desktopGoal, contextWindowTokens: options.settings.contextWindowTokens, config: vendorConfig, signal: desktopSignal,
    preview: desktopOperatorPreviews,
    validateCurrent() {
      if (!isDesktopAllowed()) throw Error("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
      const expected = options.settings;
      if (!expected.profileId) return;
      const now = resolveModelSettingsProfile(loadModelSettings(), expected.profileId);
      if (now.profileId !== expected.profileId || now.provider !== expected.provider
        || now.model !== expected.model || now.baseUrl !== expected.baseUrl || now.apiKey !== expected.apiKey
        || now.explicitTransport !== expected.explicitTransport)
        throw Error("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    },
  }) : undefined;
  const desktopAccess: DesktopRunAccess = {
    runId, lane: desktopLane, scope: `${options.conversationMode}:${threadId}`, signal: desktopSignal, valid: isDesktopAllowed,
    ...(isolatedDesktop ? { independentModel: isolatedDesktop } : {}),
    ...(privateDesktop ? {
      reportBackgroundFailure(code: DesktopBackgroundFailureCode) { desktopBackgroundFailure ??= code; },
    } : {}),
    recoverable: () => { if (!march7Requested) desktopRecoverable = true; },
    interrupt: () => {
      desktopStopped = true;
      quiesceExecution();
    },
    receiveImage: (image, valid) => {
      if (march7Requested || !desktopAccess.valid() || !valid() || image.png.length > 12 * 1024 * 1024) return;
      if (!desktopObserved) {
        prepared.runStore.checkpoint(runId, { foregroundDesktopObserved: true, foregroundDesktopGoal: desktopGoal });
        desktopObserved = true;
      }
      const current = () => desktopAccess.valid() && valid();
      img = { valid: current, message: desktopWindowObservation(runId, threadId, image.png, current, desktopGoal) };
    },
  };
  const takeDesktopImage = () => {
    if (!desktopAccess.valid() || !img?.valid()) { img = undefined; return undefined; }
    logger.info(LogTag.Runtime, "desktop-control.vision: live display image proposed for model request");
    return img.message;
  };
  const closeDesktop = async () => {
    img = undefined;
    try { await installedDesktop?.owner.stopRun(desktopAccess); }
    finally { await isolatedDesktop?.model.close(); }
  };
  const isComputerUseTool = (toolId: string): boolean => toolId === "computer_use" || toolId.startsWith("computer_use_");
  const pilotApprovals = new WeakMap<Record<string, unknown>, { id: string; file: string; content: string; append: boolean }>();
  const pilotWriter = pilot ? tools.find(tool => tool.id === "write_file") : undefined;
  const pilotPath = (args: Record<string, unknown>): string | undefined => {
    if (!pilot || !pilot.alive() || signal.aborted || isPlanReadOnly(threadId) || fileAccessLevel !== "per-action"
      || !pilotWriter?.enabled || toolRegistry.getById("write_file")?.execute !== pilotWriter.execute
      || typeof args.path !== "string" || typeof args.content !== "string") return undefined;
    try {
      const targets = pilotWriter.fileTargets?.(args, toolContext);
      if (targets?.length !== 1) return undefined;
      const file = targets[0];
      if (file.split(/[\\/]/u).some(part => /^\.(git|firefly)$/iu.test(part))) return undefined;
      // This pilot does not create directories; the old tool still may create
      // a normal one-file artifact under an existing originally selected directory.
      pilot.assertTarget(file);
      return file;
    } catch { return undefined; }
  };
  const matchesPilotApproval = (args: Record<string, unknown>, approved?: string) => {
    const receipt = pilotApprovals.get(args);
    return receipt && (approved === undefined || approved === receipt.id)
      && receipt.file === pilotPath(args) && receipt.content === args.content && receipt.append === (args.append === true)
      ? receipt : undefined;
  };
  let autoModeClassifierEnabled = false;
  try {
    autoModeClassifierEnabled = getGovernanceSettings().autoModeClassifierEnabled === true;
  } catch {
    autoModeClassifierEnabled = false;
  }
  const governanceEngine = createGovernanceEngine({
    getCurrentLevel,
    autoAllowSandboxPolicy: { enabled: false },
    autoModeClassifier: createAutoModeClassifier({ enabled: autoModeClassifierEnabled }),
  });
  const runFileLevel=fileAccessLevel;
  // Levels are not a monotonic ordering for every action: per-action may ask on a read that
  // read-only allows. Use the stricter EXISTING governance verdict, not the lower nominal tier.
  const boundedLevel=(toolContext:ToolContext,tool:ToolDefinition,args:Record<string,unknown>,requested?:SideFileAccessLevel)=>{
    const hostMode=side?"normal" as const:options.permissionMode;
    if(!requested || requested===runFileLevel)return {fileAccessLevel:runFileLevel,permissionMode:hostMode};
    const child={fileAccessLevel:minimumLevel(requested,runFileLevel),permissionMode:requested==="full"?hostMode:"normal" as const};
    const primary={fileAccessLevel:runFileLevel,permissionMode:hostMode};
    const rank={deny:4,force_ask:3,soft_reject:2,ask:1,allow:0} as const;
    const context={tool,args,toolContext,conversationId:threadId,...(toolContext.inboundTaint?{inboundTaint:toolContext.inboundTaint}:{})};
    return rank[governanceEngine.evaluate({...context,...primary}).verdict]>rank[governanceEngine.evaluate({...context,...child}).verdict]?primary:child;
  };
  const childReadScopeCurrent=(ctx:ToolContext,tool:ToolDefinition,args:Record<string,unknown>)=>{
    if(!ctx.guardWorkspaceFileResults||tool.id!=="list_dir"&&tool.id!=="search_text")return true;
    try{
      const read=delegatedFileReadFor(ctx),workspace=ctx.workspaceAuthority;
      if(!read||!workspace||!ctx.conversationId||!ctx.mode||!tool.fileTargets||!read.current(tool.id))return false;
      if(tool.id==="search_text"?!isNativeSearchTextSource(tool):!isOrdinaryFileReadSource(tool))return false;
      const targets=tool.fileTargets(args,{...ctx,localRetrieval:read,workspaceSearchOnly:true});
      return targets.length>0&&targets.every(file=>isIssuedOrdinaryWorkspaceRead(read,{workspace,session:ctx.conversationId!,mode:ctx.mode!,file,toolId:tool.id}));
    }catch{return false;}
  };
  const checkFor = (context:()=>ToolContext, permits:(toolId:string)=>boolean, requested?:()=>SideFileAccessLevel|undefined):NonNullable<AgentLoopInput["checkPermission"]> => async (
    toolId: string,
    args: Record<string, unknown>,
    invocationSignal?: AbortSignal,
    origin?: ApprovalOrigin,
  ) => {
    if(side && (!isLiveSideChatLease(side) || side.mode==="chat" || strictPolicy || pilot || march7Requested || toolId===desktopToolId))return false;
    const toolContext=context(), caller=toolContext.caller;
    if(!permits(toolId)||toolContext.signal?.aborted)return false;
    if(typeof caller==="object" ? origin?.agentId!==caller.partnerId||origin?.childRunId!==toolContext.runId : origin?.agentId||origin?.childRunId)return false;
    if (march7Requested && toolId !== desktopToolId) return false;
    if (strictPolicy) {
      return evaluateStrictToolPermission(toolId);
    }
    const tool = currentTools.find(candidate => candidate.id === toolId) ?? (side || options.channelToolsOnly || pilot ? undefined : toolRegistry.getById(toolId));
    if (!tool || tool.id==="search_text"&&!childReadScopeCurrent(toolContext,tool,args) || side && (!isLiveSideChatLease(side) || !allowsSideWorkspaceTool(side,tool,args,options.workspaceAuthority?.binding.workspaceRoot,toolContext))) return false;
    const ownerGeneration=externalApprovalOwner(tool,toolContext);
    const {fileAccessLevel,permissionMode}=boundedLevel(toolContext,tool,args,side?.fileAccessLevel??requested?.());
    const risk: ToolRiskLevel = (tool as ToolDefinition & { risk?: ToolRiskLevel }).risk ?? "safe";
    const policyTarget = { risk, risks: tool.risks, isPlugin: Boolean(tool.pluginMeta) };
    if (pilot && !pilot.alive()) return false;
    const selectedFile = pilot && toolId === "write_file" ? pilotPath(args) : undefined;
    if (pilot && toolId === "write_file" && (!selectedFile || !origin?.toolCallId || origin.childRunId || origin.agentId)) return false;
    if (toolId === desktopToolId) {
      if (isPlanReadOnly(threadId) && (risk === "shell" || policyForTool("read-only", policyTarget) !== "allow")) return false;
      if (policyForTool(fileAccessLevel, policyTarget) === "deny") return false;
      if (!installedDesktop || !origin?.toolCallId || origin.childRunId || origin.agentId
        || !desktopAccess.valid() || invocationSignal?.aborted
        || policyForTool(getCurrentLevel(), policyTarget) === "deny") return false;
      installedDesktop.pending.set(args, desktopAccess);
      return true;
    }
    const requestSignal = invocationSignal && invocationSignal !== signal ? AbortSignal.any([signal, invocationSignal]) : signal;
    const evaluation = governanceEngine.evaluate({
      tool,
      args,
      toolContext,
      conversationId: threadId,
      fileAccessLevel,
      permissionMode,
      ...(toolContext.inboundTaint ? { inboundTaint: toolContext.inboundTaint } : {}),
    });
    if (evaluation.verdict === "deny") {
      logger.info(LogTag.Runtime, `governance: denied tool=${toolId} (${evaluation.errorCode ?? "policy"})`);
      return false;
    }
    const needsPrompt = evaluation.verdict === "force_ask" || evaluation.verdict === "ask";
    if (options.channelToolsOnly && evaluation.verdict !== "allow") return false;
    if (!runId || options.approvals === "refuse") {
      if (needsPrompt) return false;
    }
    const approvalTarget = selectedFile ?? (needsPrompt && tool.describeApproval
      ? await resolvePluginApprovalTarget(tool, args, requestSignal)
      : undefined);
    // Mutation calls are exclusive barriers. Never offer this on delegated, plugin or background work.
    const current = options.isDesktopApprovalCurrent;
    const isCurrent = (senderId?: number) => !requestSignal.aborted && !!current?.(senderId)
      && toolRegistry.getById(toolId)?.execute === tool.execute;
    const desktopStop = toolId === "write_file" && risk === "fs-write" && tool.effectKind === "mutation"
      && !tool.pluginMeta && !tool.describeApproval && origin?.toolCallId && !origin.agentId && !origin.childRunId
      && threadId === options.conversationId && runId === options.runId && isCurrent()
      ? { sessionId: threadId, isCurrent, stop: quiesceExecution } : undefined;
    const decision = await governanceEngine.authorize({
      ...(desktopStop ? { desktopStop } : {}),
      tool,
      args,
      toolContext,
      conversationId: threadId,
      fileAccessLevel,
      permissionMode,
      ...(toolContext.inboundTaint ? { inboundTaint: toolContext.inboundTaint } : {}),
      ...(approvalTarget ? { approvalTarget } : {}),
      ownerGeneration,
      runId,
      origin,
      signal: requestSignal,
      approvals: options.approvals,
      channelToolsOnly: options.channelToolsOnly,
    });
    if (decision.verdict === "soft_reject") {
      return {
        allowed: false,
        softReject: true,
        ...(decision.rejectContent !== undefined ? { rejectContent: decision.rejectContent } : {}),
      };
    }
    if (!decision.allowed || !childReadScopeCurrent(toolContext,tool,args) || side && (!isLiveSideChatLease(side) || !allowsSideWorkspaceTool(side,tool,args,options.workspaceAuthority?.binding.workspaceRoot,toolContext))) return false;
    // Auto Mode may tighten a workspace read from allow to a real human ask.
    // Preserve that fact for the source proof; it is not an automatic read.
    if(decision.ownerWorkspaceWrite)return {allowed:true,ownerWorkspaceWrite:decision.ownerWorkspaceWrite};
    if((isOrdinaryFileReadSource(tool)||evaluation.ownerWorkspaceWrite)&&decision.verdict==="ask")return {allowed:true,approvalRequired:true};
    if (pilot && toolId === "write_file") {
      if (!needsPrompt || requestSignal.aborted || !selectedFile || pilotPath(args) !== selectedFile
        || getCurrentLevel() !== "per-action" || !origin?.toolCallId) return false;
      pilotApprovals.set(args, { id: origin.toolCallId, file: selectedFile, content: args.content as string, append: args.append === true });
    }
    if (decision.governedAutoAllow) {
      return {
        allowed: true,
        governedAutoAllow: true,
        ...(decision.governedVerifiedCwd ? { governedVerifiedCwd: decision.governedVerifiedCwd } : {}),
      };
    }
    return true;
  };

  const executionCoordinator = !march7Requested && options.resolvedWorkspaceRoot
    ? getWorkspaceExecutionCoordinator(options.resolvedWorkspaceRoot) : undefined;
  const revalidateFor=(context:()=>ToolContext,permits:(toolId:string)=>boolean, requested?:()=>SideFileAccessLevel|undefined):NonNullable<ToolContext["revalidateToolPermission"]> => (toolId, args, approvalRequired, governedAutoAllow, revalidation) => {
    const toolContext=context();
    if(!permits(toolId)||toolContext.signal?.aborted)return false;
    if(side && (!isLiveSideChatLease(side) || side.mode==="chat" || strictPolicy || pilot || march7Requested || toolId===desktopToolId))return false;
    if (march7Requested && toolId !== desktopToolId) return false;
    if (pilot && (!pilot.alive() || (toolId === "write_file" && (!approvalRequired || !matchesPilotApproval(args))))) return false;
    if (toolId === desktopToolId) return desktopAccess.valid() && policyForTool(getCurrentLevel(), { risk: "input-control" }) !== "deny";
    if (strictPolicy) {
      return evaluateStrictToolPermission(toolId);
    }
    const tool = currentTools.find(candidate => candidate.id === toolId) ?? (side || options.channelToolsOnly || pilot ? undefined : toolRegistry.getById(toolId));
    if (!tool || !childReadScopeCurrent(toolContext,tool,args) || side && (!isLiveSideChatLease(side) || !allowsSideWorkspaceTool(side,tool,args,options.workspaceAuthority?.binding.workspaceRoot,toolContext))) return false;
    const {fileAccessLevel,permissionMode}=boundedLevel(toolContext,tool,args,side?.fileAccessLevel??requested?.());
    if (options.channelToolsOnly && governanceEngine.evaluate({
      tool,
      args,
      toolContext,
      conversationId: threadId,
      fileAccessLevel,
      permissionMode,
      ...(toolContext.inboundTaint ? { inboundTaint: toolContext.inboundTaint } : {}),
    }).verdict !== "allow") return false;
    const allowed = governanceEngine.revalidate({
      tool,
      args,
      toolContext,
      conversationId: threadId,
      fileAccessLevel,
      permissionMode,
      ...(toolContext.inboundTaint ? { inboundTaint: toolContext.inboundTaint } : {}),
      approvalRequired,
      ...(governedAutoAllow ? { governedAutoAllow } : {}),
      ownerGeneration:externalApprovalOwner(tool,toolContext),
      toolCallId:revalidation?.toolCallId,
      phase:revalidation?.phase,
      runId,
    });
    if (!allowed || signal.aborted) return false;
    if (!tool.pluginMeta && STRUCTURED_ROUTE_TOOLS.has(toolId) && tool.enabled
      && toolRegistry.getById(toolId)?.execute === tool.execute) {
      const route = adviseCuaRoute({
        target: "structured", intent: tool.effectKind === "read" ? "read" : "write",
        capabilities: { structuredApi: true }, authorizations: { structuredApi: true },
      });
      logger.info(LogTag.Runtime, "desktop-control.route", { tier: route.selectedTier, reasonCode: route.reasonCode });
      return route.selectedTier === "L1_STRUCTURED";
    }
    return true;
  };
  const pathKey=(file:string)=>process.platform==="win32"?path.resolve(file).toLowerCase():path.resolve(file);
  const ownerWriteFor=(context:()=>ToolContext,permits:(toolId:string)=>boolean):NonNullable<ToolContext["ownerWorkspaceWriteEligible"]> => (toolId,files)=>{
    const ctx=context(),workspace=options.workspaceAuthority,caller=ctx.caller;
    return !options.usagePluginId&&!options.channelToolsOnly&&!strictPolicy&&!pilot
      && !!workspace?.binding.bindingId&&ctx.workspaceAuthority===workspace&&ctx.conversationId===threadId
      && (ctx.mode==="work"||ctx.mode==="code")&&!!ctx.resolvedWorkspaceRoot&&pathKey(ctx.resolvedWorkspaceRoot)===pathKey(workspace.binding.workspaceRoot)
      && (caller==="firefly"||typeof caller==="object"&&ordinaryCapability(caller.partnerId)==="coder")
      && !signal.aborted&&!ctx.signal?.aborted&&ctx.fileAccessLevel==="per-action"&&getCurrentLevel()===initialGlobalLevel&&getCurrentLevel()!=="read-only"
      && !isPlanReadOnly(threadId)&&permits(toolId)&&workspace.directoryCurrent()
      && files.length>0&&files.every(file=>!isOriginalRetrievalSelection(options.localRetrieval,file)
        &&!ctx.workReadScopes?.some(scope=>pathKey(scope.path)===pathKey(file)));
  };
  const permissionCheck=checkFor(()=>toolContext,()=>true);
  const revalidateToolPermission=revalidateFor(()=>toolContext,()=>true);
  const conversationId = options.conversationId ?? "default";
  const toolContext: ToolContext = {
    userQuery: march7Requested ? desktopGoal : extractLastUserQuery(options.messages), conversationId, runId, caller: "firefly", contextRefs: contextRefRegistry,
    signal: march7Requested ? desktopSignal : signal, mode: options.conversationMode,
    foregroundPublicQuery: options.foregroundPublicQuery === true && !strictPolicy && !march7Requested && !pilot,
    ...(!march7Requested ? {
      resolvedWorkspaceRoot: strictPolicy ? strictPolicy.rootPath : options.resolvedWorkspaceRoot,
      workspaceAuthority:options.workspaceAuthority,
      workReadScopes: strictPolicy ? undefined : options.workReadScopes,
      localRetrieval: strictPolicy ? undefined : options.localRetrieval,
      ...(side?{workspaceSearchOnly:true}:{}),
    } : {}),
    get permissionMode(){return strictPolicy || side ? "normal" as const:options.permissionMode;},
    get fileAccessLevel(){return side?isLiveSideChatLease(side)?minimumLevel(fileAccessLevel,side.fileAccessLevel):"read-only" as const:fileAccessLevel;}, revalidateToolPermission,
    ownerWorkspaceWriteEligible:ownerWriteFor(()=>toolContext,()=>true),
    ...(strictPolicy ? { strictWorkspacePolicy: strictPolicy } : {}),
    ...(pilot ? { codeWritePilot: (file: string, call: ToolContext) => {
      const auth = call.authorizedToolCall, execution = call.execution;
      if (!auth?.approvalRequired || auth.toolId !== "write_file" || call.runId !== runId || call.conversationId !== threadId
        || !call.toolCallId || call.signal?.aborted || !execution?.permit || execution.coordinator !== executionCoordinator
        || matchesPilotApproval(auth.args, call.toolCallId)?.file !== file) throw Error("CODE_WRITE_PILOT_STALE");
      const bound = execution.coordinator.assertPermit(execution.permit, "exclusive");
      if (bound.parentRunId !== runId || bound.childRunId !== runId || bound.toolCallId !== call.toolCallId)
        throw Error("CODE_WRITE_PILOT_STALE");
      pilot.assertTarget(file);
      return pilot.directory;
    } } : {}),
    ...(executionCoordinator ? { execution: { coordinator: executionCoordinator, scope: {
      workspaceId: executionCoordinator.workspaceId, parentRunId: runId, groupId: runId,
      agentId: "main", childRunId: runId, toolCallId: runId,
    } } } : {}),
  };
  const toolOutputStore = new FileToolOutputStore(app.getPath("userData"));
  // 只有 work/code 模式允许派生任务。新派单以能力选择；已存角色 ID 仍用于模型配置和展示。
  const mode = options.conversationMode;
  // Plugin admission is already enforced by the plugin Main host. Only the existing explicit opt-in
  // with approval-requiring actions refused can use that path; it does not own a desktop task ledger.
  const admittedPluginPartners = Boolean(options.usagePluginId) && options.allowDelegation === true
    && options.approvals === "refuse" && !options.channelToolsOnly && !strictPolicy;
  const eligible = !side && !march7Requested && !strictPolicy && !pilot && (options.usagePluginId ? admittedPluginPartners : options.allowDelegation !== false)
    && (mode === "work" || mode === "code");
  const delegableTools = isPlanReadOnly(threadId) ? tools.filter(tool => tool.risk !== "fs-write") : tools;
  const routes = eligible ? selectCapabilityProfiles(createSpecialistProfiles(mode, tools), delegableTools, Boolean(!options.usagePluginId&&!options.channelToolsOnly&&options.workspaceAuthority?.binding.bindingId&&options.localRetrieval), !options.usagePluginId && !options.channelToolsOnly) : undefined;
  const delegationRouting = routes?.capabilities.length ? createDelegationRouting({
    // Main already retains the normalized user turn without its model-only timestamp.
    // Do not strip markup from user text or alter the messages sent to the model.
    message: (options.cleanMessages ?? options.messages).at(-1), workspaceRoot: options.resolvedWorkspaceRoot,
    needsFullPlan: !!options.resumeFromRunId || !!prepared.planState && prepared.planState !== "NORMAL",
    tools, capabilities: routes.capabilities,
    ...(!options.usagePluginId && !options.channelToolsOnly && executionCoordinator ? { localResearchBatch: true as const,
      researchConcurrency: researchPool.filter(id => routes.profiles.some(p => p.id === id)).length } : {}),
  }) : undefined;
  const execute = eligible && routes?.capabilities.length
    ? createAgentExecutor({
      profiles: routes.profiles,
      modelSettings: loadModelSettings(),
      admittedPluginPartners,
      parent: {
        backgroundMemory: options.backgroundMemory, memoryRun: options.memoryRun, parentConversationId: threadId, parentRunId: runId,
        mode, capabilities: options.capabilities, systemPrompt, vendorConfig, tools,
        resolvedWorkspaceRoot: options.resolvedWorkspaceRoot, signal, checkPermission: permissionCheck,
        includeInteractiveTools: options.interactiveTools, permissionMode: options.permissionMode,
        fileAccessLevel, toolOutputStore, workReadScopes: options.workReadScopes, executionCoordinator, revalidateToolPermission,
        ...(!options.usagePluginId && !options.channelToolsOnly && options.workspaceAuthority?.binding.bindingId && options.isDesktopApprovalCurrent ? {
          liveChild: {
            workspace: options.workspaceAuthority,
            parentLevel:()=>minimumLevel(fileAccessLevel,getCurrentLevel()),
            knowsModel: (id:string)=>loadModelSettings().modelProfiles?.filter(p=>p.id===id&&!!p.model?.trim()&&!!p.baseUrl?.trim()).length===1,
            resolveModel:(id:string)=>{
              const saved=loadModelSettings();
              if(saved.modelProfiles?.filter(p=>p.id===id&&!!p.model?.trim()&&!!p.baseUrl?.trim()).length!==1)throw Error("SIDE_MODEL_UNAVAILABLE");
              const profile=resolveModelSettingsProfile(saved,id);
              if(profile.profileId!==id)throw Error("SIDE_MODEL_UNAVAILABLE");
              return {vendorConfig:vendorConfigFromSettings(profile),contextWindowTokens:profile.contextWindowTokens};
            },
            check: (level,...args)=>checkFor(()=>toolContext,()=>true,()=>level)(...args),
            revalidate: (level,...args)=>revalidateFor(()=>toolContext,()=>true,()=>level)(...args),
          },
        }:{}),
        bindChildPermissions(child, allowed, alive, requested) {
          const permits=(id:string)=>alive()&&allowed.some(tool=>tool.id===id&&currentTools.includes(tool));
          const access=toolContext.localRetrieval, workspace=toolContext.workspaceAuthority;
          const current=()=>alive()&&!signal.aborted&&getCurrentLevel()===initialGlobalLevel;
          const guardWorkspaceFileResults=!options.usagePluginId&&!options.channelToolsOnly&&child.conversationId===threadId
            &&typeof child.caller==="object"&&ordinaryCapability(child.caller.partnerId)!==undefined;
          const delegatedFileRead=guardWorkspaceFileResults&&["read_file","list_dir","search_text"].some(permits)&&workspace&&access
            ? createDelegatedFileRead(access,workspace,threadId,mode,child,current,permits):undefined;
          // Keep the directory's existing human approval entry outside A; the
          // post-approval live source check still refuses results with no scope proof.
          const allowedNow=(id:string)=>permits(id)&&(!guardWorkspaceFileResults||!isOrdinaryWorkspaceReadId(id)||id==="list_dir"||!!delegatedFileRead);
          const context=()=>{
            const inherited=toolContext.inboundTaint, own=child.inboundTaint;
            return inherited?.tainted&&(!own?.tainted||inherited.severity==="high")?{...child,inboundTaint:inherited}:child;
          };
          // Reuse the parent's permission policy, never the parent's caller or attachment lease.
          return {workspaceAuthority:workspace,delegatedFileRead,guardWorkspaceFileResults,ownerWorkspaceWriteEligible:ownerWriteFor(context,allowedNow),checkPermission:checkFor(context,allowedNow,requested),
            revalidateToolPermission:revalidateFor(context,allowedNow,requested)};
        },
      },
      store: getTaskSessionStore(app.getPath("userData")),
      runStore: prepared.runStore,
      onLifecycle: (event) => sendTaskLifecycleAsAgui(event, threadId, runId, input.sendBaseEvent),
    })
    : undefined;
  const agentExecutor: PreparedToolRuntime["agentExecutor"] = routes && execute
    ? (request, scope) => {
      const partner = routes.resolvePartner(request.agentId, request.intent?.partnerId, scope?.researchRoute,
        nickname => taskCharacterLeasePool.isBusy(threadId, nickname));
      if (!partner || !delegationRouting?.available() || request.intent?.capability !== request.agentId)
        throw new Error("AGENT_CAPABILITY_UNAVAILABLE");
      if (request.intent.capability === "coder" && isPlanReadOnly(threadId)) throw new Error("AGENT_PLAN_READ_ONLY");
      return execute({ ...request, agentId: partner }, scope);
    }
    : undefined;

  return { updateExternalAdmission:fresh=>{currentTools=[...tools.filter(d=>!d.mcpServerId&&!d.pluginMeta),...fresh.filter(d=>d.mcpServerId||d.pluginMeta)];}, signal: march7Requested ? desktopSignal : signal, quiesceExecution, takeDesktopImage, closeDesktop,
    ...(isolatedDesktop ? { desktopOperatorModel: isolatedDesktop.model } : {}),
    desktopBackgroundFailure: () => desktopBackgroundFailure,
    foregroundDesktopState: () => ({ observed: desktopObserved, stopped: desktopStopped, recoverable: desktopRecoverable }), toolContext,
    checkPermission: permissionCheck, routeDesktopObservation, toolOutputStore, agentExecutor, agentDefinitions: [], delegationRouting };
}
