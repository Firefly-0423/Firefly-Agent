import { ordinaryCapability } from "./companion-capability";
import {childSectionSessionId} from "../loop/child-model-section";
import { getLiveChildControls } from "../tasks/live-child-controls";
import { getStorageContext } from "../../base/storage/storage-context";
import { createHash, randomUUID } from "node:crypto";
import { createBackgroundMemoryIngressIssuer, type BackgroundMemoryPreparedRun } from "../memory-runtime/background-memory-ingress";
import type { MainMemoryRun } from "../memory-runtime/main-memory-runtime";
import { getAgentRunStore, type AgentRunStore } from "../loop/run-store";
import type { TranscriptSink } from "../loop/transcript-sink";
import { DEFAULT_AGENT_LOOP_CONFIG } from "../loop/types";
import { DELEGATED_BUILTINS } from "../loop/delegation-contract";
import type { TaskSession, TaskSessionStatus, TaskDelegationPresentation, TaskTranscriptMessage } from "../../../shared/task-session";
import type { TaskSessionStore } from "../tasks/task-session-store";
import type { TaskCharacterLease } from "../tasks/task-character-pool";
import type { ChildSessionResult, ChildSessionParent, DelegationScope } from "./child-session-types";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ToolContext } from "../../tooling/registry/tool-context";
import type { AgentLoopConfig, AgentLoopResult } from "../loop/types";
import type { ChatMessage } from "../../model/providers/types";
import { resolveRunContextCapacity } from "../../model/config/ollama-show";
import { runAgentLoop } from "../loop/agent-loop";
import { projectTaskTraceEvent } from "./task-events";
import { createTaskTraceBuffer } from "./task-trace-buffer";
import { settleChildExecution } from "./child-run-lifecycle";
import type { TaskWriteEvidence, ModelExecutionEvent } from "../../../shared/agent-execution-evidence";
import type { PromptLayers } from "../../model/prompt/prompt-layers";
import { runAsSubagent } from "../../base/storage/usage-attribution";
import { withSpan, type ExecutionPrimitive } from "../../base/telemetry";

export function buildChildPromptLayers(parent: ChildSessionParent, profilePrompt: string): PromptLayers {
  const workspace = parent.resolvedWorkspaceRoot
    ? `可信工作目录：${parent.resolvedWorkspaceRoot}`
    : "当前没有绑定工作目录。";
  return {
    stablePrefix: profilePrompt,
    runtimeContext: `${workspace}\n会话模式：${parent.mode}`,
    mode: parent.mode,
  };
}

function resolveChildPrimitive(agentId: string): ExecutionPrimitive {
  const ordinary = ordinaryCapability(agentId);
  if (ordinary) return ordinary;
  const normalized = agentId.toLowerCase();
  if (normalized.includes("research")) return "researcher";
  if (normalized.includes("review")) return "independent_reviewer";
  if (normalized.includes("desktop") || normalized.includes("march7")) return "desktop_operator";
  if (normalized.includes("compact")) return "compaction";
  return "coder";
}

/** Runs a child session; its model requests count under the sub-agent feature of the parent conversation. */
export function runChildSession(input: Parameters<typeof runChildSessionInner>[0]): Promise<ChildSessionResult> {
  const primitive = resolveChildPrimitive(input.session.agent.id);
  return runAsSubagent(() => withSpan({
    kind: "subagent",
    primitive,
    name: `subagent.${primitive}`,
    sessionId: input.parent.parentConversationId,
    runId: input.session.childRunId,
    agentName: input.session.agent.id,
    signal: input.parent.signal,
  }, async (span) => {
    const result = await runChildSessionInner(input);
    if (result.status === "cancelled") {
      span.end({ status: "cancelled", errorType: "cancelled" });
    } else if (result.status === "failed") {
      span.end({ status: "error", errorType: result.error?.code ?? "child_failed" });
    }
    return result;
  }), { primitive, agentId: input.session.agent.id });
}

