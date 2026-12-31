import { isPublicQueryTool } from "../../../platform/settings/search-backend-filter";
import { extractLastUserQuery } from "../../../tooling/registry/tool-context";
import { desktopToolId, parseDesktopAction } from "../desktop-control-owner";
import { registeredDesktopControl } from "../desktop-control-tool";
import { DESKTOP_OPERATOR_CONTROLLER_PROMPT, DESKTOP_OPERATOR_TASK_LIMIT } from "../desktop-operator-request";
import { createHash } from "node:crypto";
import type { ConversationMode } from "../../../../shared/chat-types";
import type { FireflyRunOptions } from "../firefly-agent";
import { stablePromptFingerprint, type PromptLayers } from "../../../model/prompt/prompt-layers";
import { toolRegistry, type ToolDefinition } from "../../../tooling/registry/tool-registry";
import type { VendorConfig, ChatMessage } from "../../../model/providers/types";
import { vendorConfigFromSettings } from "../../../model/providers/vendor-config";
import { prepareAgentRunRecovery } from "../../loop/run-recovery";
import * as recoveryImplementation from "../../loop/run-recovery";
import type {PrepareWorkCodeRecoveryState, PreparedWorkCodeRecoveryState} from "../../loop/work-code-recovery-types";
import {isWorkCodeMode} from "../../loop/run-continuity";
import { getAgentRunStore, type AgentRunRequestSnapshot } from "../../loop/run-store";
import { appendRunFact, materializeAgentLoopStartTranscript, buildAgentLoopPromptLayers } from "./prompt-builder";
import { resolveHarnessTier } from "../../loop/turn-meter";
import { preparePlanRunContext } from "./plan-lifecycle";
import { assertPlanForRun, getApprovedPlan, getPlanState, isToolAllowedInPlan } from "../../tools/plan-mode";
import { app } from "electron";
import { logger, LogTag } from "../../../base/logging/logger";

const restrictedGitIds = new Set([
  "git_status", "git_init", "git_commit", "git_switch_branch", "git_push", "git_revert",
]);

export function filterToolsForConversationMode(
  conversation: ConversationMode | undefined,
  available: ToolDefinition[],
): ToolDefinition[] {
  return conversation === "code" ? available : available.filter(definition => !restrictedGitIds.has(definition.id));
}

async function narrowCodeWritePilotTools(enabled: readonly ToolDefinition[]): Promise<ToolDefinition[]> {
  const { isOrdinaryFileWriter } = await import("../../tools/fs-tools");
  return enabled.filter(isOrdinaryFileWriter);
}

function fingerprint(payload: unknown): string {
  const hash = createHash("sha256");
  return hash.update(JSON.stringify(payload)).digest("hex");
}

/** The provider's current canonical projection is selected by its own Main memory owner.
 * Old arbitrary notebook text (including IDs/activeForm) is not an authorized source.
 * Carry only bounded, structured progress from a currently visible verified notebook pair.
 * The model sees the actual currently authorized history separately and may rebuild labels. */
function authorizedRecoveryTodos(messages:readonly ChatMessage[], evidence:import("../../loop/work-code-recovery-types").WorkCodeRecoveryEvidence):import("../../loop/types").TodoItem[] {
  const calls=new Set(evidence.toolResults.filter(row=>row.toolName==="update_todo"&&row.outcome==="success").map(row=>row.toolCallId));
  for(let i=messages.length-1;i>=0;i--){
    const result=messages[i];
    if(result.role!=="tool"||!result.toolCallId||!calls.has(result.toolCallId)||typeof result.content!=="string")continue;
    const id=result.toolCallId;
    if(messages.filter(m=>m.role==="tool"&&m.toolCallId===id).length!==1
      ||messages.flatMap(m=>m.toolCalls??[]).filter(call=>call.id===id&&call.name==="update_todo").length!==1)continue;
    try{
      const pair=JSON.parse(result.content);
      if(pair.outcome!=="success"||typeof pair.output!=="string")return [];
      const items=JSON.parse(pair.output)?.items;
      if(!Array.isArray(items)||items.length>100)return [];
      const valid=new Set(["pending","in_progress","completed","cancelled"]);
      if(items.some(item=>!item||!valid.has(item.status)))return [];
      return items.map((item,index)=>({id:"recovery-step-"+(index+1),content:"历史任务进度 "+(index+1)+"（按当前授权对话重新整理）",status:item.status}));
    }catch{return []}
  }
  return [];
}

