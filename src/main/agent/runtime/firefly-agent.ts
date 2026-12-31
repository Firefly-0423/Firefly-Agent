import type { RunEvent, RunModelSettings } from "../loop/run-ports";
export type { RunEvent, RunModelSettings };
import type { BackgroundMemoryHost } from "../memory-runtime/background-memory-ingress";
import { randomUUID } from "node:crypto";
import { createPrivateSideTranscriptSection } from "../loop/transcript-sink";
import { AbstractAgent, type RunAgentInput } from "@ag-ui/client";
import { EventType, type BaseEvent } from "@ag-ui/core";
import { AgentRuntimeError } from "../../model/errors/agent-runtime-error";
import { AgentExecutionError, type RunPhase } from "./run-execution-status";
import { Observable } from "rxjs";
import { toolRegistry, type ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ToolCallResult } from "../../tooling/registry/tool-call-types";
import { vendorConfigFromSettings } from "../../model/providers/vendor-config";
import { getAdapterForConfig, type ChatMessage } from "../../model/providers";
import { runChatLoop } from "./chat-loop";
import type { RunCapabilities } from "./run-capabilities";
import { runAgentLoopWithAdapter } from "./agent-loop-adapter";
import type { MainMemoryRun } from "../memory-runtime/main-memory-runtime";
import { publicRunFailure } from "../../../shared/run-failure";
import {causeCodes} from "../../model/providers/error-chain";
import {verifiedWireHttpStatus} from "../../model/providers/wire-attempt";
import {ContextError} from "../../model/context/context-contracts";
import type { SocialAtom } from "../../knowledge/social/types";
import { ExecutionLedgerStore, type ExecutionLedger } from "../loop/execution-ledger";
import { perf } from "../../base/logging/perf-trace";
import { debugLog, flowLog } from "../../base/logging/agent-log";
import { requestUserClarification } from "../../platform/interaction/user-choice";
import type { ConversationMode } from "../../../shared/chat-types";
import type { FireflyRunTerminalResult, FireflyTerminalStatus } from "../../../shared/run-terminal";
import { emitStop, type RunLifecycleHooks } from "../loop/lifecycle-hooks";
import { createLive2dWorkRunTracker } from "./live2d-work-signal";
import { recordMessage, recordPluginCall } from "../../base/storage/token-usage-store";
import { runWithUsageAttribution, usageFeatureForMode } from "../../base/storage/usage-attribution";
import { withSpan, withTelemetrySuppressed } from "../../base/telemetry";
import { isSideWorkspaceTool } from "./side-workspace-tools";
import { isLiveSideChatLease, isPrivateSideSession, type SideChatLease } from "../../platform/interaction/side-chat-owner";

export type RunResult = {
  terminal?: FireflyRunTerminalResult;
  totalUsage?: { input: number; output: number };
  completionReason: "no_tool" | "timeout" | "max_rounds" | "tool_error";
  toolResults: import("../../tooling/registry/tool-call-types").ToolCallResult[];
  reply: string;
};