async function runChildSessionInner(input: {
  parent: ChildSessionParent;
  store: TaskSessionStore;
  session: TaskSession;
  prompt: string;
  description: string;
  systemPrompt: string;
  /** Stable agent role only; previous-model skill contents are not transferred. */
  publicRolePrompt?: string;
  tools: ToolDefinition[];
  config: Partial<AgentLoopConfig>;
  lease: TaskCharacterLease | null;
  delegationScope?: DelegationScope;
  recoverRunId?: string;
  runLoop?: typeof runAgentLoop;
  runStore?: AgentRunStore;
  onLifecycle?: (event: TaskDelegationPresentation) => void;
}): Promise<ChildSessionResult> {
  const { parent, store, session, lease } = input;
  // TaskSession is the durable display/audit trail, including pre-SMH history.
  // Only the current instruction seeds Harness/S; preserve older audit bytes
  // independently instead of replacing them with this run's scoped checkpoint.
  let auditPrefix = parent.backgroundMemory ? structuredClone(session.messages) : undefined;
  const controller = new AbortController();
  const signal = parent.signal ? AbortSignal.any([parent.signal, controller.signal]) : controller.signal;
  const coordinator = parent.executionCoordinator;
  const partnerName = lease?.nickname ?? session.agent.id;
  const toolContext: ToolContext = {
    userQuery: input.prompt, conversationId: parent.parentConversationId, runId: session.childRunId,
    ownerSessionId: session.id,
    caller: { partnerId: session.agent.id, partnerName },
    signal, resolvedWorkspaceRoot: parent.resolvedWorkspaceRoot, mode: parent.mode,
    permissionMode: parent.permissionMode,
    fileAccessLevel: parent.fileAccessLevel,
    workReadScopes: parent.workReadScopes,
    revalidateToolPermission: parent.revalidateToolPermission,
    ...(coordinator ? { execution: { coordinator, scope: { workspaceId: coordinator.workspaceId, parentRunId: parent.parentRunId,
      groupId: input.delegationScope?.groupId ?? parent.groupId ?? parent.parentRunId, agentId: session.agent.id, childRunId: session.childRunId,
      toolCallId: input.delegationScope?.toolCallId ?? session.childRunId } } } : {}),
  };
  const presentation = lease ? {
    invocationId: session.childRunId, taskId: session.id, description: input.description,
    nickname: lease.nickname, assetFileName: lease.assetFileName,
  } : null;
  const liveScope=parent.liveChild?.workspace;
  const live=parent.liveChild && liveScope?.binding.bindingId && liveScope.directoryCurrent()
    && liveScope.binding.workspaceRoot===parent.resolvedWorkspaceRoot && parent.fileAccessLevel
    ? getLiveChildControls(store).start({
      taskId:session.id,childRunId:session.childRunId,parentSessionId:parent.parentConversationId,mode:parent.mode,
      workspaceRoot:liveScope.binding.workspaceRoot,bindingId:liveScope.binding.bindingId,current:liveScope.directoryCurrent,
      parentFileAccessLevel:parent.fileAccessLevel,fileAccessLevel:parent.fileAccessLevel,parentLevel:parent.liveChild.parentLevel,
      ...(ordinaryCapability(session.agent.id)==="researcher"?{roleFileAccessCeiling:"read-only" as const}:{}),
      description:input.description,agentId:session.agent.id,modelProfileId:session.agent.savedModelProfileId,
    },parent.liveChild.knowsModel):undefined;
  let liveStatus:Exclude<TaskSessionStatus,"running">="failed";
  let prepared: BackgroundMemoryPreparedRun | undefined, memoryRun: MainMemoryRun | undefined, sink: TranscriptSink | undefined;
  let currentSeed=input.prompt;
  let segmentStop:(()=>void)|undefined;
  function observeSegmentSignal(current:AbortSignal):void {
    const stop=()=>controller.abort(current.reason);
    current.addEventListener("abort",stop,{once:true});
    segmentStop=()=>current.removeEventListener("abort",stop);
    if(current.aborted)stop();
  }
  let runStore: AgentRunStore | undefined, active = true, executionQuiesced = false;
  // The decision and the executor use the same live child identity, role and selected directory.
  const currentLevel=()=>live?.level() ?? parent.fileAccessLevel;
  Object.defineProperty(toolContext,"fileAccessLevel",{get:currentLevel,enumerable:true});
  Object.defineProperty(toolContext,"permissionMode",{get:()=>!live||live.level()==="full"?parent.permissionMode:"normal",enumerable:true});
  const permissions=parent.bindChildPermissions?.(toolContext,input.tools,
    ()=>active&&!signal.aborted&&!prepared?.signal.aborted&&(!live||liveScope!.directoryCurrent()),currentLevel);
  if(permissions)Object.assign(toolContext,{workspaceAuthority:permissions.workspaceAuthority,delegatedFileRead:permissions.delegatedFileRead,
    guardWorkspaceFileResults:permissions.guardWorkspaceFileResults,revalidateToolPermission:permissions.revalidateToolPermission,
    ownerWorkspaceWriteEligible:permissions.ownerWorkspaceWriteEligible});
  if(!permissions&&live&&parent.liveChild)toolContext.revalidateToolPermission=(...args)=>
    liveScope!.directoryCurrent()&&parent.liveChild!.revalidate(live.level(),...args);
  const appendWrites = (writes: TaskWriteEvidence[]): void => {
    const current = store.get(session.id);
    if (!current || current.childRunId !== session.childRunId) return;
    store.checkpoint(session.id, { writes: [...(current.writes ?? []).filter(write => write.childRunId !== session.childRunId), ...writes] });
  };
  const appendExecutionEvent = (event: ModelExecutionEvent): void => {
    if (event.childRunId !== session.childRunId || event.parentRunId !== parent.parentRunId || event.agentId !== session.agent.id) return;
    const current = store.get(session.id);
    if (current?.childRunId === session.childRunId) store.checkpoint(session.id, { executionEvents: [...current.executionEvents ?? [], event] });
  };
  const traceBuffer = createTaskTraceBuffer(store, session.id);
  // Trace is observation data: a failure while saving it at the end must not replace the run result.
  const flushTrace = (): void => { try { traceBuffer.flush(); } catch { /* keep the run outcome */ } };
  const unsubscribeWrites = coordinator?.onChildWrites(session.childRunId, appendWrites);
  const unsubscribeConflict = coordinator?.onChildTerminated(session.childRunId, error => controller.abort(error));
  const unsubscribeModel = parent.modelExecutionRecorder?.subscribe(appendExecutionEvent);
  const executionEvidence = () => {
    if (coordinator) appendWrites(coordinator.getChildWrites(session.childRunId));
    const current = store.get(session.id);
    return {
      ...(coordinator ? { writes: (current?.writes ?? []).filter(write => write.childRunId === session.childRunId) } : {}),
      ...(parent.modelExecutionRecorder ? { executionEvents: (current?.executionEvents ?? []).filter(event => event.childRunId === session.childRunId) } : {}),
    };
  };
  const drain = (close: () => Promise<void>) => coordinator
    ? settleChildExecution({ coordinator, childRunId: session.childRunId, close }) : close();
  const originalLedgerId=session.childRunId;
  let ledgerId=originalLedgerId;
  const closeCanonicalRun = async (interrupted: boolean): Promise<void> => {
    if (interrupted) controller.abort();
    if (interrupted) await sink?.closeInterruption({ reason: "user_cancel", runSession: runStore?.get(ledgerId) ?? null });
    await sink?.checkpoint();
    // Memory close also drains genuine prepared SDK operations that outlive cancellation.
    await memoryRun?.close(); await prepared?.close();
  };
  const source = {};
  const issuer = createBackgroundMemoryIngressIssuer({ entry: "child", isCurrent: candidate => active && candidate === source });
  try {
    signal.throwIfAborted();
    // Persistent partners may use a different model than their parent. Resolve
    // this child's actual budget once, before opening memory or entering its loop.
    const capacity = await resolveRunContextCapacity({
      ...parent.vendorConfig, contextWindowTokens: input.config.contextWindowTokens,
    });
    const contextWindowTokens = capacity.tokens;
    signal.throwIfAborted();
    if (input.recoverRunId && !parent.backgroundMemory) store.checkpoint(session.id, { recoveryRunId: null });
    if (parent.backgroundMemory) {
      const ingress = issuer.capture({ source, sessionId: session.id, sourceKey: session.id, instructionText: input.prompt, signal });
      prepared = await parent.backgroundMemory.prepareBackgroundRun({ ingress, guardWorkspaceFileResults:permissions?.guardWorkspaceFileResults, modelProfileId: session.agent.savedModelProfileId,
        runId: session.childRunId, userTurnId: `${session.childRunId}-instruction`, assistantTurnId: `${session.childRunId}-assistant`,
        instructionText: input.prompt, signal, ...(input.recoverRunId ? { recoverRunId: input.recoverRunId } : {}), ...(parent.memoryRun ? { readParentGrant: parent.memoryRun } : {}),
        ...(parent.modelExecutionRecorder ? { createModelExecutionObserver: () => parent.modelExecutionRecorder!.observe({
          agentId: session.agent.id, parentRunId: parent.parentRunId, childRunId: session.childRunId, executionId: randomUUID(),
        }) } : {}),
      });
      observeSegmentSignal(prepared.signal);
      // A resolved Main host preparation has durably closed this exact prior run.
      if (input.recoverRunId) store.checkpoint(session.id, { recoveryRunId: null });
      memoryRun = await prepared.openMemoryRun({ settings: { ...parent.vendorConfig, contextWindowTokens,
        ...(capacity.source !== "legacy-policy" ? { ollamaRunCapacity: capacity } : {}) },
        messages: [{ role: "user", content: input.prompt }], runId: session.childRunId, conversationId: session.id,
        signal: prepared.signal, transcriptSink: prepared.transcriptSink, toolSystemContent: "", soulSystemBaseContent: input.systemPrompt,
        timeoutMs: input.config.modelRequestTimeoutMs ?? DEFAULT_AGENT_LOOP_CONFIG.modelRequestTimeoutMs });
      sink = memoryRun.bindSink(prepared.transcriptSink);
      runStore = input.runStore ?? getAgentRunStore(getStorageContext().dataRoot);
      const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      runStore.create({ conversationId: session.id, runId: session.childRunId, messages: [{ role: "user", content: input.prompt }],
        state: { todoItems: session.todoItems, uncertainEffects: session.uncertainEffects ?? [] }, request: {
          provider: parent.vendorConfig.provider, model: parent.vendorConfig.model,
          contextWindowTokens,
          mode: parent.mode, promptFingerprint: fingerprint(input.systemPrompt), toolSchemaFingerprint: fingerprint(input.tools.map(tool => [tool.id, tool.inputSchema])),
          enabledToolIds: input.tools.map(tool => tool.id).sort(), workspaceRoot: parent.resolvedWorkspaceRoot,
        } });
    }
    let effectiveProfile=session.agent.savedModelProfileId;
    const changeModel=async(id:string,round:number):Promise<import("../loop/types").SessionModelChange>=>{
      const resolve=parent.liveChild?.resolveModel;
      if(!live || !resolve || !liveScope?.directoryCurrent() || !liveScope.binding.bindingId)throw Error("SIDE_MODEL_UNAVAILABLE");
      const target=resolve(id);
      const destination=JSON.stringify(target);
      let activated=false;
      const validateCurrent=()=>{
        signal.throwIfAborted();
        if(!liveScope.directoryCurrent() || JSON.stringify(resolve(id))!==destination ||
          (activated ? live.currentModel()!==id : live.requestedModel()!==id))
          throw Error("SIDE_MODEL_UNAVAILABLE");
      };
      validateCurrent();
      const size=await resolveRunContextCapacity({...target.vendorConfig,contextWindowTokens:target.contextWindowTokens});
      validateCurrent();
      // This is the public assignment shown in the task inspector, not the parent's private
      // prompt, previous tool output, hidden reasoning, or an old provider's continuation ID.
      const seed=[input.description, `同一任务已完成 ${round} 个模型轮次。继续剩余工作，不重复已经执行的操作。`].join("\n");
      const messages:ChatMessage[]=[{role:"user",content:seed}];
      const oldLedger=runStore?.get(ledgerId);
      auditPrefix=structuredClone(store.get(session.id)?.messages ?? []);
      await sink?.checkpoint(); segmentStop?.();segmentStop=undefined;
      await memoryRun?.close();await prepared?.close();
      prepared=undefined;memoryRun=undefined;sink=undefined;
      if(parent.backgroundMemory){
        const section=randomUUID(), segmentSession=childSectionSessionId(originalLedgerId,section);
        const ingress=issuer.capture({source,sessionId:segmentSession,sourceKey:session.id,instructionText:seed,signal});
        // A new source/model pair cannot inherit the old provider's canonical transcript or parent read grant.
        prepared=await parent.backgroundMemory.prepareBackgroundRun({ingress,guardWorkspaceFileResults:permissions?.guardWorkspaceFileResults,modelProfileId:id,runId:section,
          userTurnId:section+"-instruction",assistantTurnId:section+"-assistant",instructionText:seed,signal,
          ...(parent.modelExecutionRecorder?{createModelExecutionObserver:()=>parent.modelExecutionRecorder!.observe({
            agentId:session.agent.id,parentRunId:parent.parentRunId,childRunId:session.childRunId,executionId:randomUUID()})}:{})});
        observeSegmentSignal(prepared.signal);
        memoryRun=await prepared.openMemoryRun({settings:{...target.vendorConfig,contextWindowTokens:size.tokens,
          ...(size.source!=="legacy-policy"?{ollamaRunCapacity:size}:{})},messages,runId:section,conversationId:segmentSession,
          signal:prepared.signal,transcriptSink:prepared.transcriptSink,toolSystemContent:"",soulSystemBaseContent:input.publicRolePrompt??"协助完成当前已授权任务。",
          timeoutMs:input.config.modelRequestTimeoutMs??DEFAULT_AGENT_LOOP_CONFIG.modelRequestTimeoutMs});
        sink=memoryRun.bindSink(prepared.transcriptSink);
        if(!oldLedger||!runStore)throw Error("SIDE_MODEL_LEDGER_UNAVAILABLE");
        runStore.create({conversationId:segmentSession,runId:section,messages,state:oldLedger.state,request:{
          ...oldLedger.request,activeChildSectionId:undefined,ownerChildRunId:originalLedgerId,
          provider:target.vendorConfig.provider,model:target.vendorConfig.model,contextWindowTokens:size.tokens}});
        const anchor=runStore.get(originalLedgerId);
        if(!anchor)throw Error("SIDE_MODEL_LEDGER_UNAVAILABLE");
        runStore.checkpoint(originalLedgerId,{request:{...anchor.request,activeChildSectionId:section}});
        ledgerId=section;
        // The previous section has settled completely before any tool from the new model can start.
        if(oldLedger.runId!==originalLedgerId)runStore.markTerminal(oldLedger.runId,"completed");
      }
      currentSeed=seed;validateCurrent();
      return {vendorConfig:target.vendorConfig,contextWindowTokens:size.tokens,messages,memoryRun,transcriptSink:sink,
        promptLayers:buildChildPromptLayers(parent,input.publicRolePrompt??"协助完成当前已授权任务。"),
        validateCurrent,activate(){validateCurrent();live.adoptModel(id);effectiveProfile=id;activated=true;}};
    };
    if (presentation) input.onLifecycle?.({ ...presentation, status: "running" });
    const promptLayers = buildChildPromptLayers(parent, input.systemPrompt);
    // Governance and the tool loop must share the child’s live state, including newly observed evidence.
    toolContext.signal = signal;
    const result = await (input.runLoop ?? runAgentLoop)({
      runId: session.childRunId, systemPrompt: promptLayers.stablePrefix, promptLayers,
      messages: parent.backgroundMemory ? [{ role: "user", content: input.prompt }] : session.messages as ChatMessage[], tools: input.tools, vendorConfig: parent.vendorConfig,
      config: { ...input.config, contextWindowTokens }, initialState: { todoItems: session.todoItems, uncertainEffects: session.uncertainEffects ?? [] },
      quiesceExecution: () => { executionQuiesced = true; controller.abort(); },
      ...(live ? {prepareSessionModelChange:(round:number)=>{const id=live.requestedModel();return id ? changeModel(id,round):undefined;},
        validateSessionModelSend:()=>{if(!liveScope?.directoryCurrent() || live.currentModel()!==effectiveProfile)throw Error("SIDE_MODEL_UNAVAILABLE");}}:{}),
      signal, toolContext, toolOutputStore: parent.toolOutputStore,
      ...(memoryRun ? { memoryRun, transcriptSink: sink } : {}),
      onToolsPlanned: events => runStore?.recordTools(ledgerId, events.map(event => ({ toolCallId: event.toolCallId, toolName: event.toolName, sideEffect: event.toolSideEffect, status: event.status }))),
      onToolLifecycle: event => runStore?.recordTool(ledgerId, { toolCallId: event.toolCallId, toolName: event.toolName, sideEffect: event.toolSideEffect, status: event.status }),
      onCompactionLifecycle: event => runStore?.recordCompaction(ledgerId, event),
      checkPermission: parent.checkPermission && (async (toolId,args,signal,origin)=>{
        const actor={...origin,agentId:session.agent.id,...(lease?.nickname?{agentName:lease.nickname}:{}),childRunId:session.childRunId};
        if(permissions?.checkPermission)return permissions.checkPermission(toolId,args,signal,actor);
        if(live && parent.liveChild)return liveScope!.directoryCurrent() && await parent.liveChild.check(live.level(),toolId,args,signal,actor);
        return parent.checkPermission!(toolId,args,signal,actor);
      }), includeInteractiveTools: parent.includeInteractiveTools,
      allowedBuiltinToolIds: new Set(DELEGATED_BUILTINS),
      onEvent: event => {
        const trace = projectTaskTraceEvent(event);
        if (trace) {
          traceBuffer.add(trace);
          live?.observe({...trace,...(event.type==="tool_start"?{toolCallId:event.toolCallId,toolName:event.toolName}:
            event.type==="tool_end"?{toolCallId:event.toolCallId}:{})});
        }
        if (event.type==="todo_update") live?.todos(event.items);
      },
      onCheckpoint: checkpoint => {
        runStore?.checkpoint(ledgerId, { messages: checkpoint.messages, state: checkpoint.state, toolOutputs: checkpoint.toolOutputs, rounds: checkpoint.rounds, cache: checkpoint.cache });
        store.checkpoint(session.id, {
          messages: auditPrefix ? [...auditPrefix, ...checkpoint.messages.slice(
            checkpoint.messages[0]?.role === "user" && checkpoint.messages[0]?.content === currentSeed ? 1 : 0,
          )] as TaskTranscriptMessage[] : checkpoint.messages as TaskTranscriptMessage[], todoItems: checkpoint.state.todoItems,
          uncertainEffects: checkpoint.state.uncertainEffects,
        });
      },
    });
    await drain(async () => {
      const mapped = coordinator?.getChildFailure(session.childRunId) ? { status: "failed" as const } : taskStatus(result);
      await closeCanonicalRun(mapped.status !== "completed");
    });
    const failure = coordinator?.getChildFailure(session.childRunId);
    const mapped = failure ? { status: "failed" as const, error: { code: failure.code, message: failure.message } } : taskStatus(result);
    const evidence = executionEvidence();
    runStore?.markTerminal(ledgerId, mapped.status);
    if(ledgerId!==session.childRunId)runStore?.markTerminal(session.childRunId,mapped.status);
    flushTrace();
    store.checkpoint(session.id, {
      status: mapped.status, resultText: result.finalAnswer, todoItems: result.finalState.todoItems,
      uncertainEffects: result.finalState.uncertainEffects, ...(mapped.error ? { error: mapped.error } : {}), completedAt: Date.now(),
    });
    liveStatus=mapped.status;
    if (presentation) input.onLifecycle?.({ ...presentation, status: mapped.status });
    return { taskId: session.id, status: mapped.status, text: result.finalAnswer, ...evidence, ...(mapped.error ? { error: mapped.error } : {}) };
  } catch (error) {
    const cancelledBeforeClosure = parent.signal?.aborted || (prepared?.signal ?? signal).aborted && !executionQuiesced;
    await drain(() => closeCanonicalRun(true));
    const failure = coordinator?.getChildFailure(session.childRunId);
    const status = failure ? "failed" : cancelledBeforeClosure ? "cancelled" : "failed";
    const taskError = failure ? { code: failure.code, message: failure.message } : {
      code: status === "cancelled" ? "TASK_CANCELLED" : "TASK_RUNTIME_ERROR", message: error instanceof Error ? error.message : String(error),
    };
    const evidence = executionEvidence();
    if(ledgerId!==session.childRunId && runStore?.get(ledgerId))runStore.markTerminal(ledgerId,status);
    if (runStore?.get(session.childRunId)) runStore.markTerminal(session.childRunId, status);
    flushTrace();
    store.checkpoint(session.id, { status, error: taskError, completedAt: Date.now() });
    liveStatus=status;
    if (presentation) input.onLifecycle?.({ ...presentation, status });
    return { taskId: session.id, status, text: taskError.message, error: taskError, ...evidence };
  } finally {
    // Even closure/persistence failures cannot release the role before real operations settle.
    try { await coordinator?.whenChildSettled(session.childRunId); await memoryRun?.close(); }
    finally {
      try { await prepared?.close(); }
      finally {segmentStop?.(); live?.finish(liveStatus); active = false; unsubscribeWrites?.(); unsubscribeConflict?.(); unsubscribeModel?.(); lease?.release(); }
    }
  }
}

function taskStatus(result: AgentLoopResult): { status: "completed" | "cancelled" | "failed"; error?: { code: string; message: string } } {
  const terminal = result.terminal?.status;
  if (terminal === "cancelled" || result.terminateReason === "cancelled") return { status: "cancelled" };
  if (terminal === "timeout" || result.terminateReason === "timeout") {
    return { status: "failed", error: { code: "TASK_TIMEOUT", message: "子任务超过执行时间上限" } };
  }
  if (terminal === "runtime_error" || result.terminateReason === "error") {
    return { status: "failed", error: { code: "TASK_RUNTIME_ERROR", message: result.finalAnswer || "子任务运行失败" } };
  }
  return { status: "completed" };
}