function continuationOwnerCurrent(config:FireflyRunOptions):boolean {
  const owner=config.workCodeContinuation;
  return !!owner&&isWorkCodeMode(config.conversationMode)&&config.executionMode==="work"&&!config.privateSide&&!config.workspaceAutoPermit
    &&!!config.memoryRun&&!config.codeWritePilot&&!config.controlledResponses&&!config.channelToolsOnly&&!config.usagePluginId&&!config.desktopOperatorRequest
    &&!!config.transcriptSink&&!!config.workspaceAuthority&&config.workspaceAuthority.binding.bindingId===owner.workspaceBindingId
    &&config.workspaceAuthority.binding.workspaceRoot===config.resolvedWorkspaceRoot&&config.workspaceAuthority.directoryCurrent()&&owner.current();
}

function snapshotAgentLoopRequest(
  config: FireflyRunOptions,
  layers: PromptLayers,
  available: ToolDefinition[],
): AgentRunRequestSnapshot {
  return {
    provider: config.settings.provider,
    model: config.settings.model,
    contextWindowTokens: config.settings.contextWindowTokens,
    ...(config.settings.reasoning ? { reasoning: JSON.stringify(config.settings.reasoning) } : {}),
    ...(config.conversationMode ? { mode: config.conversationMode } : {}),
    promptFingerprint: stablePromptFingerprint(layers),
    toolSchemaFingerprint: fingerprint(available.map(definition => ({
      id: definition.id, description: definition.description, schema: definition.inputSchema,
    })).sort((a, b) => a.id.localeCompare(b.id))),
    enabledToolIds: available.map(definition => definition.id).sort(),
    ...(config.resolvedWorkspaceRoot ? { workspaceRoot: config.resolvedWorkspaceRoot } : {}),
    ...(continuationOwnerCurrent(config)?{workCodeRecoveryEligible:true,workspaceBindingId:config.workCodeContinuation!.workspaceBindingId,canonicalIncarnation:config.workCodeContinuation!.canonicalIncarnation,
      canonicalUserEntryId:config.workCodeContinuation!.canonicalUserEntryId,canonicalUserTurnId:config.workCodeContinuation!.canonicalUserTurnId,canonicalUserRevision:config.workCodeContinuation!.canonicalUserRevision}:{}),
  };
}

export interface PreparedAgentLoopRun {
  initialState?: import("../../loop/types").AgentState;
  runStore: ReturnType<typeof getAgentRunStore>;
  foregroundDesktopRecovery?: boolean;
  foregroundDesktopGoal?: string;
  desktopOperatorBlocked?: string;
  recovered?: ReturnType<typeof prepareAgentRunRecovery>|PreparedWorkCodeRecoveryState;
  ordinaryContinuation?: true;
  runMessages: ChatMessage[];
  systemPrompt: string;
  agentLoopPromptLayers: PromptLayers;
  promptLayers: ReturnType<typeof buildAgentLoopPromptLayers>;
  tools: ToolDefinition[];
  vendorConfig: VendorConfig;
  planState: Awaited<ReturnType<typeof preparePlanRunContext>>["planState"];
  queuedApprovedPlan?: NonNullable<ReturnType<typeof getApprovedPlan>>;
  approvedPlan?: NonNullable<ReturnType<typeof getApprovedPlan>>;
  messageId: string;
  runId: string;
  threadId: string;
}