export type FireflyRunOptions = {
  /** Main-only conversational reply to a message whose relation to an interrupted task is unresolved. No agent loop, tools or task completion. */
  continuationConversationOnly?: true;
  foregroundPublicQuery?: true;
  /** Main-only private F0 admission. A structured clone cannot represent the original lease. */
  privateSide?: SideChatLease;
  // Main-only ordinary side options. Never serializable, and only applied at the shared round boundary.
  loadPrivateSideModelSettings?: () => Promise<FireflyRunOptions["settings"]>;
  prepareSessionModelChange?: import("../loop/types").AgentLoopInput["prepareSessionModelChange"];
  prepareRunEvidence?:import("../memory-runtime/run-evidence-source").PrepareRunEvidence;
  /** Host-only soft compaction override, never a physical provider cap. */
  targetCompactWindowTokens?: number;
  /** Host-owned lifecycle callbacks; never read from UI, prompts or plugins. */
  lifecycleHooks?: RunLifecycleHooks;
  /** Main-only: expose the live parent budget to an already bound local review. */
  publishLocalCodeReviewBudget?: (budget: import("../../model/context/task-model-budget").TaskModelBudget) => () => void;
  /** Supplied by desktop only; never serialized as part of a tool request. */
  isDesktopApprovalCurrent?: (senderId?: number) => boolean;
  isDesktopControlCurrent?: (senderId?: number) => boolean;
  /** Irreversible lifetime of the foreground target selected by trusted Main. */
  desktopControlTargetSignal?: AbortSignal;
  /** Main-owned explicit request from the current desktop Work turn only. */
  desktopOperatorRequest?: string;
  transcriptSink?: import("../loop/transcript-sink").TranscriptSink;
  pollRunAdjustments?: () => Promise<import("../loop/types").RunAdjustmentPoll> | undefined;
  onRunInsertionsCheckpointed?: () => void;
  onToolFinished?: (event: import("../loop/types").AgentLoopToolFinishedEvent) => void;
  signal?: AbortSignal;
  resolvedWorkspaceRoot?: string;
  workspaceAuthority?: import("../../tooling/registry/tool-context").WorkspaceRunAuthority|null;
  executionLedger?: ExecutionLedger;
  socialContext?: { enabled: true; conversationId: string; userTurnId: string; assistantTurnId: string; retrievedAtoms: SocialAtom[]; now: number; };
  requestUserClarification?: ( card: import("../../../shared/ask-clarification").AskClarificationCard, signal?: AbortSignal, ) => Promise<import("../../../shared/ask-clarification").AskUserAnswer>;
  /** Host only; never derived from renderer instructions or model messages. */
  canonicalRecovery?: { conversationId: string; effects: import("../loop/types").UncertainEffect[] };
  /** Only the active authenticated desktop Work/Code bridge can attach this process-live owner. */
  workCodeContinuation?: Readonly<{
    workspaceBindingId:string;
    canonicalIncarnation:string;
    canonicalUserEntryId:string;
    canonicalUserTurnId:string;
    canonicalUserRevision:number;
    current:()=>boolean;
    sourceRunId?:string;
    readEvidence?:()=>Promise<import("../loop/work-code-recovery-types").WorkCodeRecoveryEvidence>;
  }>;
  recoveryContext?: string;
  runtimeEnvironmentContext?: string;
  cleanMessages?: ChatMessage[];
  planWorkflowContext?: string;
  soulRuntimeContext?: string;
  soulSystemBaseContent: string;
  toolSystemContent: string;
  collectTurnPluginContext?: (input: { round: number; signal?: AbortSignal }) => Promise<string | undefined>;
  imageCaptionFallback?: () => Promise<ChatMessage[]>;
  permissionMode?: "normal" | "allow_all";
  interactiveTools?: boolean;
  /**
   * "refuse": an action that would need the user's approval is refused at once, with no approval card.
   * For runs nobody can answer from the desktop (plugin model.run), so they never wait on an approval.
   */
  approvals?: "prompt" | "refuse";
  /** Never resolve unlisted remote tools from the desktop registry. */
  channelToolsOnly?: true;
  /**
   * The plugin that started this run, for usage attribution, when the run is bound to a real session
   * (plugin model.run): counted as that plugin's call, not as a user message of the session's mode.
   */
  usagePluginId?: string;
  /** false keeps the run from delegating to partners: no agent executor and no delegate_agent tool. */
  allowDelegation?: boolean;
  /** Restricts agent-loop built-in tools (empty set disables all built-ins). */
  allowedBuiltinToolIds?: ReadonlySet<string>;
  /** Main-only strict workspace-auto run permit (test-injected; production never sets this). */
  workspaceAutoPermit?: import("../../tooling/registry/tool-context").WorkspaceAutoRunPermit;
  /** Main desktop only, not part of an AGUI renderer payload. */
  codeWritePilot?: import("./code-write-pilot-run").CodeWritePilotRun;
  /** Fresh mode-filtered candidates only for ordinary desktop cache-epoch transitions. */
  currentScopedExternalTools?:()=>readonly ToolDefinition[];
  refreshScopedExternalTools?:()=>readonly ToolDefinition[];
  capabilities?: RunCapabilities;
  tools?: ToolDefinition[];
  timeoutMs: number;
  localRetrieval?: import("../../tooling/registry/tool-context").LocalRetrievalAccess;
  workReadScopes?: import("../../../shared/chat-types").WorkReadScope[];
  conversationMode?: ConversationMode;
  executionMode?: AgentExecutionMode;
  conversationId?: string;
  messages: ChatMessage[];
  resumeFromRunId?: string;
  runId?: string;
  modelRequestTimeoutMs?: number;
  runTimeoutMs?: number;
  maxToolRounds?: number;
  maxParallelToolCalls?: number;
  settings: RunModelSettings;
  isControlledRunCurrent?:()=>boolean;
  controlledResponses?:import("./controlled-responses").ControlledResponsesRun;
  openMemoryRun?: (input: FireflyRunOptions) => Promise<MainMemoryRun>;
  backgroundMemory?: BackgroundMemoryHost;
  memoryRun?: MainMemoryRun;
};

