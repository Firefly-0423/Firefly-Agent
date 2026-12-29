import {scopedSkillSections} from "../../model/prompt/skill-context";
import {createAttachmentDocumentMaterializer} from "../../memory/context/attachment-document-materializer";
import type {BackgroundMemoryHost} from "../memory-runtime/background-memory-ingress";
import type {MainMemoryRun} from "../memory-runtime/main-memory-runtime";
import { app } from "electron";
import {copyControlledStreamTarget} from "./controlled-responses";
import type {ChatRequest} from "../../model/providers/types";
import type {RunResult} from "./firefly-agent";
import {copyMainResponsesRequest} from "../../model/providers/response-request-snapshot";
import type {MainSRuntimePort,MainSRuntimeInput,MainSRuntimeResult} from "../memory-runtime/main-s-runtime-port";
import type { AguiRunInput, BuildOptionsFn, MainBuildOptionsContext } from "./run-input-types";
import type { ScheduledTask } from "../../platform/schedule/schedule-types";
import type { ChannelId } from "../../conversation/channels/channel-types";
import type { ModelSettings } from "../../model/config/model-settings";
import type { GeneralSettings } from "../../platform/settings/general-settings";
import type { UserProfile } from "../../base/storage/settings-store";
import { resolveCaptionVisionConfig } from "../../model/vision/image-router";
import { getTimeoutSettings } from "../../platform/settings/timeout-manager";
import { resolveModelSettingsProfile, getDefaultModelProfile } from "../../model/config/model-settings";
import { resolveRunContextCapacity } from "../../model/config/ollama-show";
import { vendorConfigFromSettings } from "../../model/providers/vendor-config";
import { isLiveSideChatLease, isPrivateSideSession, type SideChatLease } from "../../platform/interaction/side-chat-owner";
import { normalizeChatMessages } from "../../model/text/chat-api-utils";
import { captionImageSafe, IMAGE_CAPTION_PROMPT } from "./image-caption";
import { buildEnvironmentContext, needsCurrentClock } from "./environment";
import { buildToneInjection } from "./tone-injector";
import {isSideWorkspaceTool} from "./side-workspace-tools";
import {createRunLocalRetrieval,workspaceBindingEpochReader,type BoundWorkspace,type WorkspaceRunAuthority} from "./run-local-retrieval";
import { buildAlwaysOnContext, scheduleMemoryWrite } from "./index";
import { matchSticker } from "../../knowledge/stickers/sticker-embedder";
import { buildRelationshipContext, recordRelationshipTurn } from "../../knowledge/relationship/relationship-log";
import { compileSocialContextBlock } from "../../knowledge/social/context";
import { rankSocialAtoms } from "../../knowledge/social/retrieval";
import {
  buildSkillCatalog,
  buildAutoInjectedSkillContext,
  buildAutoInjectedSoulContext,
  skillRegistry,
} from "../../knowledge/skills";
import { resolveSlashActivation } from "../../knowledge/skills/slash-activation";
import type { SocialAtom, SocialExtractionInput } from "../../knowledge/social/types";
import type { ToolDefinition, ToolModeOverrides } from "../../tooling/registry/tool-registry";
import { RETIRED_MEMORY_TOOL_IDS } from "../../tooling/registry/retired-memory-tools";
import type { ConversationMode } from "../../../shared/chat-types";
import type { PluginRunSource } from "../../../shared/plugin-manifest";
import {
  buildAgentRunOptions,
  onAgentRunFinished,
} from "./build-options";
type BuildOptionsDeps = Parameters<typeof buildAgentRunOptions>[1];
type OnRunFinishedDeps = Parameters<typeof onAgentRunFinished>[2];
import { buildModelContext } from "../loop/conversation-transcript-context";
import { getConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { getAgentRunStore } from "../loop/run-store";
import { type FireflyRunResult, type FireflyRunOptions } from "./firefly-agent";
import type { AgentLoopToolFinishedEvent } from "../loop/types";
import type { ToolFinishedInput } from "./lifecycle-publisher";
import {
  buildToolSystemPrompt,
  buildSoulSystemBasePrompt,
} from "./system-prompt-builder";
import { buildModePrompt } from "./mode-prompt-profile";
import { resolveRunCapabilities } from "./run-capabilities";
import { loadStickerSettings } from "./sticker-settings";
import { loadUserStickerManifest } from "../../knowledge/stickers/sticker-storage";
import type { LlmClient } from "../services/llm/llm-client";
import type {
  PluginTurnCompletedEvent,
  PluginPromptBuildInput,
  PluginPromptMode,
} from "../../../shared/plugin-host-events";

export type AgentRuntimeDeps = {
  publishToolFinished?: (event: ToolFinishedInput) => void;
  publishPluginHostEvent: <T>(event: string, payload: T) => Promise<void>;
  buildPluginPromptContext: (input: PluginPromptBuildInput) => Promise<string>;
  collectTurnPluginContext?: (input: { source: PluginRunSource; mode: ConversationMode; sessionId: string; signal?: AbortSignal }) => Promise<string>;
  socialAtomStore: { listActive: (conversationId: string, now: number) => SocialAtom[] };
  chatsStore: { getSessionKind?: (sessionId:string)=>{mode:ConversationMode}|null; getWorkspaceBinding: (conversationId: string) => (BoundWorkspace & { displayName:string }) | undefined; onWorkspaceBindingChanged?(observer:(sessionId:string)=>void):()=>void; captureWorkspaceBindingForRun?(id:string,mode:ConversationMode):WorkspaceRunAuthority|null|undefined };
  socialContextScheduler: { schedule: (input: SocialExtractionInput) => void };
  getEmbeddingProvider: () => unknown;
  getStickerEmbeddingIndex: () => unknown;
  skillRegistry: typeof skillRegistry;
  toolRegistry: { getEnabledTools: () => ToolDefinition[]; getEnabledToolsForMode: (mode: ConversationMode, overrides?: ToolModeOverrides) => ToolDefinition[]; };
  loadUserProfile: () => UserProfile;
  loadGeneralSettings: () => GeneralSettings;
  loadModelSettings: () => ModelSettings;
  llmClient: LlmClient;
  sContext?: {enabled?:boolean;isControlledSession?:(conversationId:string)=>boolean;createPort:(scope?:Readonly<{conversationId:string}>)=>MainSRuntimePort|Promise<MainSRuntimePort>;streamRequest?:(options:FireflyRunOptions)=>ChatRequest};
  defaultMemory?:{openRun:(input:FireflyRunOptions)=>Promise<MainMemoryRun>;prepareBackgroundRun?:BackgroundMemoryHost["prepareBackgroundRun"]};
};

export type AgentRunFinishedContext = {
  modelProfileId?: string;
  runId?: string;
  channel?: string;
  conversationId: string;
  mode: PluginPromptMode;
  source: PluginTurnCompletedEvent["source"];
};

export type SchedulerOptionsContext = {
  strictWorkspaceAuto?: boolean;
  effectiveTools?: readonly ToolDefinition[];
};

export type AgentRuntime = {
  buildSchedulerOptions(task: ScheduledTask, options?: SchedulerOptionsContext): Promise<SchedulerRunOptions>;
  onRunFinished(result: FireflyRunResult, latestUserText: string, context: AgentRunFinishedContext): Promise<{ sticker: string | null }>;
  buildOptions: BuildOptionsFn;
  runSContext(input:MainSRuntimeInput):Promise<MainSRuntimeResult>;
};

type SchedulerRunOptions = FireflyRunOptions & { modelProfileId?: string };

export function createAgentRuntime(rawDeps: AgentRuntimeDeps): AgentRuntime {
  const chatsStore = rawDeps.chatsStore;
  const workspaceEpoch=workspaceBindingEpochReader(chatsStore);
  const background: BackgroundMemoryHost | undefined = rawDeps.defaultMemory?.prepareBackgroundRun
    ? { prepareBackgroundRun: (request) => rawDeps.defaultMemory!.prepareBackgroundRun!(request) } : undefined;
  const retiredTools = RETIRED_MEMORY_TOOL_IDS;
  const registry = rawDeps.defaultMemory ? {
    getEnabledTools: () => rawDeps.toolRegistry.getEnabledTools().filter((entry) => !retiredTools.has(entry.id)),
    getEnabledToolsForMode: (mode: ConversationMode, overrides?: ToolModeOverrides) => rawDeps.toolRegistry.getEnabledToolsForMode(mode, overrides).filter((entry) => !retiredTools.has(entry.id)),
  } : rawDeps.toolRegistry;
  const provisioned = new Map<string | undefined, Promise<MainSRuntimePort>>();
  function provisionSPort(conversationId?: string): Promise<MainSRuntimePort> {
    const configuration = rawDeps.sContext;
    if (configuration?.enabled !== true) throw Error("MEMORY_CONTEXT_RUNTIME_DISABLED");
    let pending = provisioned.get(conversationId);
    if (!pending) {
      const scope = conversationId === undefined ? undefined : Object.freeze({ conversationId });
      pending = Promise.resolve().then(() => configuration.createPort(scope));
      provisioned.set(conversationId, pending);
    }
    return pending;
  }
  function mainSessionId(input: AguiRunInput): string {
    const property = Object.getOwnPropertyDescriptor(input, "sessionId");
    if (!property || !("value" in property) || typeof property.value !== "string" || !property.value
      || property.value.length > 256 || /[\u0000-\u001f\u007f]/.test(property.value)) throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
    return property.value;
  }
  function selectedSInput(injection: NonNullable<AgentRuntimeDeps["sContext"]>, input: AguiRunInput): boolean {
    const property = Object.getOwnPropertyDescriptor(injection, "isControlledSession");
    if (!property) return true;
    if (!("value" in property) || typeof property.value !== "function") throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
    const selection = property.value(mainSessionId(input));
    if (typeof selection !== "boolean") throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
    return selection;
  }
  async function prepareTranscript(input: AguiRunInput): Promise<void> {
    const configuration = rawDeps.sContext;
    if (configuration?.enabled !== true || !selectedSInput(configuration, input)) return;
    const factory = Object.getOwnPropertyDescriptor(configuration, "streamRequest");
    if (factory && !("value" in factory) || factory?.value !== undefined && typeof factory.value !== "function") throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
    if (factory?.value !== undefined) await provisionSPort(mainSessionId(input));
  }
  async function runSContext(input: MainSRuntimeInput): Promise<MainSRuntimeResult> {
    const configuration = rawDeps.sContext;
    if (configuration?.enabled !== true) throw Error("MEMORY_CONTEXT_RUNTIME_DISABLED");
    const cancellationProperty = Object.getOwnPropertyDescriptor(input, "signal");
    if (cancellationProperty && !("value" in cancellationProperty)) throw Error("MEMORY_CONTEXT_COUNTER_UNSUPPORTED");
    const cancellation = cancellationProperty?.value as AbortSignal | undefined;
    if (cancellation?.aborted) throw Error("MEMORY_CONTEXT_CANCELLED");
    const requestProperty = Object.getOwnPropertyDescriptor(input, "request");
    if (!requestProperty || !("value" in requestProperty)) throw Error("MEMORY_CONTEXT_COUNTER_UNSUPPORTED");
    const targetProperty = Object.getOwnPropertyDescriptor(input, "stream");
    if (targetProperty && !("value" in targetProperty)) throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
    const captured: MainSRuntimeInput = { request: copyMainResponsesRequest(requestProperty.value), signal: cancellation,
      ...(targetProperty?.value !== undefined ? { stream: copyControlledStreamTarget(targetProperty.value) } : {}) };
    const port = await provisionSPort(captured.stream?.conversationId);
    if (cancellation?.aborted) throw Error("MEMORY_CONTEXT_CANCELLED");
    return port.run(captured);
  }

  function optionDependencies(): BuildOptionsDeps {
    return {
      loadModelSettings: (profile?: string) => resolveModelSettingsProfile(rawDeps.loadModelSettings(), profile),
      loadGeneralSettings: () => rawDeps.loadGeneralSettings(),
      loadUserProfile: () => rawDeps.loadUserProfile(),
      buildEnvironmentContext,
      buildSkillCatalog: ((entries) => buildSkillCatalog(entries as Parameters<typeof buildSkillCatalog>[0])) as BuildOptionsDeps["buildSkillCatalog"],
      buildAutoInjectedSkillContext: ((entries) => buildAutoInjectedSkillContext(entries as Parameters<typeof buildAutoInjectedSkillContext>[0], (key) => rawDeps.skillRegistry.getBody(key))) as BuildOptionsDeps["buildAutoInjectedSkillContext"],
      buildAutoInjectedSoulContext: ((entries) => buildAutoInjectedSoulContext(entries as Parameters<typeof buildAutoInjectedSoulContext>[0], (key) => rawDeps.skillRegistry.getBody(key))) as BuildOptionsDeps["buildAutoInjectedSoulContext"],
      skillRegistry: {
        getEnabled: () => rawDeps.skillRegistry.getEnabled() as unknown[],
        getEnabledForMode: (mode, overrides) => rawDeps.skillRegistry.getEnabledForMode(mode, overrides) as unknown[],
        getBody: (key) => rawDeps.skillRegistry.getBody(key),
      },
      resolveSlashActivation: ((history, mode, overrides) => resolveSlashActivation(history as Parameters<typeof resolveSlashActivation>[0], mode, overrides)) as BuildOptionsDeps["resolveSlashActivation"],
      buildToneInjection: (() => buildToneInjection()) as BuildOptionsDeps["buildToneInjection"],
      buildAlwaysOnContext: ((query, history) => rawDeps.defaultMemory?Promise.resolve(""):buildAlwaysOnContext(query, history as Parameters<typeof buildAlwaysOnContext>[1])) as BuildOptionsDeps["buildAlwaysOnContext"],
      buildRelationshipContext,
      buildModePrompt,
      buildToolSystemPrompt: ((mode, definitions) => buildToolSystemPrompt(mode, definitions as ToolDefinition[])) as BuildOptionsDeps["buildToolSystemPrompt"],
      buildSoulSystemBasePrompt,
      resolveRunCapabilities: ({ mode, activeSearchBackend, toolModeOverrides, skillModeOverrides, chatToolsEnabled }) => resolveRunCapabilities({
        mode, activeSearchBackend, toolModeOverrides, skillModeOverrides, chatToolsEnabled, toolRegistry: registry, skillRegistry: rawDeps.skillRegistry,
      }),
      toolRegistry: {
        getEnabled: () => registry.getEnabledTools() as unknown[],
        getEnabledToolsForMode: (mode: ConversationMode, overrides?: ToolModeOverrides) => registry.getEnabledToolsForMode(mode, overrides) as unknown[],
      },
      normalizeChatMessages: ((history) => normalizeChatMessages(history)) as BuildOptionsDeps["normalizeChatMessages"],
      chatRequestTimeoutMs: getTimeoutSettings().chatRequestTimeout,
      captionImageForFallback: async (location: string) => {
        const configuration = resolveModelSettingsProfile(rawDeps.loadModelSettings());
        const vision = resolveCaptionVisionConfig(configuration);
        if (!vision.ok) return { ok: false, error: vision.error };
        return captionImageSafe(location, IMAGE_CAPTION_PROMPT, vision.config);
      },
      buildChatSocialContext: async ({ conversationId, query }) => {
        const timestamp = Date.now();
        const active = rawDeps.socialAtomStore.listActive(conversationId, timestamp);
        const retrieved = rankSocialAtoms(query, active, { now: timestamp, limit: 5 });
        return { contextBlock: compileSocialContextBlock(retrieved), retrievedAtoms: retrieved };
      },
      ...(chatsStore ? {
        getCurrentSessionMode: chatsStore.getSessionKind ? (id: string) => chatsStore.getSessionKind?.(id)?.mode : undefined,
        getWorkspaceBinding: (conversation: string) => chatsStore.getWorkspaceBinding(conversation),
        getWorkspaceBindingEpoch: workspaceEpoch,
        captureWorkspaceBindingForRun: chatsStore.captureWorkspaceBindingForRun,
      } : {}),
      buildPluginPromptContext: (request) => rawDeps.buildPluginPromptContext(request),
      ...(rawDeps.collectTurnPluginContext ? { collectTurnPluginContext: rawDeps.collectTurnPluginContext } : {}),
      buildModelContext: (conversationId, retainTokens) => buildModelContext({
        store: getConversationTranscriptStore(app.getPath("userData")), conversationId, retainTokens, runReader: (runs => ({ get: (runId: string) => runs.evidence(runId) }))(getAgentRunStore(app.getPath("userData"))),
      }),
    };
  }
  function finishDependencies(profile?: string): OnRunFinishedDeps {
    return {
      loadModelSettings: () => resolveModelSettingsProfile(rawDeps.loadModelSettings(), profile),
      scheduleMemoryWrite,
      ...(rawDeps.defaultMemory ? { personalMemoryMode: "smh" as const } : {}),
      scheduleSocialAtomExtraction: (request) => rawDeps.socialContextScheduler.schedule(request),
      stickerEmbeddingIndex:null,getStickerEmbeddingIndex:rawDeps.getStickerEmbeddingIndex,
      getEmbeddingProvider: (() => rawDeps.getEmbeddingProvider() as unknown) as OnRunFinishedDeps["getEmbeddingProvider"],
      matchSticker: ((text, provider, index, threshold) => matchSticker(text, provider as Parameters<typeof matchSticker>[1], index as Parameters<typeof matchSticker>[2], threshold) as Promise<{ id: string } | null | undefined>) as OnRunFinishedDeps["matchSticker"],
      loadStickerSettings,
      isCustomSticker: (key) => Object.prototype.hasOwnProperty.call(loadUserStickerManifest(), key),
      recordRelationshipTurn,
    };
  }
  const toolFinished = rawDeps.publishToolFinished ? (event: AgentLoopToolFinishedEvent) => rawDeps.publishToolFinished!(event) : undefined;

  // Never invoke the ordinary options assembly for this ingress: it can consult workspace,
  // F1/F2, plugin/skill/social/relationship context, and the optional controlled Responses route.
  async function buildSideOptions(input: AguiRunInput, side: SideChatLease) {
    if (!isLiveSideChatLease(side) || !rawDeps.defaultMemory || input.sessionId !== side.sessionId
        || input.modelProfileId !== side.modelProfileId || input.mode !== "chat" || input.executionMode !== "chat"
        || input.workspaceBindingSessionId !== null || input.useTranscriptContext !== true
        || !input.userTurnId || !input.assistantTurnId || input.channel || input.promptSource || input.promptChannel
        || input.workCodeTurnEdit || input.transcriptRewind || input.resumeFromRunId || input.takeoverFromRunId
        || input.recoveryContext || input.attachments?.length || input.workDocuments?.length || input.imageAttachments?.length)
      throw Error("SIDE_CHAT_UNAVAILABLE");
    const mode = side.mode;
    // The private storage conversation remains temporary Chat; only this host-owned
    // execution lane may use the original parent selection. No renderer root/id is admitted.
    const scope = mode === "chat" ? undefined : chatsStore.captureWorkspaceBindingForRun?.(side.parentSessionId,side.parentMode);
    if (mode !== "chat" && (!scope || !side.workspaceCurrent() || scope.binding.bindingId !== side.workspaceBindingId
        || scope.binding.workspaceRoot !== side.workspaceRoot || !scope.directoryCurrent())) throw Error("SIDE_CHAT_UNAVAILABLE");
    const workspaceAuthority = scope ? Object.freeze({
      binding:scope.binding, observedDirectoryKey:(key:string|undefined)=>isLiveSideChatLease(side)&&scope.observedDirectoryKey(key),
      directoryCurrent:()=>isLiveSideChatLease(side)&&side.workspaceCurrent()&&scope.directoryCurrent(),
    }) : undefined;
    const available = () => mode === "chat" ? [] : registry.getEnabledToolsForMode(mode,rawDeps.loadGeneralSettings().toolModeOverrides)
      .filter(isSideWorkspaceTool);
    const tools = available(), toolIds = new Set(tools.map(tool=>tool.id));
    const localRetrieval = workspaceAuthority && createRunLocalRetrieval({mode,session:side.sessionId,
      currentMode:()=>isLiveSideChatLease(side)?side.mode:undefined,
      workspaceAuthority, available:id=>toolIds.has(id)&&available().some(tool=>tool.id===id),
    });
    const loadSideModel = async () => {
      const id=side.modelProfileId;
      const model=resolveModelSettingsProfile(rawDeps.loadModelSettings(),id);
      // The generic resolver falls back to top-level settings for an absent profile. Side must not.
      if(model.profileId!==id||!model.baseUrl||!model.model)throw Error("SIDE_CHAT_UNAVAILABLE");
      const capacity=await resolveRunContextCapacity(model);
      if(!isLiveSideChatLease(side)||side.modelProfileId!==id)throw Error("SIDE_CHAT_UNAVAILABLE");
      const settings:FireflyRunOptions["settings"]={...vendorConfigFromSettings(model),profileId:id,contextWindowTokens:capacity.tokens,
        profileTargetCompactTokens:model.profileTargetCompactTokens,globalTargetCompactTokens:model.targetCompactWindowTokens,
        ...(capacity.source!=="legacy-policy"?{ollamaRunCapacity:capacity}:{}),
        ...(model.harnessTier?{harnessTier:model.harnessTier}:{}),...(model.meterRates?{meterRates:model.meterRates}:{})};
      return {model,settings};
    };
    const {model,settings}=await loadSideModel();
    const options: FireflyRunOptions = {
      privateSide: side, conversationId: side.sessionId, conversationMode: mode, executionMode: mode === "chat" ? "chat" : "work",
      ...(workspaceAuthority ? {resolvedWorkspaceRoot:workspaceAuthority.binding.workspaceRoot,workspaceAuthority,localRetrieval,
        runtimeEnvironmentContext:buildEnvironmentContext({provider:model.provider,model:model.model,multimodal:model.multimodal},{},
          {mode,tools,workspaceAuthority})} : {}),
      settings, loadPrivateSideModelSettings:async()=>(await loadSideModel()).settings,
      // The actual F0 run always materializes the canonical in-memory transcript. Renderer
      // messages are never authority and this branch does not even copy them into the prompt.
      messages: [], soulSystemBaseContent: buildModePrompt(mode), toolSystemContent: mode === "chat" ? "" : buildToolSystemPrompt(mode,tools),
      timeoutMs: getTimeoutSettings().chatRequestTimeout,
      tools, capabilities: { mode, tools, toolIds, skills: [], skillIds: new Set() },
      allowedBuiltinToolIds: new Set(mode==="chat"?[]:["update_todo","read_tool_result"]), allowDelegation: false, interactiveTools: false,
      approvals: mode==="chat"?"refuse":"prompt",
      openMemoryRun: current => {
        if (!isLiveSideChatLease(side) || current.privateSide !== side || current.conversationId !== side.sessionId
            || current.signal?.aborted) return Promise.reject(Error("SIDE_CHAT_UNAVAILABLE"));
        return rawDeps.defaultMemory!.openRun(current);
      },
    };
    return { options, latestUserText: "" };
  }
  const buildOptions = Object.assign(async (input: AguiRunInput, mainContext?: MainBuildOptionsContext) => {
    if (mainContext?.sideChat !== undefined) return buildSideOptions(input, mainContext.sideChat);
    if (isPrivateSideSession(input.sessionId)) throw Error("SIDE_CHAT_UNAVAILABLE");
    const configuration = rawDeps.sContext;
    let controlled: { scope: { conversationId?: string; userTurnId?: string; assistantTurnId?: string }; buildRequest: (options: FireflyRunOptions) => ChatRequest } | undefined;
    if (configuration?.enabled === true && selectedSInput(configuration, input)) {
      const factory = Object.getOwnPropertyDescriptor(configuration, "streamRequest");
      if (factory && !("value" in factory)) throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
      if (factory?.value !== undefined) {
        if (typeof factory.value !== "function") throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
        const readId = (key: "sessionId" | "userTurnId" | "assistantTurnId"): string | undefined => {
          const property = Object.getOwnPropertyDescriptor(input, key);
          if (property && !("value" in property) || property?.value !== undefined && typeof property.value !== "string") throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
          return property?.value;
        };
        controlled = { scope: Object.freeze({ conversationId: readId("sessionId"), userTurnId: readId("userTurnId"), assistantTurnId: readId("assistantTurnId") }), buildRequest: factory.value };
      }
    }
    const dependencies = optionDependencies();
    if(mainContext?.workspaceAuthority!==undefined)dependencies.originalWorkspaceAuthority=mainContext.workspaceAuthority;
    if (mainContext?.codeWritePilot) {
      dependencies.codeWritePilot = true;
      dependencies.buildPluginPromptContext = undefined;
      dependencies.collectTurnPluginContext = undefined;
      dependencies.buildAlwaysOnContext = async () => "";
      dependencies.buildRelationshipContext = async () => "";
    }
    if (rawDeps.defaultMemory) {
      dependencies.requireAttachmentGrant = true;
      dependencies.attachmentGrant = mainContext?.attachmentGrant;
      dependencies.materializeAttachmentDocument = createAttachmentDocumentMaterializer();
      dependencies.buildRelationshipContext = async () => "";
      dependencies.buildChatSocialContext = undefined;
    }
    if(configuration?.enabled===true&&!controlled&&!rawDeps.defaultMemory){
      // The controlled profile is not selected here. Its legacy conversation fallback
      // has no evidence owner, so plain conversation can continue without private data.
      dependencies.requireAttachmentGrant=true;
      dependencies.buildAlwaysOnContext=async()=> "";
      dependencies.buildRelationshipContext=async()=> "";
      dependencies.buildChatSocialContext=undefined;
    }
    if (controlled) {
      dependencies.buildAlwaysOnContext = async () => "";
      dependencies.buildRelationshipContext = async () => "";
      dependencies.buildChatSocialContext = async () => ({ contextBlock: "", retrievedAtoms: [] });
    }
    const built = await buildAgentRunOptions(input, dependencies);
    const next: FireflyRunOptions = { ...built.options, onToolFinished: toolFinished, ...(background ? { backgroundMemory: background } : {}),
      ...(rawDeps.defaultMemory ? { openMemoryRun: (current: FireflyRunOptions) => rawDeps.defaultMemory!.openRun(current) } : {}) };
    if (controlled) {
      const { scope, buildRequest } = controlled;
      next.controlledResponses = async (current, cancellation, notify) => {
        if (current.executionMode !== "chat" || current.tools?.length) throw Error("MEMORY_CONTEXT_STREAM_MODE_UNSUPPORTED");
        if (!scope.conversationId || !scope.userTurnId || !scope.assistantTurnId || !current.runId || !current.transcriptSink
          || !current.isControlledRunCurrent || current.conversationId !== scope.conversationId) throw Error("MEMORY_CONTEXT_STREAM_TARGET_INVALID");
        try {
          const response = await runSContext({ request: buildRequest(current), signal: cancellation, stream: {
            ...scope, conversationId: scope.conversationId, userTurnId: scope.userTurnId, assistantTurnId: scope.assistantTurnId,
            runId: current.runId, sink: current.transcriptSink, isCurrent: current.isControlledRunCurrent, onEvent: notify,
          } });
          if (response.status !== "sent") throw Error("MEMORY_CONTEXT_SEND_UNKNOWN");
          return response.result as RunResult;
        } catch (failure) {
          if (failure instanceof Error && failure.message === "MEMORY_CONTEXT_SETTLEMENT_UNKNOWN") return {
            reply: "", toolResults: [], completionReason: "no_tool", terminal: { status: "runtime_error", reason: "MEMORY_CONTEXT_SETTLEMENT_UNKNOWN", externalEffectsMayContinue: false },
          };
          throw failure;
        }
      };
    }
    return { ...built, options: next };
  }, { prepareTranscript });

  return {
    runSContext,
    buildOptions,
    onRunFinished: async (result, query, context) => {
      const controlled = context.source === "desktop" && context.mode === "chat" && rawDeps.sContext?.enabled === true
        && rawDeps.sContext.isControlledSession?.(context.conversationId) === true;
      const effects = controlled ? { sticker: null } : await onAgentRunFinished(result, query, finishDependencies(context.modelProfileId), context.channel as ChannelId | undefined, context.conversationId);
      const status = result.terminal?.status;
      if (status !== undefined && status !== "success") return effects;
      const event: PluginTurnCompletedEvent = { source: context.source, mode: context.mode, conversationId: context.conversationId,
        ...(context.channel ? { channel: context.channel } : {}), ...(context.runId ? { runId: context.runId } : {}) };
      void rawDeps.publishPluginHostEvent("turn:completed", event).catch((failure) => { console.warn("[plugins] 发布对话轮次完成事件失败", failure); });
      return effects;
    },
    buildSchedulerOptions: async (task, options) => {
      const strict = options?.strictWorkspaceAuto === true;
      const saved = rawDeps.loadModelSettings();
      const modelProfile = getDefaultModelProfile(saved);
      if (rawDeps.defaultMemory && !modelProfile) throw Error("MEMORY_RUN_PROFILE_DENIED");
      const configuration = resolveModelSettingsProfile(saved, modelProfile?.id);
      const profile = rawDeps.loadUserProfile();
      const general = rawDeps.loadGeneralSettings();
      const mode = task.mode ?? "work";
      const history = [{ role: "user" as const, content: task.prompt }];
      const skills = strict || mode === "chat" ? [] : rawDeps.skillRegistry.getEnabledForMode(mode, general.skillModeOverrides);
      const v2Context = !strict && rawDeps.collectTurnPluginContext
        ? await rawDeps.collectTurnPluginContext({ source: "schedule", mode, sessionId: `scheduler-${task.id}` }).catch(() => "")
        : "";
      const pluginPromptContext = strict
        ? ""
        : await rawDeps.buildPluginPromptContext({ source: "scheduler", mode, userText: task.prompt });
      const soulSystemBaseContent = buildModePrompt(mode);
      const runtimeEnvironmentContext = buildEnvironmentContext({ provider: configuration.provider, model: configuration.model, multimodal: configuration.multimodal },
        { nickname: profile.nickname, callPreference: profile.callPreference, timezone: profile.timezone },
        { mode, tools: options?.effectiveTools ?? [], includeCurrentTime: needsCurrentClock(task.prompt) });
      const toolSystemContent = strict ? "" : scopedSkillSections(buildSkillCatalog(skills));
      const soulRuntimeContext = [pluginPromptContext, v2Context].filter(Boolean).join("\n\n---\n\n");
      const capacity = await resolveRunContextCapacity(configuration);
      return {
        ...(modelProfile ? { modelProfileId: modelProfile.id } : {}), ...(background ? { backgroundMemory: background } : {}),
        settings: { provider: configuration.provider, baseUrl: configuration.baseUrl, model: configuration.model, apiKey: configuration.apiKey,
          summarizerProfileId: configuration.summarizerProfileId, classifierProfileId: configuration.classifierProfileId,
          responsesNativeCompaction: configuration.responsesNativeCompaction,
          googleContextCaching: configuration.googleContextCaching, ollamaNative: configuration.ollamaNative, anthropicNative: configuration.anthropicNative, profileId: configuration.profileId,
          explicitTransport: configuration.explicitTransport, reasoning: configuration.reasoning, reasoningLevels: configuration.reasoningLevels, contextWindowTokens: capacity.tokens,
          ...(capacity.source !== "legacy-policy" ? { ollamaRunCapacity: capacity } : {}) },
        messages: history, soulSystemBaseContent, toolSystemContent, runtimeEnvironmentContext, soulRuntimeContext, timeoutMs: 0,
        ...(strict ? {} : { onToolFinished: toolFinished }),
      };
    },
  };
}