export async function prepareAgentLoopRun(
  config: FireflyRunOptions,
  signal: AbortSignal,
  settings: { deferApprovedPlanUntilLease?: boolean } = {},
): Promise<PreparedAgentLoopRun> {
  const responseId = `msg-${Date.now()}`;
  const executionId = config.runId;
  if (!executionId) throw new Error(
    "[AgentLoopAdapter] options.runId is required. FireflyAgent.runWithEvents must populate it before invoking the adapter.",
  );
  const conversationId = config.conversationId ?? "default";
  const store = getAgentRunStore(app.getPath("userData"));
  const requested = config.resumeFromRunId?store.get(config.resumeFromRunId):null;
  const desktopResume=!!(requested?.foregroundDesktopObserved||typeof requested?.foregroundDesktopGoal==="string");
  const ordinaryResume=!!config.resumeFromRunId&&!desktopResume;
  if(ordinaryResume){
    signal.throwIfAborted();
    if(!continuationOwnerCurrent(config)||config.workCodeContinuation?.sourceRunId!==config.resumeFromRunId||!config.workCodeContinuation?.readEvidence
      ||store.getLatestWorkCodeRecovery(conversationId,config.conversationMode??"")?.runId!==config.resumeFromRunId)throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
  }
  if(config.conversationMode==="code")assertPlanForRun(conversationId,config.workspaceAuthority);
  const queuedApprovedPlan = settings.deferApprovedPlanUntilLease && config.conversationMode === "code"
    ? getApprovedPlan(conversationId) : undefined;
  // Capture the approval identity without journalling its execution instructions while the run is queued.
  const isMarch7Request = config.desktopOperatorRequest !== undefined;
  const planRun: Awaited<ReturnType<typeof preparePlanRunContext>> = isMarch7Request
    ? { planState: config.conversationMode === "code" ? getPlanState(conversationId) : undefined }
    : queuedApprovedPlan
      ? { planState: "EXECUTING" } : await preparePlanRunContext({ mode: config.conversationMode, threadId: conversationId, authority:config.workspaceAuthority });
  const { planState: plannedState, planFact, planContextBlock,approvedPlan } = planRun;
  logger.info(LogTag.Runtime, `starting harness run, mode=${config.conversationMode ?? "work"}${plannedState ? ` plan=${plannedState}` : ""}`);
  const vendor: VendorConfig = vendorConfigFromSettings(config.settings);
  const enabled = config.workspaceAutoPermit?.tools ?? config.capabilities?.tools ?? config.tools ?? toolRegistry.getEnabledTools();
  const candidates = config.foregroundPublicQuery === true && !config.channelToolsOnly && !config.usagePluginId && !config.workspaceAutoPermit && config.approvals !== "refuse"
    ? enabled : enabled.filter(definition => !isPublicQueryTool(definition.id));
  const captured = config.codeWritePilot ? await narrowCodeWritePilotTools(candidates) : candidates;
  // Plan revalidation can turn a previously approved run back into a draft
  // after build-options captured its tool list. Apply the same read-only filter.
  const available = plannedState === "PLAN_DISCUSSING" || plannedState === "PLAN_REVIEW"
    ? captured.filter(isToolAllowedInPlan) : [...captured];
  if (config.desktopOperatorRequest !== undefined) {
    const objective = config.desktopOperatorRequest.trim();
    const desktop = available.find(tool => tool.id === desktopToolId && !tool.pluginMeta);
    const installed = desktop && registeredDesktopControl(desktop);
    const nativeMode = installed?.owner.selectedMode("march7");
    let blocked: string | undefined;
    if (!objective || objective.length > DESKTOP_OPERATOR_TASK_LIMIT)
      blocked = "三月七没有操作桌面：请明确给出一项简短的桌面任务。";
    else if ((config.conversationMode !== "work" && config.conversationMode !== "code") || config.executionMode !== "work" || config.resumeFromRunId
      || config.channelToolsOnly || config.usagePluginId || config.controlledResponses || config.memoryRun
      || config.workspaceAutoPermit || config.approvals === "refuse" || config.desktopControlTargetSignal?.aborted !== false
      || !config.isDesktopControlCurrent?.() || !installed
      || !installed.available("march7") || nativeMode !== "background"
      || toolRegistry.getById(desktopToolId) !== desktop || app.isPackaged !== false)
      blocked = "三月七没有操作桌面：当前会话没有可用的桌面控制。";
    else {
      try {
        if (!Number.isSafeInteger(config.settings.contextWindowTokens)
          || config.settings.contextWindowTokens < 1_024) throw Error("DESKTOP_OPERATOR_INVALID_WINDOW");
        const endpoint = new URL(vendor.baseUrl);
        const local = ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname);
        if (endpoint.username || endpoint.password || endpoint.hash
          || (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")))
          throw Error("DESKTOP_OPERATOR_MODEL_ENDPOINT");
      } catch {
        blocked = "三月七没有操作桌面：请选择窗口容量已知且地址安全的模型。";
      }
    }
    const narrow: ToolDefinition[] = !blocked && desktop && installed ? [{
      ...desktop,
      isAvailable: () => installed.available("march7"),
      description: "三月七的后台桌控。先 observe；只操作本次选定窗口，click、type、key 使用最新 elementRef，scroll 用 direction/amount。带最新 snapshotId。控件如声明 actions，只执行其中列出的动作。exact_text_readback 表示原控件已读回并核对完整输入，其他结果不能当作读回成功。不自动换窗或切换到前台。结束调用 finish。",
      inputSchema: { type: "object", required: ["kind"], properties: {
        kind: { type: "string", enum: ["observe", "select_window", "click", "type", "key", "scroll", "finish"] },
        snapshotId: { type: "string" }, text: { type: "string" }, key: { type: "string" },
        elementRef: { type: "string" }, direction: { type: "string", enum: ["up", "down"] }, amount: { type: "integer" },
      } },
      validateArgs: args => {
        const step = parseDesktopAction(args);
        const valid = ((args.kind === "observe" || args.kind === "finish" || args.kind === "select_window") && Object.keys(args).length === 1)
          || (!!step && (step.kind === "scroll" || "elementRef" in step));
        return valid ? { valid: true } : { valid: false, message: "三月七不接收这项桌面动作" };
      },
    }] : [];
    const system = DESKTOP_OPERATOR_CONTROLLER_PROMPT;
    const stable: PromptLayers = { stablePrefix: system, mode: "work" };
    const messages: ChatMessage[] = [{ role: "user", content: objective.slice(0, DESKTOP_OPERATOR_TASK_LIMIT) }];
    const snapshot = snapshotAgentLoopRequest({ ...config, resolvedWorkspaceRoot: undefined }, stable, narrow);
    store.create({ conversationId, runId: executionId, messages, request: { ...snapshot, isolatedDesktopOperator: "march7" } });
    return { threadId: conversationId, runId: executionId, messageId: responseId,
      planState: plannedState, vendorConfig: vendor, tools: narrow,
      ...(blocked ? { desktopOperatorBlocked: blocked } : {}),
      promptLayers: { ...stable, usageParts: { personaContent: system, toolLayerContent: "" } },
      agentLoopPromptLayers: stable, systemPrompt: system, runMessages: messages, runStore: store,
    };
  }
  let restoration: ReturnType<typeof prepareAgentRunRecovery> | undefined;
  let ordinaryRestoration:PreparedWorkCodeRecoveryState|undefined;
  let foregroundDesktopRecovery = false;
  let foregroundDesktopGoal: string | undefined;
  if (ordinaryResume) {
    const stored=store.getLatestWorkCodeRecovery(conversationId,config.conversationMode??"");
    if(!stored||stored.runId!==config.resumeFromRunId||!continuationOwnerCurrent(config))throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
    const evidence=await config.workCodeContinuation!.readEvidence!();
    signal.throwIfAborted();
    if(!continuationOwnerCurrent(config)||store.getLatestWorkCodeRecovery(conversationId,config.conversationMode??"")?.runId!==stored.runId)throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
    // Lane2 owns effect recovery. Until its contract implementation is present, never fall back to provider history.
    const recover=(recoveryImplementation as Partial<{prepareWorkCodeRecoveryState:PrepareWorkCodeRecoveryState}>).prepareWorkCodeRecoveryState;
    if(!recover)throw Error("AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE");
    const {runId,conversationId:ownerConversation,status,rounds,cache,toolCalls,recoveryReason,resumedFromRunId,state}=stored;
    ordinaryRestoration=recover({runId,conversationId:ownerConversation,status,rounds,cache,toolCalls,recoveryReason,resumedFromRunId,
      state:{todoItems:authorizedRecoveryTodos(config.messages,evidence),uncertainEffects:state.uncertainEffects,
        completedEffectKeys:state.completedEffectKeys,priorCompletedEffectKeys:state.priorCompletedEffectKeys,pendingShellJobIds:state.pendingShellJobIds}},evidence);
  } else if (config.resumeFromRunId) {
    const stored = store.get(config.resumeFromRunId!);
    if (!stored || stored.conversationId !== conversationId) throw new Error("AGENT_RUN_RECOVERY_NOT_FOUND");
    if (stored.foregroundDesktopObserved === true || typeof stored.foregroundDesktopGoal === "string") {
      const desktop = available.find(t => t.id === desktopToolId && !t.pluginMeta);
      if (!desktop || desktop !== toolRegistry.getById(desktopToolId) || !desktop.isAvailable?.()
        || registeredDesktopControl(desktop)?.owner.selectedMode() !== "foreground")
        throw new Error("AGENT_RUN_DESKTOP_RECOVERY_NOT_CURRENT");
      foregroundDesktopGoal = typeof stored.foregroundDesktopGoal === "string" ? stored.foregroundDesktopGoal
        : extractLastUserQuery(stored.messages.filter(m => m.visibility !== "internal")).slice(0, 2400);
      foregroundDesktopRecovery = !!config.conversationMode && !!config.isDesktopControlCurrent?.()
        && store.getLatestInterrupted(conversationId, config.conversationMode)?.runId === stored.runId;
      if (!foregroundDesktopRecovery) throw new Error("AGENT_RUN_DESKTOP_RECOVERY_NOT_CURRENT");
    }
    restoration = prepareAgentRunRecovery(stored, {
      workspaceRoot: config.resolvedWorkspaceRoot,
      provider: config.settings.provider,
      model: config.settings.model,
      enabledToolIds: available.map(definition => definition.id),
    });
  }
  const inherited = config.canonicalRecovery;
  if (inherited && inherited.conversationId !== conversationId) throw Error("RECOVERY_CONVERSATION_MISMATCH");
  const recoveryState=ordinaryRestoration??restoration;
  const initialState = recoveryState?.state ?? (inherited?.effects.length ? { todoItems: [], uncertainEffects: [] } : undefined);
  if (initialState && inherited && !ordinaryResume) {
    const known = new Set(initialState.uncertainEffects.map(e => e.id));
    for (const effect of inherited.effects) if (!known.has(effect.id)) {
      initialState.uncertainEffects.push({ ...effect }); known.add(effect.id);
    }
  }
  const incoming = config.messages.at(-1);
  const history = restoration
    ? [...restoration.messages, ...(incoming?.role === "user" ? [{ ...incoming }] : [])]
    : config.messages;
  const ordinaryTask = (config.conversationMode === "code" || config.conversationMode === "work") &&
    !config.channelToolsOnly && !config.usagePluginId && !config.workspaceAutoPermit;
  const context = [config.recoveryContext, recoveryState?.recoveryContext, ordinaryTask ? undefined : planContextBlock].filter(Boolean).join("\n\n");
  const assembled = buildAgentLoopPromptLayers(context ? { ...config, recoveryContext: context } : config);
  let transcript = materializeAgentLoopStartTranscript({
    messages: history, runId: executionId,
    runtimeContext: assembled.runtimeContext, initialState: recoveryState?.state,
    kind: recoveryState ? "recovery" : "run_start",
  });
  if (ordinaryTask && planFact) transcript = appendRunFact(transcript, executionId, "plan_state", planFact);
  else if (ordinaryTask && plannedState === "NORMAL" && history.some(message => message.internal?.kind === "plan_state"))
    transcript = appendRunFact(transcript, executionId, "plan_state", "[PLAN_STATE]\nNORMAL\n历史计划不是当前批准，不应据此恢复计划操作。");
  if (ordinaryTask) {
    const tier = resolveHarnessTier(config.settings, config.settings.harnessTier);
    const guidance = tier === "frontier"
      ? "Frontier：先复用现有证据，明确的单步任务直接完成；必要时才分解任务。"
      : "Standard：先厘清步骤和范围，只读取必要片段，复用已有结果，操作后核对；明确的单步任务直接完成。";
    transcript = appendRunFact(transcript, executionId, "effort_policy", "[EFFORT_POLICY]\n" + guidance);
  }
  const stable: PromptLayers = {
    stablePrefix: assembled.stablePrefix,
    ...(assembled.sessionPrefix ? { sessionPrefix: assembled.sessionPrefix } : {}),
    ...(assembled.mode ? { mode: assembled.mode } : {}),
  };
  const system = stable.stablePrefix;
  if(ordinaryResume&&!continuationOwnerCurrent(config))throw Error("AGENT_RUN_RECOVERY_NOT_CURRENT");
  store.create({
    conversationId, runId: executionId, messages: transcript,
    request: snapshotAgentLoopRequest(config, stable, available),
    ...(initialState ? { state: initialState } : {}), ...(recoveryState ? { cache: recoveryState.cache } : {}),
    ...(config.resumeFromRunId ? { resumedFromRunId: config.resumeFromRunId, foregroundDesktopGoal } : {}),
  });
  return {
    threadId: conversationId, runId: executionId, messageId: responseId,
    planState: plannedState, vendorConfig: vendor, tools: available,
    ...(queuedApprovedPlan ? { queuedApprovedPlan } : {}),
    ...(approvedPlan?{approvedPlan}:{}),
    promptLayers: assembled, agentLoopPromptLayers: stable, systemPrompt: system,
    runMessages: transcript,
    ...(initialState ? { initialState } : {}), ...(recoveryState ? { recovered: recoveryState } : {}),
    ...(continuationOwnerCurrent(config)?{ordinaryContinuation:true as const}:{}),
    ...(foregroundDesktopRecovery ? { foregroundDesktopRecovery, foregroundDesktopGoal } : {}),
    runStore: store,
  };
}

/** Called only after the ordinary Code owner has the existing repository lease. */
export async function admitQueuedPlanAtDispatch(
  config: FireflyRunOptions, prepared: PreparedAgentLoopRun, signal: AbortSignal,
): Promise<Pick<PreparedAgentLoopRun, "planState" | "runMessages" | "tools"|"approvedPlan">> {
  const { threadId, runId, queuedApprovedPlan: expected, runStore } = prepared;
  if (!expected || getApprovedPlan(threadId) !== expected) throw new Error("PLAN_APPROVAL_NOT_CURRENT");
  const { planState, planFact } = await preparePlanRunContext({ threadId, mode: "code", authority:config.workspaceAuthority });
  signal.throwIfAborted();
  assertPlanForRun(threadId,config.workspaceAuthority);
  if (!planFact || planState === "EXECUTING" && getApprovedPlan(threadId) !== expected)
    throw new Error("PLAN_APPROVAL_NOT_CURRENT");
  const tools = planState === "EXECUTING" ? prepared.tools : prepared.tools.filter(isToolAllowedInPlan);
  const runMessages = appendRunFact(prepared.runMessages, runId, "plan_state", planFact);
  runStore.checkpoint(runId, { messages: runMessages, request: snapshotAgentLoopRequest(config, prepared.agentLoopPromptLayers, tools) });
  return { planState, tools, runMessages,...(planState==="EXECUTING"?{approvedPlan:expected}:{}) };
}