export type FireflyRunResult = {
  terminal?: FireflyRunTerminalResult;
  localSettlement?: "memory-forget";
  socialContext?: FireflyRunOptions["socialContext"];
  executionMode?: AgentExecutionMode;
  soulPhaseReason?: "no_tool" | "max_rounds" | "timeout" | "tool_error";
  totalUsage?: { input: number; output: number };
  toolResults: ToolCallResult[];
  reply: string;
};

export type AbortDiagnostic = {
  diagnostics: Record<string, unknown>;
  userMessage: string;
  phase: AbortPhase;
  source: AbortSource;
};

export type AgentExecutionMode = "work" | "chat";
export type AbortSource = "user_cancelled" | "call_timeout" | "run_timeout" | "window_destroyed" | "upstream_cleanup";
export type AbortPhase = RunPhase | "decide" | "execute";
const ledgers = new ExecutionLedgerStore();

function safeTerminalError(error: unknown, message: string): Error {
  const visited = new Set<unknown>();
  while (error instanceof AgentExecutionError && error.cause instanceof Error && !visited.has(error)) { visited.add(error); error = error.cause; }
  const failure = publicRunFailure(error);
  // Public diagnosis only: the internal unknown-send outcome still prevents
  // replay. An HTTP status is evidence only when recorded by the real wire.
  const exposed = error instanceof ContextError && failure.code === "MEMORY_CONTEXT_SEND_UNKNOWN" && verifiedWireHttpStatus(error) !== undefined
    ? publicRunFailure({ code: "E_MODEL_HTTP_ERROR" }) : failure;
  return Object.assign(new Error(message), exposed);
}
function createRunId(): string { return `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }
function terminalFromCompletionReason(completionReason: "no_tool" | "max_rounds" | "timeout" | "tool_error" | undefined): FireflyRunTerminalResult {
  if (completionReason === "max_rounds") return { status: "timeout", reason: "max_rounds", externalEffectsMayContinue: true };
  if (completionReason === "timeout") return { status: "timeout", reason: "timeout", externalEffectsMayContinue: true };
  return { status: "success", externalEffectsMayContinue: false };
}
export function resolveExecutionMode(mode: unknown): AgentExecutionMode { return mode === "chat" ? "chat" : "work"; }

export function toAguiEvent(event: RunEvent): BaseEvent | undefined {
  const category = event.type;
  switch (category) {
    case "step_started": case "step_finished":
      return { type: category === "step_started" ? EventType.STEP_STARTED : EventType.STEP_FINISHED, stepName: event.stepName };
    case "tool_call_start": {
      const definition = toolRegistry.getById(event.toolCallName ?? "");
      return { type: EventType.TOOL_CALL_START, toolCallId: event.toolCallId, toolCallName: event.toolCallName, toolCallDisplayName: definition?.name };
    }
    case "tool_call_args": return { type: EventType.TOOL_CALL_ARGS, toolCallId: event.toolCallId, delta: event.delta };
    case "tool_call_result": return { type: EventType.TOOL_CALL_RESULT, toolCallId: event.toolCallId, messageId: event.messageId, content: event.content, status: event.status } as BaseEvent;
    case "tool_call_end": return { type: EventType.TOOL_CALL_END, toolCallId: event.toolCallId };
    case "text_message_start": case "reasoning_message_start":
      return { type: category === "text_message_start" ? EventType.TEXT_MESSAGE_START : EventType.REASONING_MESSAGE_START, messageId: event.messageId, role: event.role };
    case "reasoning_message_content": return undefined;
    case "text_message_content":
      return { type: EventType.TEXT_MESSAGE_CONTENT, messageId: event.messageId, delta: event.delta };
    case "text_message_end": case "reasoning_message_end":
      return { type: category === "text_message_end" ? EventType.TEXT_MESSAGE_END : EventType.REASONING_MESSAGE_END, messageId: event.messageId };
    case "compressing_context": return { type: EventType.CUSTOM, name: "firefly.compressingContext", value: { text: "流萤正在压缩上下文…" } };
    case "context_usage": return { type: EventType.CUSTOM, name: "firefly.context.usage", value: event.contextUsage } as BaseEvent;
    default: return { type: EventType.CUSTOM, name: "firefly.unknown", value: event } as BaseEvent;
  }
}

export class FireflyAgent extends AbstractAgent {
  lastResult?: FireflyRunResult;
  protected _runOptions?: FireflyRunOptions;

  runWithEvents(options: FireflyRunOptions): Observable<BaseEvent> {
    const side = options.privateSide;
    if(options.continuationConversationOnly&&(side||options.executionMode!=="chat"||!Array.isArray(options.tools)||options.tools.length!==0
      ||options.controlledResponses||options.desktopOperatorRequest!==undefined||options.codeWritePilot||options.workspaceAutoPermit||options.resumeFromRunId))
      return new Observable<BaseEvent>(observer=>observer.error(Error("AGENT_RUN_RECOVERY_EVIDENCE_UNAVAILABLE")));
    if ((side !== undefined || isPrivateSideSession(options.conversationId)) &&
        (!isLiveSideChatLease(side) || options.conversationId !== side.sessionId
          || options.conversationMode !== side.mode || options.executionMode !== (side.mode==="chat"?"chat":"work")
          || (side.mode==="chat" ? !!options.workspaceAuthority || !!options.resolvedWorkspaceRoot || !!options.localRetrieval
            || !!options.tools?.length || !!options.allowedBuiltinToolIds?.size
            : !side.workspaceCurrent() || options.resolvedWorkspaceRoot!==side.workspaceRoot
              || options.workspaceAuthority?.binding.bindingId!==side.workspaceBindingId || !options.workspaceAuthority?.directoryCurrent()
              || options.tools?.some(tool=>!isSideWorkspaceTool(tool)) || [...(options.allowedBuiltinToolIds??[])].some(id=>id!=="update_todo"&&id!=="read_tool_result"))
          || !options.runId?.startsWith("side-run-") || !options.openMemoryRun || !options.transcriptSink
          || options.memoryRun || options.controlledResponses || options.backgroundMemory
          || options.prepareRunEvidence || options.imageCaptionFallback
          || options.socialContext || options.collectTurnPluginContext || side.mode!=="chat" && options.allowDelegation !== false
          || !Array.isArray(options.tools)))
      return new Observable<BaseEvent>(observer => observer.error(Error("SIDE_CHAT_UNAVAILABLE")));
    const thread = this.threadId;
    const run = options.runId ?? createRunId();
    const current: FireflyRunOptions = { ...options, runId: run,
      ...(side ? { signal: options.signal ? AbortSignal.any([options.signal, side.signal]) : side.signal }
        : { executionLedger: options.executionLedger ?? ledgers.forScope(run) }) };
    const conversation = current.conversationId ?? "default";
    const cancellation = new AbortController();
    const work = createLive2dWorkRunTracker();
    let firstAbort: AbortSource | undefined;
    const markAbort = (source: AbortSource) => {
      if (firstAbort) return;
      firstAbort = source;
      cancellation.abort({ source });
    };
    return new Observable<BaseEvent>((observer) => {
      let unsubscribed = false, settled = false;
      const externalCancel = () => markAbort("user_cancelled");
      const detach = () => { current.signal?.removeEventListener("abort", externalCancel); };
      if (current.signal?.aborted) externalCancel();
      else current.signal?.addEventListener("abort", externalCancel, { once: true });
      const plugin = current.usagePluginId
        ?? (conversation.startsWith("plugin:") ? conversation.slice("plugin:".length) : undefined);
      if (plugin) recordPluginCall(plugin);
      const mode = resolveExecutionMode(options.executionMode);
      // Aggregate actual token usage under Chat, but never create a public side-session identity.
      const perform = () => runWithUsageAttribution(side ? { feature: "chat", primitive: "orchestrator" }
        : plugin ? { feature: "plugin", pluginId: plugin }
        : { feature: usageFeatureForMode(current.conversationMode ?? options.executionMode), sessionId: current.conversationId, primitive: "orchestrator" }, () =>
        withSpan({
          kind: "session",
          primitive: "orchestrator",
          name: "firefly.session",
          sessionId: current.conversationId ?? null,
          runId: run,
          signal: cancellation.signal,
        }, (sessionSpan) => withSpan({
          kind: "turn",
          primitive: "orchestrator",
          name: `firefly.turn.${mode}`,
          sessionId: current.conversationId ?? null,
          runId: run,
          signal: cancellation.signal,
        }, async (turnSpan) => {
        if (!plugin) recordMessage();
        let owned: MainMemoryRun | undefined;
        let finishEvent: BaseEvent | undefined;
        let finishError: Error | undefined;
        let stopStatus: FireflyTerminalStatus = "runtime_error";
        try {
          if (current.desktopOperatorRequest === undefined && !current.memoryRun && current.openMemoryRun) {
            owned = await current.openMemoryRun({ ...current, signal: cancellation.signal });
            if (!owned) throw new Error("MEMORY_CONTEXT_RUN_UNAVAILABLE");
            current.memoryRun = owned;
            if (cancellation.signal.aborted) throw new Error("MEMORY_CONTEXT_CANCELLED");
          }
          const baseSink=current.transcriptSink;
          if (current.memoryRun && baseSink) current.transcriptSink = current.memoryRun.bindSink(baseSink);
          if(side && side.mode !== "chat" && current.loadPrivateSideModelSettings && current.openMemoryRun && baseSink){
            current.prepareSessionModelChange=()=>{
              const patch=side.pending;
              if(!patch)return undefined;
              // A permission-only change uses the existing dynamic dispatcher. No provider reopen.
              if(!patch.modelProfileId||patch.modelProfileId===side.modelProfileId){side.applyPending();return undefined;}
              return (async()=>{
                const original=owned;
                await current.transcriptSink?.checkpoint();
                await original?.close();
                owned=undefined;current.memoryRun=undefined;
                side.applyPending();
                const settings=await current.loadPrivateSideModelSettings!();
                const profileId=settings.profileId;
                let activated=false,notified=false;
                const validateCurrent=()=>{
                  if(!isLiveSideChatLease(side)||cancellation.signal.aborted||!side.workspaceCurrent()
                      ||!profileId||profileId!==side.modelProfileId)throw Error("SIDE_CHAT_UNAVAILABLE");
                  // Called again by the shared runner after committing the new section.
                  // Do not report the saved selection while its provider is still opening.
                  if(activated&&!notified){notified=true;side.notifyModelActivated(run,profileId);}
                };
                validateCurrent();
                // The temporary capture owner projects the old provider history at its
                // canonical cutoff, then establishes a fresh grant for this exact profile.
                const section="side-run-"+randomUUID(),sectionSink=createPrivateSideTranscriptSection(baseSink,side,section);
                owned=await current.openMemoryRun!({...current,runId:section,settings,signal:cancellation.signal,transcriptSink:sectionSink});
                if(!owned)throw Error("SIDE_CHAT_UNAVAILABLE");
                current.settings=settings;current.memoryRun=owned;
                return {vendorConfig:vendorConfigFromSettings(settings),contextWindowTokens:settings.contextWindowTokens!,messages:[],
                  memoryRun:owned,transcriptSink:sectionSink,validateCurrent,activate:()=>{
                    validateCurrent();current.transcriptSink=owned!.bindSink(sectionSink);activated=true;
                  }};
              })();
            };
          }
          observer.next({ type: EventType.RUN_STARTED, threadId: thread, runId: run });
          const localReply=await current.memoryRun?.settleExplicitForget?.();
          const timing = perf.begin("get_adapter");
          const vendor = localReply===undefined?getAdapterForConfig(options.settings):undefined;
          timing.end();
          const notify = (event: RunEvent) => {
            if (event.type === "tool_call_start") work.markToolStarted();
            if (unsubscribed) return;
            const projected = toAguiEvent(event);
            if (projected) observer.next(projected);
          };
          const chatTools = (options.tools ?? []).length;
          const toolChat = mode === "chat" && chatTools > 0;
          debugLog(`[FireflyAgent] executionMode=${mode} loop=${mode === "chat" && !toolChat ? "chat" : "agent"} provider=${options.settings.provider} model=${options.settings.model}`);
          const toolCount = mode === "chat" ? chatTools : (options.tools ?? toolRegistry.getEnabledTools()).filter((definition) => definition.enabled).length;
          flowLog("── 新请求 ─────────────────────────");
          flowLog(`1. 准备上下文：${mode === "chat" ? "Chat" : "Work"} 模式，模型 ${options.settings.model}，${toolCount} 个工具可用`);
          flowLog(`2. 理解用户请求：${mode === "chat" ? "Chat 模式无需工具上下文" : `完成`}`);
          let completed: RunResult;
          if (localReply!==undefined) {
            if(cancellation.signal.aborted)throw Error("MEMORY_CONTEXT_CANCELLED");
            const messageId="local-memory-"+run;
            notify({type:"text_message_start",messageId,role:"assistant"});
            notify({type:"text_message_content",messageId,delta:localReply});
            notify({type:"text_message_end",messageId});
            completed={reply:localReply,toolResults:[],completionReason:"no_tool"};
          }
          else if (current.controlledResponses) completed = await current.controlledResponses(current, cancellation.signal, notify);
          else if (mode === "chat" && !toolChat) {
            flowLog("3. Chat 模式：生成回复");
            completed = await perf.track("chat_loop", () => runChatLoop({
              settings: options.settings, adapter: vendor!, messages: options.messages, soulSystemBaseContent: options.soulSystemBaseContent,
              runtimeContext: options.soulRuntimeContext ?? "", runtimeEnvironmentContext: options.runtimeEnvironmentContext,
              timeoutMs: options.timeoutMs, imageCaptionFallback: options.imageCaptionFallback,
              runId: run, targetCompactWindowTokens: current.targetCompactWindowTokens, lifecycleHooks: current.lifecycleHooks,
              ...(side||current.continuationConversationOnly ? { strictTextOnly: true as const } : {}),
              onEvent: notify, signal: cancellation.signal, mode: options.conversationMode, transcriptSink: current.transcriptSink, memoryRun: current.memoryRun,
            }));
          } else {
            completed = await perf.track("agent_loop", () => runAgentLoopWithAdapter(current, cancellation.signal, (event: BaseEvent) => {
              if (event.type === EventType.TOOL_CALL_START) work.markToolStarted();
              if (!unsubscribed) observer.next(event);
            }));
          }
          this.lastResult = {
            reply: completed.reply, toolResults: completed.toolResults, totalUsage: completed.totalUsage, soulPhaseReason: completed.completionReason,
            executionMode: mode, socialContext: options.socialContext, terminal: completed.terminal ?? terminalFromCompletionReason(completed.completionReason),
            ...(localReply!==undefined?{localSettlement:"memory-forget" as const}:{}),
          };
          stopStatus = this.lastResult.terminal?.status ?? "runtime_error";
          flowLog("── 本轮完成 ────────────────────────");
          if (unsubscribed) return;
          if ((localReply!==undefined||mode === "chat" && !toolChat) && this.lastResult.terminal?.status === "success") {
            await current.transcriptSink?.checkpoint();
            if (unsubscribed) return;
          }
          finishEvent = { type: EventType.RUN_FINISHED, threadId: thread, runId: run, result: this.lastResult.terminal };
        } catch (failure) {
          if (unsubscribed) return;
          const execution = failure instanceof AgentExecutionError ? failure.executionStatus : undefined;
          const hasResults = (execution?.successfulTools.length ?? 0) > 0;
          const phase = execution?.phase ?? "unknown";
          const diagnostic = classifyRunError(failure, firstAbort, run, conversation, phase, hasResults);
          if (side) console.error("[FireflyAgent] private side failed", { code: publicRunFailure(failure).code });
          else console.error("[FireflyAgent]", `run 失败 [${diagnostic.source}]:`, diagnostic.diagnostics);
          if (diagnostic.source === "user_cancelled") {
            stopStatus = "cancelled";
            try { await current.transcriptSink?.closeInterruption({ reason: "user_cancel", runSession: null }); }
            catch (closureFailure) {
              stopStatus = "runtime_error";
              if(side)console.error("[FireflyAgent] private side interruption closure failed",{code:publicRunFailure(closureFailure).code});
              else console.error("[FireflyAgent]", "transcript interruption closure failed:", classifyRunError(closureFailure,undefined,run,conversation,phase,hasResults).diagnostics);
              finishEvent = { type: EventType.RUN_FINISHED, threadId: thread, runId: run,
                result: { status: "runtime_error", reason: "transcript_interruption_closure_failed", externalEffectsMayContinue: true } };
              return;
            }
            finishEvent = { type: EventType.RUN_FINISHED, threadId: thread, runId: run, result: { status: "cancelled", reason: "user_cancelled", externalEffectsMayContinue: true } };
            return;
          }
          stopStatus = diagnostic.source === "call_timeout" || diagnostic.source === "run_timeout" ? "timeout" : "runtime_error";
          finishError = safeTerminalError(failure, diagnostic.userMessage);
        } finally {
          try { await owned?.close(); }
          catch (closureFailure) {
            const diagnostic = classifyRunError(closureFailure, undefined, run, conversation, "unknown", false);
            if(side)console.error("[FireflyAgent] private side memory closure failed",{code:publicRunFailure(closureFailure).code});
            else console.error("[FireflyAgent]", "memory run closure failed:", diagnostic.diagnostics);
            finishEvent = undefined;
            stopStatus = "runtime_error";
            finishError = safeTerminalError(closureFailure, diagnostic.userMessage);
          }
          work.finish();
          settled = true;
          detach();
          const terminalStatus = unsubscribed && cancellation.signal.aborted && !finishError ? "cancelled" : stopStatus;
          emitStop(current.lifecycleHooks, { runId: run, status: terminalStatus });
          const spanEnd = terminalStatus === "success"
            ? { status: "ok" as const }
            : terminalStatus === "cancelled"
              ? { status: "cancelled" as const, errorType: "cancelled" }
              : { status: "error" as const, errorType: terminalStatus };
          turnSpan.end(spanEnd);
          sessionSpan.end(spanEnd);
          if (!unsubscribed) {
            if (finishError) observer.error(finishError);
            else { if (finishEvent) observer.next(finishEvent); observer.complete(); }
          }
        }
      })));
      void (side ? withTelemetrySuppressed(perform) : perform());
      return () => { unsubscribed = true; detach(); if (!settled && !cancellation.signal.aborted) markAbort("upstream_cleanup"); };
    });
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    if (!this._runOptions) return new Observable<BaseEvent>((observer) => { observer.error(new Error("FireflyAgent.run 被直接调用，但未设置 _runOptions。请用 runWithEvents。")); });
    void input;
    return this.runWithEvents(this._runOptions);
  }
}

export function classifyRunError(err: unknown, abortSource: AbortSource | undefined, runId: string, conversationId: string, phase: AbortPhase, hasToolResults: boolean): AbortDiagnostic {
  const chain=causeCodes(err),status=verifiedWireHttpStatus(err);
  const facts: Record<string, unknown> = { runId, conversationId, abortSource, phase, hasToolResults,
    errorCode:publicRunFailure(err).code,...(chain?{chain}:{}),...(status===undefined?{}:{httpStatus:status}) };
  if (err instanceof Error && err.message === "E_AGENT_GRAPH_TIMEOUT") {
    const message = phase === "soul" && hasToolResults ? "工具结果已获得，但最终回复生成超时，请重试。" : "请求处理超时，请重试。";
    return { source: "run_timeout", phase, userMessage: message, diagnostics: facts };
  }
  if (err instanceof Error && err.message === "E_AGENT_GRAPH_CANCELLED") {
    if (abortSource === "user_cancelled") return { source: "user_cancelled", phase, userMessage: "", diagnostics: facts };
    return { source: abortSource ?? "upstream_cleanup", phase, userMessage: "操作已中断，请重试。", diagnostics: facts };
  }
  const aborted = (err instanceof DOMException && err.name === "AbortError") || (err instanceof Error && err.name === "AbortError")
    || (typeof err === "object" && err !== null && "name" in err && (err as { name: string }).name === "AbortError");
  if (err instanceof AgentExecutionError && err.cause instanceof Error) return classifyRunError(err.cause, abortSource, runId, conversationId, phase, hasToolResults);
  if (err instanceof AgentRuntimeError) {
    const safe: Record<string, string> = {
      E_MODEL_REQUEST_FAILED: "模型服务暂时不可用，请稍后重试。", E_MODEL_CONNECTION_LOST: "和模型服务的连接中断了，请稍后重试。", E_MODEL_REQUEST_TIMEOUT: "模型响应超时，请稍后重试。", E_MODEL_HTTP_ERROR: "模型服务请求失败，请稍后重试。",
      E_MODEL_RESPONSE_PARSE_FAILED: "模型返回格式异常，请重试。", E_AGENT_NO_PROGRESS: "请求处理遇到问题，请重试。", E_AGENT_GRAPH_ITERATION_LIMIT: "请求处理步骤过多，请简化问题后重试。",
    };
    const message = safe[err.code] ?? "请求处理出错，请重试。";
    facts.errorCode = publicRunFailure(err).code;
    return { source: abortSource ?? "upstream_cleanup", phase, userMessage: message, diagnostics: facts };
  }
  if (!aborted) return { source: abortSource ?? "upstream_cleanup", phase, userMessage: "请求处理失败，请重试。", diagnostics: facts };
  const source = abortSource ?? "unknown_abort" as AbortSource;
  if (source === "user_cancelled") return { source, phase, userMessage: "", diagnostics: facts };
  if (source === "call_timeout") {
    const message = phase === "soul" && hasToolResults ? "工具结果已获得，但最终回复生成超时，请重试。" : "请求处理超时，请重试。";
    return { source, phase, userMessage: message, diagnostics: facts };
  }
  return { source, phase, userMessage: "操作已中断，请重试。", diagnostics: facts };
}
