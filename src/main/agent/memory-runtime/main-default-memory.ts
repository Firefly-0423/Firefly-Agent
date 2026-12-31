import {resolveChildModelSection} from "../loop/child-model-section";
import {desktopEvidenceEpoch} from "./desktop-evidence-epoch";
import {chatLocalReranker,localChatEmbedding} from "./chat-local-reranker";
import {combineRunEvidenceSources} from "./run-evidence-source";
import {IPC} from "../../../shared/ipc-channels";
import {parsePanelAction as parseSettingsAction} from "../../memory/policy/panel-action";
import { AutoCompactionFuse } from "../../model/context/working-context";
import { HISTORY_PARTITION_SIZE, TITLE_CANDIDATE_LIMIT } from "../../memory/context/history-session-selection";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import {historyOriginEvent,type HistoryAffiliation,type HistoryAudience,type HistoryProjectAncestor} from "../../memory/history/history-origins";
import type {HistoryCaptureAuthority} from "../../memory/history/native-history-provider";
import type {WorkspaceRunAuthority} from "../../tooling/registry/tool-context";
import type { MemoryPanelAction, MemoryPanelState, MemoryPanelSourceAudit } from "../../../shared/memory-panel-contracts";
import type { MemorySettingsHost } from "../../memory/policy/memory-settings-ipc";
import { parseMemoryAutomationConfigure, type MemoryAutomationSettingsHost } from "../../memory/policy/memory-automation-settings-ipc";
import { projectBatchTurnSnapshot, classifySAssistantSettlement, type ReadOrdinaryBatchRunProof } from "../../conversation/transcript/conversation-transcript-settlement";
import {classifyExplicitMemoryCommand,type ExplicitCommandResult} from "../../memory/policy/explicit-command";
import {sensitiveConfirmationStatement,SENSITIVE_PENDING_REASON} from "../../memory/policy/sensitive-directive";
import {extractMaintenance} from "../../memory/policy/maintenance-extractor";
import {workspacePersonalAttribute} from "../../memory/policy/workspace-personal-preference";
import { eligibleNaturalSource, requireNaturalLoopback } from "../../memory/policy/natural-event-intake";
import { naturalConsentStatement } from "../../memory/policy/natural-job-repository";
import { objectFields, parseInternalId, positiveRevision, textField } from "../../memory/core/command-validation";
import { canonicalJson } from "../../memory/core/repository-types";
import { extractPreference } from "../../memory/core/extractor";
import { createMainSourceRouter } from "../../memory/sources/main-source-router";
import { createTaskSourceProvider } from "./task-source-provider";
import { requireBackgroundMemoryIngress, type BackgroundMemoryIngress, type BackgroundMemoryIngressContext, type BackgroundMemoryHost, type BackgroundMemoryPreparedRun } from "./background-memory-ingress";
import { createChannelSourceProvider, channelMemoryAttachments } from "./channel-source-provider";
import { formatChannelUserText } from "../../conversation/channels/channel-text";
import { requireChannelMemoryIngress, type ChannelMemoryIngress, type ChannelMemoryIngressContext, type ChannelsMemoryHost, type ChannelMemoryPreparedRun } from "./channel-memory-ingress";
import { createSettingsUserSourceProvider } from "../../memory/sources/settings-user-source-provider";
import type { PendingChatAttachment, ChatMessage, ChatSession } from "../../../shared/chat-types";
import { bindRunAdjustmentPoller, requireRunAdjustmentPermit } from "../runtime/pending-adjustment";
import { createMainActorAuthority } from "../../memory/core/main-actor-authority";
import { createMainSourceRegistry } from "../../memory/sources/source-registry";
import { createDesktopUserSourceProvider } from "../../memory/sources/desktop-user-source-provider";
import { createNativeHistoryProvider } from "../../memory/history/native-history-provider";
import { createMainPolicy } from "../../memory/policy/main-policy";
import { createMainRecall } from "../../memory/recall/main-recall";
import { createMainHistory } from "../../memory/history/main-history";
import { createHistoryBudgetStatsRecorder } from "../../memory/history/history-budget-stats";
import { getStorageContext } from "../../base/storage/storage-context";
import { recordLlmSpan } from "../../base/telemetry";
import { createMainUserFactCoordinator, requireCommittedUserSource } from "../../memory/policy/main-user-fact-coordinator";
import { createMainFactSelector } from "../../memory/recall/main-fact-selector";
import { projectKeyForWorkspaceRoot } from "../../memory/policy/project-scope";
import { resolveProjectNames } from "../../memory/context/project-names";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import {readTranscriptSinkBinding as repairSinkBinding,type TranscriptSink as RepairSink} from "../loop/transcript-sink";
import {createProjectLessons, type LessonSession} from "./project-lessons";
import {inspectRepairRoot} from "../tools/project-repair-files";
import type {ProjectLessonChange, ProjectLessonGrant} from "../../../shared/open-in-app-types";
import {createDreamingScheduler} from "./dreaming-scheduler";
import type { FireflyRunOptions } from "../runtime/firefly-agent";
import { createTranscriptSink, readTranscriptSinkBinding } from "../loop/transcript-sink";
import type { ModelSettings } from "../../model/config/model-settings";
import { resolveDefaultModelProfile } from "../../model/config/model-catalog";
import { createMainDesktopSessionAuthority } from "../../memory/sources/main-desktop-session-authority";
import { isLiveSideChatLease, type SideChatLease } from "../../platform/interaction/side-chat-owner";
import { createMemorySessionModes } from "../../memory/context/memory-session-modes";
import { createMemoryRunAuthority, type MemoryRunGrant, type MemoryRunContext } from "../../memory/context/main-memory-contracts";
import { createMainAttachmentProjectionAuthority, mainAttachmentReferences, type MainAttachmentGrant } from "../../memory/context/main-attachment-projection";
import { materializeTranscript, type TranscriptRunReader } from "../loop/conversation-transcript-context";
import { copyResponseJson } from "../../model/providers/response-request-snapshot";
import type { TranscriptMutation } from "../../conversation/transcript/conversation-transcript-store";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";
import {configuredWorldbookEvidence} from "./worldbook-run-evidence";
import { createMainMemoryRuntime, type MainMemoryRun } from "./main-memory-runtime";
import type { BoundSourceRef } from "../../../shared/memory-contracts";
import { createDefaultRunCapture, type DefaultRunSummaryProjection } from "./default-run-capture";
import { createDesktopConversationCompaction } from "./desktop-conversation-compaction";
import type { RunLifecycleHooks } from "../loop/lifecycle-hooks";
import type { ConversationCompactionAction, ConversationCompactionResult } from "../../../shared/conversation-compaction";
import { createTemporaryRunCapture } from "./temporary-run-capture";
import { createExtractionModel, type ExtractionModel } from "../../memory/core/extraction-model-call";
import {createNaturalExtractionRunner} from "../../memory/policy/natural-extraction-runner";
import {NATURAL_JOB_LIMITS} from "../../memory/policy/natural-automation";
import type {NaturalJobView, NaturalModelProfile, MemoryAutomationState} from "../../../shared/memory-automation-contracts";
import { recordRequest, recordUsage } from "../../base/storage/token-usage-store";
import { queryScopedHistory } from "../../memory/context/scoped-history-query";
import { parseHistoryTimeIntent } from "../../memory/core/history-time-intent";
import { createProductionModelRegistry } from "./production-model-registry";
import { createMainBatchIntake, type MainBatchLearningRoute } from "./main-batch-intake";
import { createMainBatchRecovery, type BatchSimulationModel } from "./main-batch-recovery";
import { createSecondaryModelTasks, MAX_BOUND_SUMMARY_REQUESTS } from "../../model/providers/secondary-model-tasks";
import { getAdapterForConfig } from "../../model/providers";
import { vendorConfigFromSettings } from "../../model/providers/vendor-config";
import { getSavedModelDestinationGeneration, ensureSavedModelDestinationGeneration } from "../../model/config/model-settings";
import { compactResponsesHistory } from "../../model/providers/responses-adapter";
import { EXTERNAL_DATA_UNTRUSTED_POLICY } from "../../../shared/external-data-policy";
import { currentTaskModelBudget } from "../../model/context/task-model-budget";
import { assertContextSecretFree } from "../../memory/core/source-secret-screen";
import { estimateTokens } from "../loop/context-manager";
import { openProductionMemoryBackend, type ProductionMemoryBackend } from "../../memory/context/production-memory-backend";

const SCOPE = "desktop-local-profile-v1", ACTOR = "desktop-local-user-v1", PROVIDER = "desktop-chat-user-v1";
const SETTINGS_SESSION = "memory-settings-user-events-v1";
type Event = Pick<IpcMainInvokeEvent, "sender" | "senderFrame">;
/** Main-only evidence minted after the live task edit journal and display both committed; never a renderer DTO. */
export interface CommittedWorkspacePreferenceEdit {
  event:Event; sessionId:string; turnId:string; revision:number; text:string; bindingId:string;
  current():boolean;
}
type AuthorityOptions = Parameters<typeof createMainDesktopSessionAuthority>[0];
export interface DefaultMemoryHistoryCoverage {
  readonly status: "not-checked" | "complete" | "insufficient";
  readonly selected: number;
  readonly covered: number;
  readonly diagnostics: readonly string[];
  /** Absent until a query ran. Anything but `complete` means a budget cut the retrieval short, whatever `covered` says. */
  readonly retrieval?: "complete" | "index-budget-exhausted" | "excerpt-budget-exhausted";
  /** Present only when the question carried a time intent; anything but `applied` means some history had no provable time. */
  readonly temporal?: "applied" | "partial" | "unavailable";
  /** Present only when some retrieved hits are fragments of a longer conversation: fully retrieved, but partial in content. */
  readonly excerpted?: number;
}
export interface MainDefaultMemoryOptions extends Pick<AuthorityOptions, "getChatWindow"> {
  targets: AuthorityOptions["targets"] & { captureActiveSignal?(): AbortSignal | undefined };
  prepareRunEvidence?:import("./run-evidence-source").PrepareRunEvidence;
  systemIdleSeconds?(): number;
  getSettingsWindow?(): Pick<BrowserWindow, "webContents" | "isDestroyed"> | null;
  getSession(id: string): ChatSession | undefined | null;
  getSessionForWorkspaceAccess?(id:string):ChatSession|undefined|null;
  captureWorkspaceBindingForRun?(id:string,mode:ChatSession["mode"]):WorkspaceRunAuthority|null|undefined;
  /** Main session store's in-process choice revision, independent of model settings and the wall clock. */
  getSessionModelSelectionRevision?(id: string): number;
  /** Mode and temporariness without reading the session file; owned() runs on every read check. */
  getSessionKind?(id: string): { mode: ChatSession["mode"]; temporary: boolean } | null;
  listSessionIds(): string[];
  lookupSessionTitles?(authorizedIds: readonly string[]): ReadonlyMap<string, string>;
  /** Workspace info from the session index (no session files read); used to name projects in the settings list. */
  listProjectBindings?(): ReadonlyArray<{ workspaceRoot?: string; displayName?: string }>;
  store: ConversationTranscriptStore;
  /** Main-owned recovery evidence from this installed storage context only. */
  runReader?: TranscriptRunReader;
  settings(): ModelSettings;
  /** Main-only resource seam. One opener belongs to this entire storage-context owner. */
  openBackend?(): Promise<ProductionMemoryBackend>;
  /** Isolated acceptance only. Never supplied by ordinary desktop composition. */
  batchSimulationModel?: BatchSimulationModel;
  /** Explicit local trial only, gated by an isolated backend as well. */
  batchPreviewUseModel?: boolean;
  batchPreviewRestrictLoopback?: boolean;
  clock?: () => number;
  /** IANA zone used to read "yesterday"/"last week" in a question; the system zone by default. */
  timeZone?: string;
  /** Pure status projection for the host UI. It cannot confer run/read authority. */
  onHistoryCoverage?(sessionId: string, coverage: DefaultMemoryHistoryCoverage): void;
  lifecycleHooks?: RunLifecycleHooks;
  onCheckpointChanged?(sessionId: string): void;
}
/** Future trusted channel/task adapters must reuse these resources, never open another Worker. */
export interface DefaultMemorySharedResources {
  readonly backend: ProductionMemoryBackend;
  readonly actorAuthority: ReturnType<typeof createMainActorAuthority>;
  readonly registry: ReturnType<typeof createMainSourceRegistry>;
  readonly router: ReturnType<typeof createMainSourceRouter>;
  readonly models: ReturnType<typeof createProductionModelRegistry>;
  readonly sessionModes: ReturnType<typeof createMemorySessionModes>;
}
const fail = (code = "MEMORY_DESKTOP_SESSION_DENIED"): never => { throw Error(code); };

/** Ordinary desktop Chat/Work/Code composition. No renderer opt-in or diagnostic profile. */
export function createMainDefaultMemory(options: MainDefaultMemoryOptions) {
  const clock = options.clock ?? Date.now;
  const knownSessions = new Set<string>(), deletedSessions = new Set<string>();
  const ownerLifetime = new AbortController();
  const sessionModes = createMemorySessionModes();
  const attachments = createMainAttachmentProjectionAuthority();
  type AttachmentProof = { sessionId: string; userTurnId: string; revision: number; text: string; fingerprint: string };
  const attachmentProofs = new Map<string, AttachmentProof>();
  const pendingAttachmentEdits = new Map<string, Omit<AttachmentProof, "revision">>();
  const attachmentKey = (sessionId: string, userTurnId: string) => canonicalJson([sessionId, userTurnId]);
  function attachmentClaim(sessionId: string, message: ChatMessage): Omit<AttachmentProof, "revision"> | undefined {
    if (message.role !== "user" || typeof message.content !== "string" || message.modelContext || !message.attachments?.length) return undefined;
    mainAttachmentReferences(message.attachments);
    return { sessionId, userTurnId: message.id, text: message.content, fingerprint: canonicalJson(copyResponseJson(message.attachments, true)) };
  }
  function forgetAttachmentProofs(sessionId: string): void {
    for (const [key, proof] of attachmentProofs) if (proof.sessionId === sessionId) attachmentProofs.delete(key);
    for (const [key, proof] of pendingAttachmentEdits) if (proof.sessionId === sessionId) pendingAttachmentEdits.delete(key);
  }
  // A temporary session is fixed at creation and is Chat only. Its mode binding is immutable, so a
  // session can never be flipped between persistent and temporary after memory has seen it.
  const temporaryIds = new Set<string>();
  const isTemporary = (id: string) => temporaryIds.has(id) || options.getSession(id)?.temporary === true;
  function owned(id: string): boolean {
    const session = options.getSessionKind ? options.getSessionKind(id) : (() => {
      const full = options.getSession(id);
      return full && full.id === id ? { mode: full.mode, temporary: full.temporary === true } : null;
    })();
    const valid = id !== SETTINGS_SESSION && !deletedSessions.has(id) && !!session && ["chat", "work", "code"].includes(session.mode)
      && (!session.temporary || session.mode === "chat");
    if (valid) {
      knownSessions.add(id);
      if (session!.temporary) temporaryIds.add(id);
      sessionModes.bind(id, session!.temporary ? "temporary" : "persistent");
    }
    return valid;
  }
  /** A finished Main outbox record is the existing durable success source, not
   * a renderer's runSnapshot. Harness additionally needs its actual run ledger;
   * a no-tool Chat reply has no ledger and is recognized only by canonical n0. */
  function readOrdinary(sessionId:string):ReadOrdinaryBatchRunProof {
    const session=options.getSession(sessionId), reader=options.runReader;
    return (runId,assistantTurnId)=>{
      if(!session || session.id!==sessionId || session.temporary || session.purpose || !reader)return;
      const record=session.runPresentations?.[assistantTurnId],proof=record?.ordinaryTurnSettlement;
      if(!record||record.version!==1||record.phase!=="finished"||record.profileId!==SCOPE
        ||record.sessionId!==sessionId||record.runId!==runId||record.assistantTurnId!==assistantTurnId
        ||!proof||proof.runId!==runId||proof.assistantTurnId!==assistantTurnId)return;
      const evidence=reader.get(runId);
      if(evidence&&(evidence.runId!==runId||evidence.conversationId!==sessionId||evidence.status!=="completed"))return;
      return {...proof,...(evidence?{toolCalls:evidence.toolCalls}:{})};
    };
  }
  const authority = createMainDesktopSessionAuthority({ ...options, enabled: true, allowedModes: ["chat", "work", "code"],
    scopeKey: SCOPE, actorKey: ACTOR, isControlledSession: session => owned(session.id) })!;
  const source = createDesktopUserSourceProvider({ authority, providerId: PROVIDER, scopeKey: SCOPE, clock,
    timeZone: () => options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    isOwnedSession: owned,
    readUser: identity => {
      const matches = options.getSession(identity.sessionId)?.messages.filter(message => message.id === identity.messageId);
      if (matches?.length !== 1) return null;
      const message = matches[0];
      return message.role === "user" && typeof message.content === "string" && !message.modelContext
        ? { role: "user", text: message.content } : null;
    },
    readCommittedEdit: async identity => {
      const entries = (await options.store.read(identity.sessionId)).entries;
      const entry = entries.filter(entry => entry.kind === "turn_rewind" && entry.payload.anchorUserTurnId === identity.messageId).at(-1);
      return entry?.kind === "turn_rewind" && entry.payload.disposition === "replace_user" && entry.payload.reason === "edit"
        && entry.revision && entry.payload.replacementUser
        ? { revision: entry.revision, text: entry.payload.replacementUser.text } : null;
    },
  });
  const settingsSource = createSettingsUserSourceProvider({ scopeKey: SCOPE, providerId: PROVIDER, sessionId: SETTINGS_SESSION, store: options.store, clock, signal: ownerLifetime.signal, getSettingsWindow: options.getSettingsWindow ?? (() => null) });
  const taskSource = createTaskSourceProvider({ providerId: PROVIDER, store: options.store, clock, signal: ownerLifetime.signal });
  const backgroundSessions = new Map<string, { ingress: BackgroundMemoryIngress; context: Readonly<BackgroundMemoryIngressContext>; scopeKey: string; actorKey: string; readContexts: Set<object> }>();
  type ParentOwnHistory={actorToken:object;authority:HistoryCaptureAuthority};
  const backgroundRunEntries = new Map<string, { context: Readonly<BackgroundMemoryIngressContext>; scopeKey: string; actorKey: string; profileId: string; signal: AbortSignal; revision: number; parentGrant?: MemoryRunGrant;parentOwnHistory?:ParentOwnHistory }>();
  const backgroundPrepared = new Set<{ quiesce(): void; close(): Promise<void> }>();
  const usedBackgroundRuns = new Set<string>();
  const liveRuns = new WeakMap<MainMemoryRun, { grant: MemoryRunGrant }>();
  let backgroundRevision = 0;
  const channelSource = createChannelSourceProvider({ providerId: PROVIDER, store: options.store, clock, signal: ownerLifetime.signal });
  const channelSessions = new Map<string, { ingress: ChannelMemoryIngress; context: Readonly<ChannelMemoryIngressContext> }>();
  const channelRunEntries = new Map<string, { context: Readonly<ChannelMemoryIngressContext>; profileId: string; signal: AbortSignal }>();
  const channelPrepared = new Set<{ quiesce(): void; close(): Promise<void> }>();
  const usedChannelRuns = new Set<string>();
  const channelKey = (sessionId: string, runId: string) => canonicalJson([sessionId, runId]);
  const loadChatReranker=chatLocalReranker();
  const models = createProductionModelRegistry({ settings: options.settings });
  const admissions = new Map<string, { grant: object; users: number; revision: number; controller: AbortController; signal: AbortSignal }>();
  const runHandles = new WeakMap<object, NonNullable<ReturnType<typeof admissions.get>>>();
  let revision = 0, closing = false, closePromise: Promise<void> | undefined;
  type SessionRecord = { actor: object; access: object; entry: "desktop" | "channel" | "scheduler" | "proactive" | "child"; native: ReturnType<typeof createNativeHistoryProvider>; eventEpochs: Map<string, number>; compaction?: { key: string; fuse: AutoCompactionFuse }; releaseObserver?: () => void; active: boolean };
  const records = new Map<string, SessionRecord>();
  /** Temporary sessions hold only an in-memory actor: no native history provider, no stored state. */
  const temporaryRecords = new Map<string, { actor: object; active: boolean; sideProfile?:string; priorProviderThroughSeq?:number }>();
  const coverage = new Map<string, DefaultMemoryHistoryCoverage>();
  const opening = new Set<Promise<MainMemoryRun>>();
  const captureTargets = new Map<object, { conversationId: string; runId: string; assistantTurnId: string }>();
  const runCaptures = new Map<object, ReturnType<typeof createDefaultRunCapture>>();
  const adjustmentReleases = new Map<object, () => void>();
  // The preview batch route alone retains its process-local handoff; ordinary intake is journaled.
  interface NaturalPending { sourceRef: BoundSourceRef }
  const naturalPending = new Map<string, NaturalPending>();
  let naturalIdleDirty=false;
  // Journal recovery and new calls remain owned until their actual transport settles.
  const learningRoutes = new Map<string, MainBatchLearningRoute | "blocked">();
  const naturalTasks = new Set<Promise<unknown>>();
  const naturalKey = (sessionId: string, runId: string) => canonicalJson([sessionId, runId]);
  let boot: Promise<Awaited<ReturnType<typeof initialize>>> | undefined;
  let naturalRecovery:Promise<void>|undefined;
  let liveRunAuthority: ReturnType<typeof createMemoryRunAuthority> | undefined;
  let mutations: Promise<unknown> = Promise.resolve();
  function status(id: string, value: DefaultMemoryHistoryCoverage) {
    const safe = Object.freeze({ ...value, diagnostics: Object.freeze([...new Set(value.diagnostics)]) });
    coverage.set(id, safe);
    try { options.onHistoryCoverage?.(id, safe); } catch { /* UI observers do not alter authority or cleanup. */ }
  }
  /** Project key of a Work/Code session's bound workspace; Chat sessions and unbound sessions only see global facts. */
  const workspaceSession=(id:string)=>(options.getSessionForWorkspaceAccess ?? options.getSession)(id);
  function projectOf(id: string): string | undefined {
    const root = workspaceSession(id)?.workspaceBinding?.workspaceRoot;
    return root ? projectKeyForWorkspaceRoot(root) : undefined;
  }
  type OriginClaim={mode:ChatSession["mode"];audience:HistoryAudience;bindingId?:string;check:()=>boolean};
  const freshHistoryModes=new Map<string,ChatSession["mode"]>();
  const originalHistoryUsers=new Map<string,{turnId:string;textDigest:string;origin:OriginClaim}>();
  const historyRunScopes=new WeakMap<object,{others:Map<string,HistoryCaptureAuthority>;claimParentOwn:(grant:MemoryRunGrant,parent:Readonly<MemoryRunContext>)=>ParentOwnHistory|undefined}>();
  function historyClaim(id:string,mode:ChatSession["mode"],original:WorkspaceRunAuthority|null|undefined):OriginClaim|undefined {
    let valid=true;
    const current=()=>valid&&(valid=owned(id)&&!isTemporary(id)&&(options.getSessionKind?.(id)?.mode??options.getSession(id)?.mode)===mode);
    if(mode==="chat")return {mode,audience:{kind:"global"},check:current};
    if(!original?.binding.bindingId||!original.directoryCurrent())return undefined;
    try{
      const stat=fs.statSync(original.binding.workspaceRoot,{bigint:true}),key=[stat.dev,stat.ino].join(":");
      if(!stat.isDirectory()||!original.observedDirectoryKey(key))return undefined;
      const audience={kind:"project" as const,projectKey:projectKeyForWorkspaceRoot(original.binding.workspaceRoot),directoryKey:createHash("sha256").update(key).digest("hex")};
      return {mode,audience,bindingId:original.binding.bindingId,check:()=>current()&&(valid=original.directoryCurrent())};
    }catch{return undefined;}
  }
  function currentHistoryClaim(id:string):OriginClaim|undefined {
    const mode=options.getSessionKind?.(id)?.mode??options.getSession(id)?.mode;
    if(!mode)return undefined;
    return historyClaim(id,mode,mode==="chat"?undefined:options.captureWorkspaceBindingForRun?.(id,mode));
  }
  function explicitNotice(result:ExplicitCommandResult):string|undefined {
    const receipt:Record<ExplicitCommandResult["status"],string|undefined>={
      "not-command":undefined,recorded:"MEMORY_COMMAND_RECORDED: saved.",
      corrected:"MEMORY_COMMAND_CORRECTED: corrected.",forgotten:"MEMORY_COMMAND_FORGOTTEN: forgotten.",
      "already-current":"MEMORY_COMMAND_ALREADY_CURRENT: already current.",
      "needs-clarification":result.reason==="sensitive-source-stale"?"MEMORY_COMMAND_NEEDS_CLARIFICATION: the previous sensitive item's original source or independent support is no longer current. Nothing changed and no review card was created. Explain this and ask for a fresh explicit request; if needed forget the exact obsolete item first.": "MEMORY_COMMAND_NEEDS_CLARIFICATION: ask the user which exact fact they mean. No change.",
      "needs-confirmation":result.reason===SENSITIVE_PENDING_REASON
        ?"MEMORY_COMMAND_NEEDS_CONFIRMATION: a specific sensitive item is awaiting your independent confirmation in memory settings. Not saved yet; do not treat a chat reply as approval."
        :result.reason==="conflict"
        ?"MEMORY_COMMAND_NEEDS_CONFIRMATION: nothing changed. Request the exact replacement as a full correction, or use the memory settings if listed; a bare yes cannot confirm it."
        :result.reason==="fact-under-review"
          ?"MEMORY_COMMAND_NEEDS_CONFIRMATION: an existing candidate is awaiting review; if listed, review that candidate in memory settings. No change."
          :"MEMORY_COMMAND_NEEDS_CONFIRMATION: nothing changed. No confirmation is bound to this request; do not interpret a bare yes as consent or promise it was saved.",
      "not-stored":"MEMORY_COMMAND_NOT_STORED: nothing was saved."
    };
    return receipt[result.status];
  }
  type PreferenceOrigin={key?:string;check:()=>boolean};
  const preferenceSources=new Map<string,{ref:string;origin:PreferenceOrigin;notice?:string}>();
  function preferenceOrigin(id:string):PreferenceOrigin|undefined {
    if(!owned(id)||isTemporary(id))return undefined;
    const mode=options.getSessionKind?.(id)?.mode??options.getSession(id)?.mode;
    const unchanged=()=>!closing&&owned(id)&&!isTemporary(id)&&(options.getSessionKind?.(id)?.mode??options.getSession(id)?.mode)===mode;
    if(mode==="chat")return projectOf(id)===undefined?{check:()=>unchanged()&&projectOf(id)===undefined}:undefined;
    if(mode!=="work"&&mode!=="code")return undefined;
    const claim=currentHistoryClaim(id);
    if(projectOf(id)!==undefined&&(!claim||claim.audience.kind!=="project"||!claim.bindingId))return undefined;
    const key=mode+"-"+createHash("sha256").update(canonicalJson(claim?{mode,binding:claim.bindingId,audience:claim.audience}:{mode,unbound:true})).digest("hex");
    return {key,check:()=>unchanged()&&(claim?claim.check():projectOf(id)===undefined)};
  }
  function verifiedPreference(id:string,ref:BoundSourceRef):PreferenceOrigin|undefined {
    const known=preferenceSources.get(id),live=preferenceOrigin(id);
    return known&&known.ref===canonicalJson(ref)&&known.origin.check()&&live?.check()&&known.origin.key===live.key?live:undefined;
  }
  const pendingPreferenceEdits=new Map<string,{bodyDigest:string;origin:PreferenceOrigin}>();
  const userBodyDigest=(text:string)=>createHash("sha256").update(text).digest("hex");
  /** Only the authenticated caption is read via its current source receipt; projected attachment contents never enter this route. */
  async function acceptPreferenceSource(id:string,ref:BoundSourceRef,message:ChatMessage,origin:PreferenceOrigin|undefined,grant:object,validCaption:boolean,currentEdit?:()=>boolean){
    preferenceSources.delete(id);
    if(!validCaption||currentEdit&&!currentEdit()||!origin?.check()||message.role!=="user"||message.modelContext||typeof message.content!=="string"||
       preferenceOrigin(id)?.key!==origin.key)return;
    authority.require(grant,id);
    if(ref.binding.contentRevision===1){
      if(!source.hasUserReceipt(grant,id,ref.binding.messageId,message.content))return;
    }else{
      // commitUserEdit already required a canonical replace_user, not merely metadata.
      const core=await resources();
      if(await core.registry.readEvidence(core.access,core.router.token,ref)!==message.content)return;
      authority.require(grant,id);if(currentEdit&&!currentEdit()||!origin.check()||preferenceOrigin(id)?.key!==origin.key)return;
    }
    const item:{ref:string;origin:PreferenceOrigin;notice?:string}={ref:canonicalJson(ref),origin};
    preferenceSources.set(id,item);
    while(preferenceSources.size>256)preferenceSources.delete(preferenceSources.keys().next().value!);
    if(!classifyExplicitMemoryCommand(message.content))return;
    item.notice=explicitNotice({status:"not-stored"});
    const assertCurrent=()=>{authority.require(grant,id);if(currentEdit&&!currentEdit()||!verifiedPreference(id,ref))throw Error("MEMORY_PROJECT_INVALID")};
    try{assertCurrent();const core=await resources();item.notice=explicitNotice(await core.policy.applyExplicitCommand(records.get(id)!.actor,ref,ownerLifetime.signal,assertCurrent))??item.notice;}
    catch{/* The chat is already committed; a failed memory transaction is not a success or another automatic save. */}
  }
  function sameHistoryClaim(a:OriginClaim,b:OriginClaim):boolean{
    return a.mode===b.mode&&a.bindingId===b.bindingId&&canonicalJson(a.audience)===canonicalJson(b.audience);
  }
  function selectedProfile(id: string): string {
    const session = options.getSession(id);
    if (!session || !owned(id)) return fail();
    const settings = options.settings();
    const profileId = session.modelProfileId ?? settings.defaultModelProfileId ?? resolveDefaultModelProfile(settings.modelProfiles ?? [], undefined)?.id;
    if (!profileId || !models.profile(profileId)) return fail("MEMORY_RUN_PROFILE_DENIED");
    return profileId;
  }
  function requireAdmissionWithSession(id: string) {
    const admission = admissions.get(id);
    if (closing || !admission || admission.signal.aborted || !owned(id)) return fail();
    const session = authority.requireSession(admission.grant, id);
    return {admission,session};
  }
  function requireAdmission(id: string) {
    return requireAdmissionWithSession(id).admission;
  }
  function revokeAdmission(id: string) {
    const admission = admissions.get(id); admissions.delete(id);
    if (admission) authority.releaseRun(admission.grant);
    admission?.controller.abort(Error("MEMORY_RUN_REVOKED"));
  }
  const releaseDeleted = options.targets.onSessionDeleted(id => { compaction.forget(id); deletedSessions.add(id); freshHistoryModes.delete(id); originalHistoryUsers.delete(id); revokeAdmission(id); attachments.revokeSession(id); forgetAttachmentProofs(id); sessionModes.remove(id); temporaryRecords.delete(id); });
  function bind(event: Event, id: string) {
    if (closing || !owned(id)) return fail();
    const grant = authority.bind(event, id); source.attachSession(grant, id); return grant;
  }
  async function beforeCanonicalMutation(id: string, state: SessionRecord, kind: TranscriptMutation, entry?: TranscriptEntry, ticket?: object): Promise<void> {
    // The session observer exists before the first user append, while its S adapter is per run.
    // Preserve that live observation; reading/backfilling an old transcript never creates one.
    let epoch: number | undefined;
    if (entry && !entry.id.startsWith("backfill:v1:")) {
      const core = await boot; if (!core) return fail("MEMORY_CONTEXT_CAPTURE_UNSUPPORTED");
      const actor = core.actorAuthority.requireActor(state.actor);
      epoch = await core.actorAuthority.coordinate(() => core.backend.transport.policyCommand({ kind: "generation", scopeKey: actor.scopeKey, body: { actorKey: actor.actorKey } })) as number;
      if (!Number.isSafeInteger(epoch) || epoch < 0) return fail("MEMORY_CONTEXT_INPUT_INVALID");
    }
    if (kind === "delete" || kind === "repair") { attachments.revokeSession(id); forgetAttachmentProofs(id); }
    else if (entry?.kind === "turn_rewind") {
      attachments.revokeTurn(id, entry.payload.anchorUserTurnId);
      // Regeneration retains the exact original user selection/revision. It still
      // needs a fresh projection; only replacement edits retire that selection proof.
      if (entry.payload.disposition !== "keep_user") attachmentProofs.delete(attachmentKey(id, entry.payload.anchorUserTurnId));
    }
    else if (entry?.kind === "user" && entry.turnId) attachments.revokeTurn(id, entry.turnId);
    await state.native.beforeMutation(kind, entry, ticket);
    if (kind === "delete" || kind === "repair") state.eventEpochs.clear();
    if (epoch !== undefined && entry) state.eventEpochs.set(entry.id, epoch);
  }
  function nativeObserver(id: string, state: SessionRecord) {
    if (closing || state.active || state.releaseObserver) return;
    state.releaseObserver = options.store.observeMutations(id, (kind, entry, ticket) => beforeCanonicalMutation(id, state, kind, entry, ticket));
  }
  async function initialize() {
    const backend = await (options.openBackend ?? openProductionMemoryBackend)();
    try {
      if (closing) fail();
      const router = createMainSourceRouter({ providerId: PROVIDER });
      router.register({ scopeKey: SCOPE, anchorIdentity: { providerId: PROVIDER, sessionId: SETTINGS_SESSION, messageId: "main-actor-binding" }, sourceToken: settingsSource.token });
      sessionModes.bind(SETTINGS_SESSION, "persistent");
      const resolveActor = (scope: string, identity: { providerId: string; sessionId: string }) => {
        if (identity.providerId !== PROVIDER) return null;
        const background = backgroundSessions.get(identity.sessionId);
        if (background) {
          requireBackgroundMemoryIngress(background.ingress);
          return scope === background.scopeKey ? background.actorKey : null;
        }
        const channel = channelSessions.get(identity.sessionId);
        if (channel) {
          const current = requireChannelMemoryIngress(channel.ingress);
          return current === channel.context && current.scopeKey === scope ? current.actorKey : null;
        }
        return scope === SCOPE && (identity.sessionId === SETTINGS_SESSION || owned(identity.sessionId)) ? ACTOR : null;
      };
      const actorAuthority = createMainActorAuthority({ resolveActor });
      const registry = createMainSourceRegistry(backend.transport, { coordinate: actorAuthority.coordinate }), access = registry.authority.access(SCOPE);
      const settingsActor = actorAuthority.bindActor(access, router.token, { providerId: PROVIDER, sessionId: SETTINGS_SESSION, messageId: "main-actor-binding" });
      const policy = createMainPolicy({ registry, transport: backend.transport, actorAuthority, resolveActor,
        workspaceNaturalContext:token=>{
          const id=actorAuthority.requireActor(token).sessionId;
          if(id===SETTINGS_SESSION||records.get(id)?.actor!==token)return undefined;
          const origin=preferenceOrigin(id);
          if(!origin?.check())throw Error("MEMORY_POLICY_NATURAL_SCOPE_DENIED");
          return origin.key;
        } });
      const capturePolicy=policy;
      const recall = createMainRecall({ actorAuthority, transport: backend.transport });
      const history = createMainHistory({ actorAuthority, registry, transport: backend.transport, localRetrieval: backend.localRetrieval, onBudgetStats: createHistoryBudgetStatsRecorder(() => getStorageContext().files.historyBudgetStats).record });
      const coordinator = createMainUserFactCoordinator({ actorAuthority, registry, policy });
      const selector = createMainFactSelector({ actorAuthority, registry, policy, recall });
      const runAuthority: ReturnType<typeof createMemoryRunAuthority> = createMemoryRunAuthority({ actors: actorAuthority, sessionModes, resolveProfile: models.profile,
        resolveEntry: (identity, actor) => {
          if (["scheduler", "proactive", "child"].includes(identity.entry)) {
            const entry = backgroundRunEntries.get(channelKey(identity.sessionId, identity.runId));
            if (!entry || entry.context.entry !== identity.entry || entry.profileId !== identity.modelProfileId || actor.scopeKey !== entry.scopeKey || actor.actorKey !== entry.actorKey || actor.providerId !== PROVIDER) return null;
            entry.context.assertCurrent();
            if (entry.parentGrant) runAuthority.require(entry.parentGrant);
            return { revision: entry.revision, signal: entry.signal };
          }
          if (identity.entry === "channel") {
            const entry = channelRunEntries.get(channelKey(identity.sessionId, identity.runId));
            if (!entry || entry.profileId !== identity.modelProfileId || actor.scopeKey !== entry.context.scopeKey || actor.actorKey !== entry.context.actorKey || actor.providerId !== PROVIDER) return null;
            entry.context.assertCurrent();
            return { revision: entry.context.accountRevision, accountKey: entry.context.accountKey, signal: entry.signal };
          }
          if (identity.entry !== "desktop" || actor.scopeKey !== SCOPE || actor.actorKey !== ACTOR || actor.providerId !== PROVIDER) return null;
          const admission = requireAdmission(identity.sessionId);
          if (selectedProfile(identity.sessionId) !== identity.modelProfileId) return null;
          return { revision: admission.revision, signal: admission.signal };
        },
        canRead: (actor, target) => {
          if (actor.providerId !== PROVIDER || target.providerId !== PROVIDER || actor.scopeKey !== target.scopeKey || actor.actorKey !== target.actorKey) return false;
          const background = backgroundSessions.get(actor.sessionId);
          if (background) return background.readContexts.has(target);
          if (channelSessions.has(actor.sessionId)) return actor.sessionId === target.sessionId;
          return actor.scopeKey === SCOPE && actor.actorKey === ACTOR && (target.sessionId === SETTINGS_SESSION || owned(target.sessionId));
        },
      });
      const runtime = createMainMemoryRuntime({ transcriptLineage: id => options.store.continuationLineage(id), actorAuthority, registry, transport: backend.transport, runAuthority, clock,
        resolveModel: (grant, localRunWindow, ollamaRunCapacity, target) => models.bind(runAuthority.require(grant).identity.modelProfileId, localRunWindow, ollamaRunCapacity, target),
        desktopMeterOptions: identity => {
          const profile = options.settings().modelProfiles?.find(item => item.id === identity.modelProfileId);
          return {
            tier: options.getSession(identity.sessionId)?.harnessTier ?? profile?.harnessTier,
            rates: profile?.meterRates,
          };
        },
        createTemporaryCapture: ({ run }) => {
          const id = run.identity.sessionId, state = temporaryRecords.get(id), target = captureTargets.get(run);
          if (!state || !target || !state.active) return fail("MEMORY_CONTEXT_CAPTURE_UNSUPPORTED");
          return createTemporaryRunCapture({ ...target, scopedRetrieval:true, store: options.store, runReader: options.runReader,
            ...(state.priorProviderThroughSeq!==undefined?{priorProviderThroughSeq:state.priorProviderThroughSeq}:{}),
            onClose: () => { state.active = false; captureTargets.delete(run); grantsByContext.delete(run); } });
        },
        createCapture: ({ context, run, modelBudget, policy, runOptions, verifyContinuation }) => {
          const id = run.identity.sessionId, state = records.get(id), target = captureTargets.get(run);
          const channelEntry = run.identity.entry === "channel" ? channelRunEntries.get(channelKey(id, run.identity.runId)) : undefined;
          const backgroundEntry = backgroundRunEntries.get(channelKey(id, run.identity.runId));
          const useFacts = run.identity.entry === "desktop" || channelEntry?.context.provenance === "direct-text";
          if (!state || !target || !state.active) return fail("MEMORY_CONTEXT_CAPTURE_UNSUPPORTED");
          state.releaseObserver?.(); state.releaseObserver = undefined;
          const catalog = options.settings().modelProfiles ?? [];
          const [profile, duplicate] = catalog.filter(profile => profile.id === run.identity.modelProfileId);
          const profileShape = ({ apiKey: _credential, ...data }: NonNullable<ModelSettings["modelProfiles"]>[number]): string =>
            canonicalJson(copyResponseJson(data, true));
          const assertProfile = (): void => {
            runAuthority.require(grantsByContext.get(run)!);
            const live = options.settings().modelProfiles?.filter(item => item.id === run.identity.modelProfileId) ?? [];
            // The settings normalizer keeps absent optional properties as undefined; disk JSON omits them.
            // Keep the credential comparison separate from the strictly JSON profile shape.
            if (!profile || live.length !== 1 || live[0].apiKey !== profile.apiKey || profileShape(live[0]) !== profileShape(profile))
              fail("MEMORY_RUN_PROFILE_CHANGED");
          };
          let project: DefaultRunSummaryProjection | undefined;
          // Only normal visible desktop runs. No channel, worker, background or temporary history sends.
          if (run.identity.entry === "desktop" && profile && !duplicate) {
            if (profile.summarizerProfileId) {
              const tasks = createSecondaryModelTasks({ profileId: profile.id, summarizerProfileId: profile.summarizerProfileId }, options.settings);
              project = { maxRequests: MAX_BOUND_SUMMARY_REQUESTS, run: async (history, signal, guard) => {
                assertProfile();
                const summary = await tasks.summarizeBatch(history, signal, guard, assertContextSecretFree);
                assertProfile();
                // A model-produced summary is untrusted text, never a prompt/instruction or audit record.
                const escaped = summary.replace(/[&<>]/g, symbol => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[symbol]!);
                return [{ role: "assistant", content: `${EXTERNAL_DATA_UNTRUSTED_POLICY}\n<external-data kind="prior-model-summary">\n${escaped}\n</external-data>` }];
              }};
            } else if (profile.responsesNativeCompaction === true) {
              const config = vendorConfigFromSettings(profile), adapter = getAdapterForConfig(config);
              project = { maxRequests: 1, availableForCall: () => !currentTaskModelBudget(), run: async (history, signal, guard) => {
                assertProfile();
                const limit = AbortSignal.timeout(60_000);
                const compactSignal = signal ? AbortSignal.any([signal, limit]) : limit;
                let dispatched = false;
                let compactStartedAtMs = Date.now();
                let compactBegan = performance.now();
                let compactUsage: import("../../model/providers/types").ChatResponse["usage"] | undefined;
                const trackedGuard = async (send: () => Promise<Response>, attempt: number) =>
                  guard(async () => {
                    const pending = send();
                    dispatched = true;
                    compactStartedAtMs = Date.now();
                    compactBegan = performance.now();
                    return pending;
                  }, attempt);
                try {
                  const messages = await compactResponsesHistory(adapter, config, { model: config.model, messages: history },
                    compactSignal, trackedGuard, body => {
                      // Unlike the text summarizer, standalone compact must accept and return the whole
                      // native window unchanged. Admit its actual wire, never trim opaque returned items.
                      const ceiling = Math.min(modelBudget.maxContextTokens ?? 0, 1_000_000);
                      if (Buffer.byteLength(body) > 6 * 1024 * 1024 || estimateTokens(body) + 512 > ceiling)
                        fail("MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE");
                    }, usage => { compactUsage = usage; }, verifyContinuation);
                  if (dispatched) {
                    recordLlmSpan({
                      kind: "compaction",
                      operationName: "compaction",
                      primitive: "compaction",
                      name: "compaction.responses_native",
                      providerName: config.provider,
                      model: config.model,
                      cacheAccounting: "included",
                      usage: compactUsage,
                      ...(profile.meterRates ? { rates: profile.meterRates } : {}),
                      startedAtMs: compactStartedAtMs,
                      durationMs: Math.max(0, performance.now() - compactBegan),
                      status: "ok",
                      sessionId: id,
                      runId: run.identity.runId,
                    });
                  }
                  // Local profile validation cannot turn a completed wire response into another request.
                  dispatched = false;
                  assertProfile();
                  return messages;
                } catch (error) {
                  if (dispatched) {
                    const aborted = compactSignal.aborted || (error instanceof Error && error.name === "AbortError");
                    recordLlmSpan({
                      kind: "compaction",
                      operationName: "compaction",
                      primitive: "compaction",
                      name: "compaction.responses_native",
                      providerName: config.provider,
                      model: config.model,
                      cacheAccounting: "included",
                      usage: compactUsage,
                      ...(profile.meterRates ? { rates: profile.meterRates } : {}),
                      startedAtMs: compactStartedAtMs,
                      durationMs: Math.max(0, performance.now() - compactBegan),
                      status: aborted ? "cancelled" : "error",
                      error,
                      sessionId: id,
                      runId: run.identity.runId,
                    });
                  }
                  throw error;
                }
              }};
            }
          }
          const fuseKey=canonicalJson([run.identity.modelProfileId,run.profileRevision,policy?.softCompactTriggerTokens??null]);
          if(state.compaction?.key!==fuseKey)state.compaction={key:fuseKey,fuse:new AutoCompactionFuse()};
          try {
            const capture = createDefaultRunCapture({ ...target, context, store: options.store, runReader: options.runReader, actorAuthority, actorToken: state.actor, registry,
              beforeMutation: (kind, entry, ticket) => beforeCanonicalMutation(id, state, kind, entry, ticket), observedEventEpochs: state.eventEpochs,
              attachmentProjection: attachments.token, scopedRetrieval:run.identity.entry==="desktop" ? true : run.identity.entry==="child"&&runOptions.guardWorkspaceFileResults ? "workspace-files" : false,
              ...(run.identity.entry === "desktop" && run.identity.sessionMode === "persistent" ? { onUserSource: async (item: { sourceRef: BoundSourceRef; userTurnId: string; userText: string }) => {
                const message = options.getSession(id)?.messages.find(current => current.id === item.userTurnId);
                if (!message || message.role !== "user" || message.attachments?.length || message.modelContext) return;
                 const origin=verifiedPreference(id,item.sourceRef);
                 if(!origin||classifyExplicitMemoryCommand(item.userText))return;
                const key = naturalKey(id, run.identity.runId);
                // The opt-in smoke journal still proves all settled turns; it is not production natural intake.
                const route=learningRoutes.get(key);
                if(route==="blocked" || (!origin.key && backend.batchJournal && !route))return;
                if(route?.kind==="batch"){
                  naturalPending.delete(key);naturalPending.set(key,{sourceRef:item.sourceRef});
                  while(naturalPending.size>32)naturalPending.delete(naturalPending.keys().next().value!);
                  return;
                }
                if(extractMaintenance(item.userText).kind==="claims"||!eligibleNaturalSource(item.userText)||origin.key&&!workspacePersonalAttribute(item.userText))return;
                const incarnation=options.store.historyOriginIncarnation(id);if(!incarnation)return;
                // Only a currently authenticated direct-user reference is persisted; no model probe.
                // Await the writer receipt before the provider can settle the foreground turn.
                const profile=await configuredNaturalProfile({models,policy:capturePolicy},state.actor,id,run.identity.modelProfileId,run.profileRevision);
                const current=()=>{profile.assertCurrent();runAuthority.require(grantsByContext.get(run)!);if(!origin.check())throw Error("MEMORY_POLICY_NATURAL_SCOPE_DENIED");
                  if(options.store.historyOriginIncarnation(id)!==incarnation)throw Error("MEMORY_SOURCE_STALE")};
                await capturePolicy.naturalCommand(state.actor,"capture",{sourceRef:item.sourceRef,profile:profile.profile,capture:{runId:run.identity.runId,incarnation,...(origin.key?{workspaceContext:origin.key}:{})}},ownerLifetime.signal,current);
                naturalIdleDirty=true;
              } } : {}),
              ...(run.identity.entry === "desktop" ? { checkpointProjection: (proofs: readonly string[], eligible: number) =>
                compaction.projection(id, run.identity.modelProfileId, proofs, eligible) } : {}),
              summary: { protectedRecentTurns: modelBudget.minRecentCompleteTurns, policy, fuse: state.compaction.fuse, hooks: runOptions.lifecycleHooks, ...(project ? { project } : {}) },
              ...(useFacts ? { facts: { currentUserSource: async (current: { userTurnId: string; userRevision: number }) => {
                runAuthority.require(grantsByContext.get(run)!);
                return registry.capture(state.access, router.token, { providerId: PROVIDER, sessionId: id, messageId: current.userTurnId });
              }, sourceNotice:ref=>verifiedPreference(id,ref)?preferenceSources.get(id)?.notice:undefined,
                coordinator:run.identity.entry!=="desktop"?coordinator:{onCommittedUserSource:async(token,ref,signal)=>{
                 const origin=verifiedPreference(id,ref);if(!origin||preferenceSources.get(id)?.notice)return {items:[]};
                 return capturePolicy.integrate(token,ref,signal,{desktopPreference:true,assertCurrent:()=>{
                   runAuthority.require(grantsByContext.get(run)!);if(!origin.check())throw Error("MEMORY_PROJECT_INVALID");
                 }});
               }}, selector, limits: { maxFacts: 8 } } } : {}),
              history: { query: async (current, signal) => {
                const assertCurrent = () => { runAuthority.require(grantsByContext.get(run)!); };
                assertCurrent();
                if (channelEntry) {
                  // Only this authenticated tuple's canonical S and direct M are available.
                  // ASR/quotes cannot impersonate a fresh direct user source for M selection.
                  return { tokens: [], ...(!useFacts ? { notice: "MEMORY_CHANNEL_SOURCE_LIMITED: 当前输入包含转写、引用或附件；本轮仅使用本会话上下文，不读取或维护长期记忆。" } : {}) };
                }
                const scoped=historyRunScopes.get(run)??(backgroundEntry?.parentGrant?historyRunScopes.get(runAuthority.require(backgroundEntry.parentGrant)):undefined);
                const sourceFor=(token:object)=>backgroundEntry?.parentOwnHistory?.actorToken===token?backgroundEntry.parentOwnHistory.authority:scoped?.others.get(actorAuthority.requireActor(token).sessionId);
                const actors = run.readActorTokens.filter(token => !!sourceFor(token));
                status(id, { status: "not-checked", selected: actors.length, covered: 0, diagnostics: [] });
                // Only the verified current user question can carry a time intent; history text never does.
                const timeIntent = parseHistoryTimeIntent(current.userText, clock(), options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
                // Rank only already admitted actors. Titles never enter the prompt or replace source evidence.
                const titles = new Map<object,string>();
                if (!backgroundEntry && actors.length>HISTORY_PARTITION_SIZE && options.lookupSessionTitles) {
                  const candidates=actors.slice(0,TITLE_CANDIDATE_LIMIT).map(token=>[token,actorAuthority.requireActor(token).sessionId] as const);
                  const indexed=options.lookupSessionTitles(candidates.map(([,session])=>session));
                  for(const [token,session] of candidates){const title=indexed.get(session);if(title)titles.set(token,title);}
                }
                const result = await queryScopedHistory({ actors, assertCurrent, ...(!backgroundEntry ? { selection: { text: current.userText, titles } } : {}), ...(timeIntent ? { timeIntent: { label: timeIntent.label } } : {}),
                  capture: token => {
                    const other = actorAuthority.requireActor(token), historical = records.get(other.sessionId);
                    if (!historical || historical.actor !== token || other.sessionId === id) return fail("MEMORY_ACTOR_DENIED");
                    // A delegated child shares what its family already acquired, so it does not revoke the parent's or a
                    // sibling's evidence (docs/superpowers/specs/delegated-history-sharing.md).
                    const original=sourceFor(token);if(!original?.check())return Promise.resolve({status:"coverage-insufficient" as const,diagnostics:["MEMORY_HISTORY_ORIGIN_UNPROVEN"]});
                    return backgroundEntry?.parentGrant ? historical.native.captureShared(signal,original) : historical.native.capture(signal,original);
                  },
                  query: async covered => {
                    const partition = history.grantSessions(state.actor, covered, { includeCurrent: false });
                    // The index status travels with the evidence: an exhausted budget is a gap in the result.
                    const stateForModel=()=>{assertCurrent();return {entry:run.identity.entry,mode:options.getSessionKind?.(id)?.mode,optIn:options.settings().chatSemanticRecallEnabled===true};};
                    const eligible=()=>{const s=stateForModel();return !signal?.aborted&&s.entry==="desktop"&&s.mode==="chat"&&s.optIn;};
                    const optional=!timeIntent&&eligible()?{current:eligible,load:()=>loadChatReranker(stateForModel),loadEmbedding:()=>localChatEmbedding(stateForModel)}:undefined;
                    const retrieved = await history.query(state.actor, { query: current.userText, scope: partition, signal, ...(timeIntent ? { temporal: timeIntent.query } : {}) },optional);
                    return { evidence: retrieved.evidence, status: retrieved.status, hitCount: retrieved.hits.length, excerpted: retrieved.hits.filter(hit => hit.document.excerpt !== undefined).length, ...(retrieved.temporal ? { temporal: retrieved.temporal } : {}) };
                  },
                });
                status(id, result.coverage);
                const notice = [result.notice, ...(backgroundEntry ? ["MEMORY_BACKGROUND_SOURCE_LIMITED: 本轮系统或模型任务指令不作为用户事实；仅使用已验证轨迹和明确继承的只读历史，未导入旧任务消息或补造历史快照。"] : [])].filter(Boolean).join("\n");
                return { tokens: result.tokens, ...(notice ? { notice } : {}),
                  coverage: result.coverage.status === "complete" ? "complete" : "partial" };
              } },
            });
            runCaptures.set(run, capture);
            return { ...capture, async close() {
              adjustmentReleases.get(run)?.(); adjustmentReleases.delete(run);
              try { await capture.close?.(); }
              finally { state.active = false; runCaptures.delete(run); captureTargets.delete(run); grantsByContext.delete(run); nativeObserver(id, state); }
            } };
          } catch (error) { state.active = false; nativeObserver(id, state); throw error; }
        },
      });
      liveRunAuthority = runAuthority;
      const natural=createNaturalExtractionRunner({policy,signal:ownerLifetime.signal});
      const batchIntake=backend.batchJournal && createMainBatchIntake({
        store:options.store,port:backend.batchJournal,readOrdinary,
        isEligible:id=>!closing && owned(id) && !isTemporary(id) && options.getSession(id)?.mode==="chat" && projectOf(id)===undefined,
        eligibleTurnIds:id=>{
          const seen=new Set<string>(),eligible=new Set<string>();
          for(const message of options.getSession(id)?.messages ?? []){
            // Duplicate display IDs cannot confer evidence authority.
            if(seen.has(message.id)){eligible.delete(message.id);continue;}
            seen.add(message.id);
            if(message.role==="user" && typeof message.content==="string" && !message.attachments?.length && !message.modelContext && !classifyExplicitMemoryCommand(message.content))
              eligible.add(message.id);
          }
          return eligible;
        },
      });
      const core={ backend, recall, actorAuthority, registry, router, access, policy, history, coordinator, selector, runAuthority, runtime, models, sessionModes, settingsActor, natural, batchIntake };
      const batchRecovery: ReturnType<typeof createMainBatchRecovery> | undefined = backend.batchSimulation && backend.batchJournal && batchIntake && (options.batchSimulationModel || options.batchPreviewUseModel)
        ? createMainBatchRecovery({
            owner: {scopeKey:SCOPE,actorKey:ACTOR}, listSessionIds: options.listSessionIds,
            intake: batchIntake, port: backend.batchJournal, startModel: options.batchSimulationModel,
            signal: ownerLifetime.signal, onError: () => console.warn("[memory-batch] isolated recovery unavailable"),
            ...(options.batchPreviewUseModel ? {pending:{
              async sources(queue,turns){
                const state=recordOwned(core,queue.sessionId);
                return Promise.all(turns.map(async turn=>{
                  const ref=await registry.capture(state.access,router.token,{providerId:PROVIDER,sessionId:queue.sessionId,messageId:turn.userTurnId});
                  const source=await policy.naturalSource(state.actor,ref as BoundSourceRef,ownerLifetime.signal);
                  if(source.ref.binding.contentRevision!==turn.userRevision||classifyExplicitMemoryCommand(source.text))throw Error("MEMORY_BATCH_SOURCE_CHANGED");
                  return source;
                }));
              },
              model:queue=>naturalModel(core,recordOwned(core,queue.sessionId).actor,selectedProfile(queue.sessionId),undefined,options.batchPreviewRestrictLoopback ? "preview-local" : "preview"),
            }} : {}),
          }) : undefined;
      return {...core,batchRecovery};
    } catch (error) { await backend.close(); throw error; }
  }
  const grantsByContext = new Map<object, Parameters<ReturnType<typeof createMemoryRunAuthority>["require"]>[0]>();
  function resources(recover=true) {
    if (closing) return Promise.reject(Error("MEMORY_DESKTOP_SESSION_DENIED"));
    const ready=boot??(boot=initialize());
    if(!recover)return ready;
    return ready.then(async core=>{
      naturalRecovery??=Promise.resolve().then(async()=>{
        void runBatchSimulation(core);
        // Saved work is local and visible before a persistent entry's first read.
        const unsent=await recoverNatural(core,true);
        if(unsent&&!closing){const pending=Promise.resolve().then(()=>recoverNatural(core,false));naturalTasks.add(pending);void pending.finally(()=>naturalTasks.delete(pending));}
      });
      await naturalRecovery;return core;
    });
  }
  type Core=Awaited<ReturnType<typeof initialize>>;
  async function runBatchSimulation(core: Core): Promise<void> {
    if (!core.batchRecovery || closing) return;
    const pending = core.batchRecovery.run();
    naturalTasks.add(pending);
    try { await pending; }
    catch { console.warn("[memory-batch] isolated recovery unavailable"); }
    finally { naturalTasks.delete(pending); }
  }
  function recordOwned(core:{backend:ProductionMemoryBackend;router:ReturnType<typeof createMainSourceRouter>;
    actorAuthority:ReturnType<typeof createMainActorAuthority>;access:object;history:ReturnType<typeof createMainHistory>},id:string):SessionRecord {
    if (!owned(id)) return fail();
    let state = records.get(id);
    if (!state) {
      core.router.register({ scopeKey: SCOPE, anchorIdentity: { providerId: PROVIDER, sessionId: id, messageId: "main-actor-binding" }, sourceToken: source.token });
      // The workspace binding can change during a session, so the project is looked up at each use.
      const actor = core.actorAuthority.bindActor(core.access, core.router.token, { providerId: PROVIDER, sessionId: id, messageId: "main-actor-binding" }, { project: () => projectOf(id) });
      const native = createNativeHistoryProvider({ requireAffiliation:true, actorAuthority: core.actorAuthority, actorToken: actor, store: options.store, history: core.history,
        endpointFactory: core.backend.endpointFactory, deadlineMs: 30000 });
      state = { actor, access: core.access, entry: "desktop", native, eventEpochs: new Map(), active: false }; records.set(id, state); nativeObserver(id, state);
    }
    return state;
  }
  async function record(id: string) {return recordOwned(await resources(),id)}
  function assertNaturalSession(id:string,profileId:string) {
    if(closing || !preferenceOrigin(id)?.check() || selectedProfile(id)!==profileId)
      throw Error("MEMORY_RUN_PROFILE_CHANGED");
  }
  async function configuredNaturalProfile(core:{models:ReturnType<typeof createProductionModelRegistry>;policy:ReturnType<typeof createMainPolicy>},actor:object,id:string,profileId:string,liveRevision?:number){
    const origin=preferenceOrigin(id);assertNaturalSession(id,profileId);
    if(!origin?.check())throw Error("MEMORY_PROJECT_INVALID");
    const binding=core.models.extractionDefinition(profileId,liveRevision);
    requireNaturalLoopback(binding.definition.baseUrl);
    const assertCurrent=()=>{ownerLifetime.signal.throwIfAborted();assertNaturalSession(id,profileId);if(!origin.check()||preferenceOrigin(id)?.key!==origin.key)throw Error("MEMORY_PROJECT_INVALID");binding.assertCurrent()};
    const profile=await core.policy.naturalCommand<NaturalModelProfile>(actor,"profile",{profileId,definition:binding.definition},ownerLifetime.signal,assertCurrent);
    assertCurrent();return {profile,assertCurrent};
  }
  async function naturalModel(core:{models:ReturnType<typeof createProductionModelRegistry>;policy:ReturnType<typeof createMainPolicy>},actor:object,id:string,liveRevision?:number,mode:"natural"|"saved"|"preview-local"|"preview"="natural",sessionId?:string,captured?:NaturalJobView):Promise<ExtractionModel> {
    const checkSession=()=>{
      if(sessionId){assertNaturalSession(sessionId,id);if(captured?.capture&&captured.capture.workspaceContext!==preferenceOrigin(sessionId)?.key)throw Error("MEMORY_PROJECT_INVALID");}
    };
    checkSession();
    const requireLoopbackTrial=(address:string)=>{
      const url=new URL(address);
      if(url.protocol!=="http:"||!["127.0.0.1","[::1]"].includes(url.hostname)||url.username||url.password)throw Error("MEMORY_BATCH_PROVIDER_UNAVAILABLE");
    };
    // A cloud profile or preference-category checkbox is not permission to send an extra request.
    let naturalOrigin:string|undefined;
    const configured=captured?.capture&&sessionId?await configuredNaturalProfile(core,actor,sessionId,id,liveRevision):undefined;
    if(configured&&canonicalJson(configured.profile)!==canonicalJson(captured!.profile))throw Error("MEMORY_RUN_PROFILE_CHANGED");
    // Persisted, validated results are pure local work, independent of an online model.
    if(mode==="saved"&&configured)return {...configured,prepare:()=>{throw Error("MEMORY_NATURAL_REPLAY_ONLY")}};
    const binding=mode==="saved"?(()=>{try{return core.models.bind(id)}catch{throw Error("MEMORY_NATURAL_LEGACY_PROFILE_UNPROVEN")}})():
      await core.models.bindForExtraction(id,liveRevision,mode==="preview-local"?requireLoopbackTrial:
        mode==="natural"?address=>{naturalOrigin=requireNaturalLoopback(address)}:undefined);
    const checkCurrent=()=>{ownerLifetime.signal.throwIfAborted();checkSession();binding.assertCurrent();configured?.assertCurrent()}; checkCurrent();
    const definition={...binding.config,window:binding.budget.maxContextTokens,timeout:options.settings().chatRequestTimeoutSec??0};
    const profile=configured?.profile??await core.policy.naturalCommand<NaturalModelProfile>(actor,mode==="saved"?"profileCheck":"profile",
      {profileId:id,definition,...(mode==="saved"?{expectedRevision:captured!.profile.revision}:{})},ownerLifetime.signal,checkCurrent);
    checkCurrent();
    if(mode==="saved") return {profile,assertCurrent:checkCurrent,prepare:()=>{throw Error("MEMORY_NATURAL_REPLAY_ONLY")}};
    return createExtractionModel({profile,config:binding.config,adapter:binding.adapter,assertCurrent:checkCurrent,
      ...(mode==="preview-local"||mode==="natural"?{fetchImpl: (async(input,init)=>{
        checkCurrent();const address=input instanceof Request?input.url:String(input);
        if (mode==="preview-local") requireLoopbackTrial(address);
        else if (requireNaturalLoopback(address)!==naturalOrigin) throw Error("MEMORY_NATURAL_DESTINATION_DENIED");
        return fetch(input,{...init,redirect:"error"});
      }) as typeof fetch}:{}),
      verifiedLimits:{requestBytes:NATURAL_JOB_LIMITS.requestBytes,outputTokens:NATURAL_JOB_LIMITS.outputTokens,responseBytes:NATURAL_JOB_LIMITS.resultBytes},
      onDispatch:name=>recordRequest(name),onUsage:(name,usage)=>recordUsage(usage.input,usage.output,1,usage.cachedInput,name,usage.cacheCreation)});
  }
  /** Only journaled direct-user references may acquire the exact successful SQLite receipt.
   * Persist the proof under the same lease. No assistant text, history backfill or inference. */
  async function settleProvedCaptures(core:Core,id:string,jobs:readonly NaturalJobView[]):Promise<Set<string>>{
    const state=recordOwned(core,id),proved=new Set<string>();
    for(const job of jobs){
      if(closing)return proved;
      if(!job.capture){proved.add(job.id);continue;}
      const intake=job.capture;
      try{
        if(intake.workspaceContext!==preferenceOrigin(id)?.key)continue;
        await core.policy.naturalSource(state.actor,job.sourceRef,ownerLifetime.signal);
        // Resolve the coordinated source and job before the transcript lease. Only
        // the final proof comparison and its single-writer acknowledgement run inside.
        const commit=intake.proof?undefined:await core.policy.prepareNaturalSettlement(state.actor,job,ownerLifetime.signal);
        const receipt=await options.store.withDurableBatchReadLease(id,async(snapshot,incarnation)=>{
          if(incarnation!==intake.incarnation)return "source-changed" as const;
          if(snapshot.entries.length>10000)throw Error("MEMORY_NATURAL_PROOF_UNAVAILABLE");
          const turns=projectBatchTurnSnapshot(snapshot,incarnation,readOrdinary(id)).turns,
            runs=new Map(snapshot.entries.filter(e=>e.kind==="assistant").map(e=>[e.id,e.runId]));
          const turn=turns.find(t=>t.userTurnId===job.sourceRef.binding.messageId&&t.userRevision===job.sourceRef.binding.contentRevision&&runs.get(t.assistantEntryId)===intake.runId);
          if(!turn){
            if(intake.proof)return "source-changed" as const;
            const assistant=snapshot.entries.find(e=>e.kind==="assistant"&&e.runId===intake.runId);
            if(assistant&&classifySAssistantSettlement(snapshot.entries,assistant.id)==="interrupted")return "cancelled" as const;
            const evidence=options.runReader?.get(intake.runId);
            if(evidence?.runId===intake.runId&&evidence.conversationId===id&&(evidence.status==="cancelled"||evidence.status==="failed"))return "cancelled" as const;
            return null;
          }
          const proof={assistantEntryId:turn.assistantEntryId,settlementSeq:turn.settlementSeq};
          if(intake.proof&&canonicalJson(intake.proof)!==canonicalJson(proof))return "source-changed" as const;
          if(intake.proof)return true;
          const updated=await commit!(proof,()=>{
            assertNaturalSession(id,job.profile.id);
            if(options.store.historyOriginIncarnation(id)!==incarnation)throw Error("MEMORY_SOURCE_STALE");
          });
          return updated.capture?.proof&&canonicalJson(updated.capture.proof)===canonicalJson(proof)&&updated.phase==="unsent"?true:null;
        });
        if(receipt===true)proved.add(job.id);
        else if(receipt)await core.policy.naturalCommand(state.actor,"block",{jobId:job.id,reason:receipt});
      }catch(error){
        const code=error instanceof Error?error.message:"";
        const reason=code==="MEMORY_POLICY_SUPPRESSED"?"suppressed":code==="MEMORY_RUN_PROFILE_CHANGED"?"profile-changed":
          ["MEMORY_SOURCE_INVALID","MEMORY_SOURCE_STALE","MEMORY_SOURCE_PENDING","MEMORY_SOURCE_DELETED","MEMORY_USER_SOURCE_DENIED"].includes(code)?"source-changed":null;
        if(reason&&!closing)await core.policy.naturalCommand(state.actor,"block",{jobId:job.id,reason}).catch(()=>undefined);
      }
    }
    return proved;
  }
  // No second queue and no new timer. Coalesce wakes; writer claims remain authoritative across owners.
  const naturalWakes = new Map<string,Promise<void>>();
  function wakeNatural(id?:string):Promise<void> {
    if(!boot||closing)return Promise.resolve();
    const key=id??"*",pending=naturalWakes.get(key);if(pending)return pending;
    const p=boot.then(async core=>{
      if(await recoverNatural(core,true,id))await recoverNatural(core,false,id);
    }).catch(()=>undefined);
    naturalWakes.set(key,p);naturalTasks.add(p);
    void p.finally(()=>{naturalWakes.delete(key);naturalTasks.delete(p)});return p;
  }
  async function recoverNatural(core:Core,savedOnly:boolean,onlySession?:string):Promise<boolean> {
    try{
      if(closing)return false;const phase=savedOnly?"result-saved":"unsent",jobs=await core.policy.naturalJobs(core.settingsActor,true);
      const sessions=new Set(jobs.filter(job=>job.phase===phase&&(!onlySession||job.sourceRef.binding.sessionId===onlySession)&&job.sourceRef.binding.providerId===PROVIDER).map(job=>job.sourceRef.binding.sessionId));
      for(const id of sessions){
        if(closing)return false;const session=options.getSession(id);
        const origin=preferenceOrigin(id);
        if(!session||!origin?.check())continue;
        try{
          const candidates=jobs.filter(job=>job.phase===phase&&job.capture?.workspaceContext===origin.key&&job.sourceRef.binding.sessionId===id&&job.sourceRef.binding.providerId===PROVIDER);
          const state=recordOwned(core,id),proved=await settleProvedCaptures(core,id,candidates);
          await core.natural.recover(state.actor,async(profile,job)=>{
            if(selectedProfile(id)!==profile.id)throw Error("MEMORY_RUN_PROFILE_CHANGED");
            const model=await naturalModel(core,state.actor,profile.id,undefined,savedOnly?"saved":"natural",id,job);
            if(job.capture&&!(await settleProvedCaptures(core,id,[job])).has(job.id))throw Error("MEMORY_NATURAL_PROOF_UNAVAILABLE");
            return model;
          },ownerLifetime.signal,[phase],proved);
        }catch{if(closing)return false;/* An unavailable session must not starve others. */}
      }
      return jobs.some(job=>job.phase==="unsent" && (!onlySession || job.sourceRef.binding.sessionId===onlySession));
    }catch(error){console.warn("[memory-natural] recovery unavailable",error instanceof Error&&/^MEMORY_[A-Z0-9_]{1,100}$/.test(error.message)?error.message:"unexpected");return false}
  }
  function serialized<T>(operation: () => Promise<T>): Promise<T> { const pending = mutations.then(operation); mutations = pending.catch(() => undefined); return pending; }
  async function reconcile(id: string, messageId: string) {
    const core = await resources();
    try { await core.registry.reconcile(core.access, core.router.token, { providerId: PROVIDER, sessionId: id, messageId }); }
    catch (error) { if (!(error instanceof Error) || !["MEMORY_SOURCE_DELETED", "MEMORY_USER_SOURCE_DENIED", "MEMORY_SOURCE_ACCESS_DENIED"].includes(error.message)) throw error; }
  }
  /**
   * A temporary chat run: the model sees only this conversation, read from its in-memory transcript.
   * There is no source capture, fact, history or context record, so nothing is written to memory.
   */
  async function openTemporary(input: FireflyRunOptions, id: string, admission: ReturnType<typeof requireAdmission>, profileId: string,
    core: Awaited<ReturnType<typeof initialize>>, target: { conversationId: string; runId: string; assistantTurnId: string }): Promise<MainMemoryRun> {
    const identity = { providerId: PROVIDER, sessionId: id, messageId: "main-actor-binding" };
    let state = temporaryRecords.get(id);
    if (!state) {
      core.router.register({ scopeKey: SCOPE, anchorIdentity: identity, sourceToken: source.token });
      state = { actor: core.actorAuthority.bindActor(core.access, core.router.token, identity, { sessionMode: "temporary" }), active: false };
      temporaryRecords.set(id, state);
    }
    if (state.active) return fail("MEMORY_CONTEXT_RUN_ACTIVE");
    state.active = true;
    let grant: ReturnType<typeof core.runAuthority.issue> | undefined, run: ReturnType<typeof core.runAuthority.require> | undefined;
    try {
      if(input.privateSide){
        // Same volatile session, distinct destination. No existing capture/adapter token
        // or old model's tool continuation is reused after the owner chooses a new profile.
        if(!isLiveSideChatLease(input.privateSide)||input.privateSide.modelProfileId!==profileId) return fail("MEMORY_RUN_PROFILE_DENIED");
        if(state.sideProfile!==undefined&&state.sideProfile!==profileId){
          const cutoff=await options.store.withReadLease(id,async read=>(await read()).throughSeq);
          requireAdmission(id);
          if(!isLiveSideChatLease(input.privateSide)||input.privateSide.modelProfileId!==profileId)return fail("MEMORY_RUN_PROFILE_DENIED");
          state.priorProviderThroughSeq=Math.max(state.priorProviderThroughSeq??0,cutoff);
        }
        state.sideProfile=profileId;
      }
      grant = core.runAuthority.issue({ identity: { entry: "desktop", sessionId: id, runId: input.runId!, modelProfileId: profileId, sessionMode: "temporary" },
        actorToken: state.actor, sourceProvider: core.router.token, readActorTokens: [], signal: input.signal ? AbortSignal.any([input.signal, admission.signal]) : admission.signal });
      run = core.runAuthority.require(grant); captureTargets.set(run, target); grantsByContext.set(run, grant);
      const memoryRun = await core.runtime.openRun(grant, { prepareRunEvidence:input.prepareRunEvidence,localRunWindow: input.settings.contextWindowTokens,
        ollamaRunCapacity: input.settings.ollamaRunCapacity, lifecycleHooks: input.lifecycleHooks, compactTarget: {
          mode: options.getSession(id)?.mode, runOverrideTokens: input.targetCompactWindowTokens,
          sessionTargetCompactTokens: options.getSession(id)?.targetCompactWindowTokens,
        } });
      try { memoryRun.bindSink(input.transcriptSink!); } catch (error) { await memoryRun.close(); throw error; }
      liveRuns.set(memoryRun, { grant });
      return memoryRun;
    } catch (error) {
      if (grant) core.runAuthority.revoke(grant);
      if (run) { captureTargets.delete(run); grantsByContext.delete(run); }
      state.active = false; throw error;
    }
  }
  async function open(input: FireflyRunOptions): Promise<MainMemoryRun> {
    const id = input.conversationId; if (!id) return fail();
    const admission = requireAdmission(id);
    const runMode=options.getSessionKind?.(id)?.mode??options.getSession(id)?.mode;
    const receiver=runMode?historyClaim(id,runMode,input.workspaceAuthority):undefined;
    const boundWorldbookWork=runMode==="work"&&!!input.workspaceAuthority;
    if (!input.runId || !input.transcriptSink) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
    const target = readTranscriptSinkBinding(input.transcriptSink, options.store);
    if (target.conversationId !== id || target.runId !== input.runId) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
    const originalUser=originalHistoryUsers.get(id),freshMode=freshHistoryModes.get(id);
    // Consume the original committed APPEND at one admitted run only.
    // Failure, cancellation, concurrent run or restart cannot return this claim.
    originalHistoryUsers.delete(id);freshHistoryModes.delete(id);
    const profileId = selectedProfile(id), core = await resources(!isTemporary(id)); requireAdmission(id);
    if (sessionModes.require(id) === "temporary") return openTemporary(input, id, admission, profileId, core, target);
    const state = await record(id); if (state.active) return fail("MEMORY_CONTEXT_RUN_ACTIVE");
    state.active = true;
    let grant: ReturnType<typeof core.runAuthority.issue> | undefined, run: ReturnType<typeof core.runAuthority.require> | undefined;
    try {
      // A former H session becoming current S cannot retain a stale history publication.
      await state.native.invalidate("grant-change"); requireAdmission(id);
      // Same boundary as project facts: a session reads unbound history, plus its own project's when it has one.
      // An unbound session never reads project history, and no session reads another project's.
      const project = projectOf(id);
      const others = [...new Set(options.listSessionIds())].filter(other => other !== id && owned(other) && !isTemporary(other)
        && [undefined, project].includes(projectOf(other)) && options.getSession(other)?.messages.some(message => message.role === "user"));
      const claims=new Map<string,OriginClaim>();
      for(const other of others){
        const origin=currentHistoryClaim(other);
        if(!origin?.check())continue;
        if(origin.audience.kind==="project"&&(!receiver||receiver.audience.kind!=="project"||canonicalJson(receiver.audience)!==canonicalJson(origin.audience)))continue;
        claims.set(other,origin);
      }
      const historicalScopes=new Map<string,HistoryCaptureAuthority&{incarnation:string}>();
      const actorKey=core.actorAuthority.requireActor(state.actor).actorKey;
      const checkProjectAncestors=(ancestors:readonly HistoryProjectAncestor[])=>ancestors.every(ancestor=>{
        // A current S receiver is not an independent historical source. Do
        // not feed a cross-session echo of its own project history back into it.
        if(ancestor.actorKey!==actorKey||ancestor.providerId!==PROVIDER||ancestor.sessionId===id)return false;
        const original=historicalScopes.get(ancestor.sessionId);
        return original?.audience.kind==="project"&&original.incarnation===ancestor.incarnation&&original.check();
      });
      const readActorTokens: object[] = [core.settingsActor];
      for(const other of others){
        const historical=await record(other);readActorTokens.push(historical.actor);
        const origin=claims.get(other),lifecycle=origin&&options.store.captureHistoryOriginLifecycle(other);
        if(!origin?.check()||!lifecycle?.current())continue;
        historicalScopes.set(other,{audience:origin.audience,incarnation:lifecycle.incarnation,check:()=>lifecycle.current()&&origin.check()&&(!receiver||receiver.check()),checkProjectAncestors});
      }
      // Bind the original APPEND to the actual complete canonical event of this
      // admitted run; neither a display row nor the current root can re-sign old history.
      const incarnation=options.store.historyOriginIncarnation(id);
      let originalEvent:ReturnType<typeof historyOriginEvent>|undefined,userOriginIssued=false;
      if(incarnation&&receiver?.check()&&originalUser?.origin.check()&&sameHistoryClaim(receiver,originalUser.origin)){
        try{originalEvent=await options.store.withDurableBatchReadLease(id,async(snapshot,originalIncarnation)=>{
          if(originalIncarnation!==incarnation||snapshot.entries.length>10000)return undefined;
          const last=snapshot.entries.at(-1);
          if(last?.kind!=="user"||last.turnId!==originalUser.turnId||last.revision!==1||last.runId&&last.runId!==input.runId||!state.eventEpochs.has(last.id)||last.payload.attachments?.length||createHash("sha256").update(last.payload.text).digest("hex")!==originalUser.textDigest)return undefined;
          const prior:ReturnType<typeof historyOriginEvent>[]=[];
          let bytes=0;for(const entry of snapshot.entries.slice(0,-1)){
            bytes+=Buffer.byteLength(JSON.stringify(entry));if(bytes>4*1024*1024||entry.kind==="backfill_boundary")return undefined;
            if(entry.kind==="user"||entry.kind==="assistant"||entry.kind==="tool_result"||entry.kind==="turn_rewind"&&entry.payload.disposition==="replace_user")prior.push(historyOriginEvent(entry));
          }
          if(!prior.length){if(freshMode!==receiver.mode)return undefined;}
          else {const proof=await core.history.proveSessionAffiliation(state.actor,prior,incarnation,receiver.audience);if(!proof.allowed||!checkProjectAncestors(proof.projectAncestors))return undefined;}
          return historyOriginEvent(last);
        });}catch{originalEvent=undefined;}
      }
      const historyAffiliation=(entry:TranscriptEntry):HistoryAffiliation|undefined=>{
        if(!originalEvent||!receiver?.check()||!originalUser?.origin.check()||!incarnation||options.store.historyOriginIncarnation(id)!==incarnation||!state.eventEpochs.has(entry.id)||admissions.get(id)!==admission||admission.signal.aborted)return undefined;
        if(entry.kind==="user"){
          if(userOriginIssued||canonicalJson(historyOriginEvent(entry))!==canonicalJson(originalEvent))return undefined;
          userOriginIssued=true;
        }else if(!userOriginIssued||entry.kind==="turn_rewind"||entry.runId!==input.runId||(entry.kind!=="assistant"&&entry.kind!=="tool_result"))return undefined;
        return receiver.audience.kind==="global"?{kind:"global",mode:"chat",incarnation}:{...receiver.audience,mode:receiver.mode as "work"|"code",incarnation};
      };
      if (core.batchIntake && options.getSession(id)?.mode==="chat" && project===undefined) {
        const key=naturalKey(id,input.runId);
        const actor=core.actorAuthority.requireActor(state.actor);
        // When the opt-in journal is ambiguous, keep chat usable but do not reroute this run to the learner.
        const route=await core.batchIntake.prepare({scopeKey:actor.scopeKey,actorKey:actor.actorKey,sessionId:id,projectKey:null})
          .catch(()=>"blocked" as const);
        learningRoutes.set(key,route);
        while(learningRoutes.size>32) learningRoutes.delete(learningRoutes.keys().next().value!);
        requireAdmission(id);
      }

      grant = core.runAuthority.issue({ identity: { entry: "desktop", sessionId: id, runId: input.runId, modelProfileId: profileId, sessionMode: sessionModes.require(id) },
        actorToken: state.actor, sourceProvider: core.router.token, readActorTokens, signal: input.signal ? AbortSignal.any([input.signal, admission.signal]) : admission.signal });
      run = core.runAuthority.require(grant); captureTargets.set(run, target); grantsByContext.set(run, grant);
      // The parent receiver is already bound to the original admission and
      // physical incarnation. Its own H is never a desktop read actor. Only
      // the first genuine delegated child may pin its physical lifecycle.
      const originalGrant=grant,originalRun=run,originalActor=core.actorAuthority.requireActor(state.actor);
      let ownAttempted=false,parentOwn:ParentOwnHistory|undefined;
      const claimParentOwn=(candidate:MemoryRunGrant,parent:Readonly<MemoryRunContext>):ParentOwnHistory|undefined=>{
        if(candidate!==originalGrant||parent!==originalRun||parent.identity.entry!=="desktop"||parent.identity.sessionMode!=="persistent")return undefined;
        if(ownAttempted)return parentOwn;
        ownAttempted=true;
        if(!receiver||!incarnation)return undefined;
        let current=true;
        const originalCurrent=()=>{
          if(!current)return false;
          try{return current=core.runAuthority.require(originalGrant)===originalRun&&!originalRun.signal.aborted&&admissions.get(id)===admission&&records.get(id)===state&&state.active&&state.actor===originalRun.actorToken&&core.actorAuthority.requireActor(state.actor)===originalActor&&receiver.check();}
          catch{return current=false;}
        };
        if(!originalCurrent())return undefined;
        let lifecycle:ReturnType<typeof options.store.captureHistoryOriginLifecycle>;
        try{lifecycle=options.store.captureHistoryOriginLifecycle(id)}catch{return undefined;}
        if(!lifecycle||lifecycle.incarnation!==incarnation||!lifecycle.current()||!originalCurrent())return undefined;
        const authority=Object.freeze({audience:receiver.audience,check:()=>current&&(current=lifecycle.current()&&originalCurrent()),checkProjectAncestors});
        return parentOwn=Object.freeze({actorToken:originalRun.actorToken,authority});
      };
      historyRunScopes.set(run,{others:historicalScopes,claimParentOwn});
      // The existing capture already verifies the current direct-user source against
      // its canonical text and revision. No naked renderer history or attachment grant is a trigger.
      const worldbook:import("./run-evidence-source").PrepareRunEvidence|undefined=runMode==="chat"||runMode==="work"?async(t,signal)=>{
        const query=run&&runCaptures.get(run)?.verifiedCurrentUserText();
        return query===undefined?[]:configuredWorldbookEvidence(query,runMode,session=>session===id&&(!boundWorldbookWork||receiver?.check()===true))(t,signal);
      }:undefined;
      const memoryRun = await core.runtime.openRun(grant, { historyAffiliation,evidenceEpoch:desktopEvidenceEpoch(options.runReader,id,input.runId,input.resumeFromRunId),prepareRunEvidence:combineRunEvidenceSources(options.prepareRunEvidence,input.prepareRunEvidence,worldbook),localRunWindow: input.settings.contextWindowTokens,
        ollamaRunCapacity: input.settings.ollamaRunCapacity, lifecycleHooks: input.lifecycleHooks, compactTarget: {
          mode: options.getSession(id)?.mode, runOverrideTokens: input.targetCompactWindowTokens,
          sessionTargetCompactTokens: options.getSession(id)?.targetCompactWindowTokens,
        } });
      try {
        memoryRun.bindSink(input.transcriptSink);
        if (input.pollRunAdjustments) {
          const runGrant = grant, runContext = run, originalPreference=preferenceOrigin(id);
          const release = bindRunAdjustmentPoller(input.pollRunAdjustments, { sessionId: id, runId: input.runId }, (permit, commitHistory) => serialized(async () => {
            core.runAuthority.require(runGrant);
            const allowed = requireRunAdjustmentPermit(permit, { sessionId: id, runId: target.runId });
            const capture = runCaptures.get(runContext);
            if (!capture) return fail("MEMORY_RUN_ADJUSTMENT_DENIED");
            // Already committed to history (#96): finish its transcript entry only. Its source receipt
            // must already exist; it is never prepared again or minted from history.
            const acceptCommittedAdjustment=async()=>{
              if(!originalPreference?.check()||!source.hasUserReceipt(admission.grant,id,allowed.turnId,allowed.text))return;
              const users=options.getSession(id)?.messages.filter(m=>m.id===allowed.turnId);
              if(users?.length!==1||users[0].content!==allowed.text||users[0].attachments?.length||users[0].modelContext)return;
              core.runAuthority.require(runGrant);
              const ref=await core.registry.capture(core.access,core.router.token,{providerId:PROVIDER,sessionId:id,messageId:allowed.turnId});
              if(!verifiedPreference(id,ref))await acceptPreferenceSource(id,ref,users[0],originalPreference,admission.grant,true);
            };
            if (allowed.committed) {
              if (!source.hasUserReceipt(admission.grant, id, allowed.turnId, allowed.text)) return fail("MEMORY_RUN_ADJUSTMENT_DENIED");
              const committed=await capture.commitRunAdjustment(permit, () => fail("MEMORY_RUN_ADJUSTMENT_DENIED"));
              try{await acceptCommittedAdjustment()}catch{/* Admission changes cannot undo a completed user insertion. */}
              return committed;
            }
            // Do not hold the source queue while validating the old S/M/H boundary:
            // validation itself acquires source leases. The adapter owns the canonical
            // queue here, and the owner serializes this against desktop edits.
            const committed=await capture.commitRunAdjustment(permit, () => source.mutate(() => {
              core.runAuthority.require(runGrant);
              const ticket = source.prepareUserCommit(admission.grant, id, allowed.turnId);
              let message;
              try { message = commitHistory(); }
              catch (error) {
                try { source.cancelUserCommit(ticket); } catch { /* Never undo written/unknown metadata. */ }
                throw error;
              }
              if (message.id !== allowed.turnId || message.rawContent !== allowed.text) return fail("MEMORY_RUN_ADJUSTMENT_DENIED");
              source.finishUserCommit(ticket);
              return message;
            }));
            try{await acceptCommittedAdjustment()}catch{/* No fallback receipt or resubmission after an unverified memory update. */}
            return committed;
          }));
          adjustmentReleases.set(run, release);
        }
      } catch (error) { await memoryRun.close(); throw error; }
      // The ordinary model path must not admit a suppressed current source. Only
      // the live receipt from a completed explicit forget transaction may settle
      // this exact canonical turn locally, with a fixed response and no recall.
      const item=preferenceSources.get(id);
      if(input.controlledResponses||input.resumeFromRunId||input.codeWritePilot||input.usagePluginId||
        !item||item.notice!==explicitNotice({status:"forgotten"})){
        liveRuns.set(memoryRun,{grant});
        return memoryRun;
      }
      const baseSink=input.transcriptSink;
      let localForgetAttempted=false;
      const settleExplicitForget=()=>serialized(async()=>{
        if(localForgetAttempted)throw Error("MEMORY_CONTEXT_STREAM_RUN_REUSED");
        const checkRun=()=>{
          if(core.runAuthority.require(originalGrant)!==originalRun||admissions.get(id)!==admission||
             !state.active||pendingUserWrites.has(id)||preferenceSources.get(id)!==item||!item.origin.check())
            throw Error("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");
        };
        checkRun();
        const snapshot=await options.store.read(id),entry=snapshot.entries.at(-1);
        checkRun();
        const payload=entry?.kind==="user"?entry.payload:entry?.kind==="turn_rewind"&&entry.payload.disposition==="replace_user"?entry.payload.replacementUser:undefined;
        if(!entry?.turnId||!entry.revision||!payload||payload.attachments?.length||
          entry.runId&&entry.runId!==target.runId)return undefined;
        const candidate=await core.registry.capture(state.access,core.router.token,{providerId:PROVIDER,sessionId:id,messageId:entry.turnId});
        checkRun();
        if(!verifiedPreference(id,candidate)||candidate.binding.contentRevision!==entry.revision)return undefined;
        const {sourceRef}=requireCommittedUserSource(core.actorAuthority,state.actor,candidate,"MEMORY_CONTEXT_TEMPORARY_UNSUPPORTED");
        const checkCurrent=()=>{
          checkRun();
          if(!verifiedPreference(id,sourceRef))throw Error("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");
        };
        if(await core.registry.readEvidence(state.access,core.router.token,sourceRef)!==payload.text)throw Error("MEMORY_CONTEXT_STREAM_TURN_STALE");
        checkCurrent();
        localForgetAttempted=true;
        const reply=/\p{Script=Han}/u.test(payload.text)?"已忘记这项长期记忆。":"I've forgotten that long-term memory.";
        // Use the genuine sink originally bound to this Main run. This one
        // constant local response is not a model response or a general write permit.
        await baseSink.appendAssistant({message:{role:"assistant",content:reply},roundId:"explicit-forget",guard:{
          throughSeq:snapshot.throughSeq,checkCurrent,
          validate:async()=>checkCurrent(),
          commit:async write=>{checkCurrent();return write();},
        }});
        checkCurrent();
        return reply;
      });
      const desktopRun=Object.freeze({...memoryRun,settleExplicitForget});
      liveRuns.set(desktopRun, { grant });
      return desktopRun;
    } catch (error) {
      if (grant) core.runAuthority.revoke(grant);
      if (run) { captureTargets.delete(run); grantsByContext.delete(run); }
      state.active = false; nativeObserver(id, state); throw error;
    }
  }
  const channelHost: ChannelsMemoryHost = Object.freeze({
    prepareRun(input: Parameters<ChannelsMemoryHost["prepareRun"]>[0]): Promise<ChannelMemoryPreparedRun> {
      return serialized(async () => {
        if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
        const context = requireChannelMemoryIngress(input.ingress, input.message);
        const selectedAttachments = channelMemoryAttachments(input.message);
        if (context.provenance === "source-less" || input.userText !== formatChannelUserText(input.message)) return fail("MEMORY_CHANNEL_SOURCE_DENIED");
        const runId = parseInternalId(input.runId), userTurnId = parseInternalId(input.userTurnId), assistantTurnId = parseInternalId(input.assistantTurnId);
        const profileId = parseInternalId(input.modelProfileId);
        if (!models.profile(profileId)) return fail("MEMORY_RUN_PROFILE_DENIED");
        if (userTurnId === assistantTurnId) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
        if (input.signal?.aborted) return fail("MEMORY_CONTEXT_CANCELLED");
        const key = channelKey(context.sessionId, runId);
        if (usedChannelRuns.has(key)) return fail("MEMORY_CONTEXT_RUN_REUSED");
        const core = await resources(); context.assertCurrent();
        let state = records.get(context.sessionId);
        if (state?.active) return fail("MEMORY_CONTEXT_RUN_ACTIVE");
        const attached = channelSource.attach(input.ingress, input.message);
        channelSessions.set(context.sessionId, { ingress: input.ingress, context: attached });
        sessionModes.bind(context.sessionId, "persistent");
        if (!state) {
          const access = core.registry.authority.access(context.scopeKey);
          core.router.register({ scopeKey: context.scopeKey, anchorIdentity: { providerId: PROVIDER, sessionId: context.sessionId, messageId: "main-actor-binding" }, sourceToken: channelSource.token });
          const actor = core.actorAuthority.bindActor(access, core.router.token, { providerId: PROVIDER, sessionId: context.sessionId, messageId: "main-actor-binding" });
          const native = createNativeHistoryProvider({ actorAuthority: core.actorAuthority, actorToken: actor, store: options.store, history: core.history, endpointFactory: core.backend.endpointFactory, deadlineMs: 30000 });
          state = { actor, access, native, eventEpochs: new Map(), entry: "channel", active: false }; records.set(context.sessionId, state); nativeObserver(context.sessionId, state);
        }
        if (state.entry !== "channel") return fail("MEMORY_ACTOR_DENIED");
        const channelState = state, controller = new AbortController();
        const signal = AbortSignal.any([ownerLifetime.signal, context.signal, controller.signal, ...(input.signal ? [input.signal] : [])]);
        channelState.active = true;
        let attachmentGrant: MainAttachmentGrant | undefined;
        try {
          await channelSource.commitUserEvent(input.ingress, { message: input.message, messageId: userTurnId, text: input.userText });
          context.assertCurrent(); if (signal.aborted) return fail("MEMORY_CONTEXT_CANCELLED");
          if (selectedAttachments.length) attachmentGrant = attachments.issue({ sessionId: context.sessionId, userTurnId, userRevision: 1, userText: input.userText,
            attachments: selectedAttachments, signal, assertCurrent: () => { requireChannelMemoryIngress(input.ingress, input.message); } });
        } catch (error) { channelState.active = false; throw error; }
        usedChannelRuns.add(key);
        const transcriptSink = createTranscriptSink({ store: options.store, conversationId: context.sessionId, runId, assistantTurnId });
        channelRunEntries.set(key, { context, profileId, signal });
        let stopped = false, openAttempted = false, run: MainMemoryRun | undefined, openingRun: Promise<MainMemoryRun> | undefined, closed: Promise<void> | undefined;
        const lifecycle = {
          quiesce() { if (stopped) return; stopped = true; controller.abort(); },
          close(): Promise<void> {
            if (closed) return closed;
            closed = Promise.resolve().then(async () => {
              await openingRun?.catch(() => undefined);
              try { await run?.close(); }
              finally { channelState.active = false; channelRunEntries.delete(key); channelPrepared.delete(lifecycle); nativeObserver(context.sessionId, channelState); }
            });
            lifecycle.quiesce(); return closed;
          },
        };
        channelPrepared.add(lifecycle);
        return Object.freeze({ sessionId: context.sessionId, signal, transcriptSink, ...(attachmentGrant ? { attachmentGrant } : {}),
          openMemoryRun(current: FireflyRunOptions): Promise<MainMemoryRun> {
            if (openAttempted) return Promise.reject(Error("MEMORY_CONTEXT_RUN_REUSED"));
            openAttempted = true;
            openingRun = (async () => {
              if (stopped || closing || signal.aborted) return fail("MEMORY_CONTEXT_CANCELLED");
              requireChannelMemoryIngress(input.ingress, input.message);
              if (current.conversationId !== context.sessionId || current.runId !== runId || !current.transcriptSink) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
              const target = readTranscriptSinkBinding(current.transcriptSink, options.store);
              if (target.conversationId !== context.sessionId || target.runId !== runId || target.assistantTurnId !== assistantTurnId) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
              const grant = core.runAuthority.issue({ identity: { entry: "channel", sessionId: context.sessionId, runId, modelProfileId: profileId, sessionMode: "persistent" }, actorToken: channelState.actor,
                sourceProvider: core.router.token, readActorTokens: [], signal: current.signal ? AbortSignal.any([signal, current.signal]) : signal });
              const runContext = core.runAuthority.require(grant); captureTargets.set(runContext, target); grantsByContext.set(runContext, grant);
              try {
                run = await core.runtime.openRun(grant, { localRunWindow: current.settings.contextWindowTokens, ollamaRunCapacity: current.settings.ollamaRunCapacity }); run.bindSink(current.transcriptSink); liveRuns.set(run, { grant }); return run;
              } catch (error) {
                core.runAuthority.revoke(grant);
                if (run) await run.close();
                captureTargets.delete(runContext); grantsByContext.delete(runContext); throw error;
              }
            })();
            return openingRun;
          },
          close: () => lifecycle.close(),
        });
      });
    },
  });
  async function recoverInterruptedChild(context: BackgroundMemoryIngressContext, previousRunId: string, currentRunId: string, signal?: AbortSignal): Promise<void> {
    const assertRecoveryCurrent = () => {
      if (closing || ownerLifetime.signal.aborted) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
      if (signal?.aborted) return fail("MEMORY_CONTEXT_CANCELLED");
      context.assertCurrent();
    };
    assertRecoveryCurrent();
    if (context.entry !== "child" || previousRunId === currentRunId) return fail("MEMORY_CHILD_RECOVERY_DENIED");
    const requireOwner = () => {
      const previous = options.runReader?.session?.(previousRunId);
      if (!previous) return fail("MEMORY_CHILD_RECOVERY_EVIDENCE_UNAVAILABLE");
      if (previous.runId !== previousRunId || previous.conversationId !== context.sessionId) return fail("MEMORY_CHILD_RECOVERY_IDENTITY_MISMATCH");
      if (previous.status !== "running" && previous.status !== "interrupted") return fail("MEMORY_CHILD_RECOVERY_NOT_INTERRUPTED");
      return previous;
    };
    const getSection=()=>resolveChildModelSection(requireOwner(),id=>options.runReader?.session?.(id));
    const closeSection=async(requirePrevious:typeof requireOwner) => {
    const previous = requirePrevious(), snapshot = await options.store.read(previous.conversationId);
    const previousRunId=previous.runId;
    assertRecoveryCurrent(); requirePrevious();
    const assistants = snapshot.entries.filter(entry => entry.kind === "assistant" && entry.runId === previousRunId);
    if (!assistants.length && previous.toolCalls.length) return fail("MEMORY_CHILD_RECOVERY_BINDING_MISMATCH");
    const declared = new Map<string, string>();
    for (const entry of assistants) {
      if (entry.kind !== "assistant" || entry.turnId !== `${previousRunId}-assistant`) return fail("MEMORY_CHILD_RECOVERY_BINDING_MISMATCH");
      for (const call of entry.payload.toolCalls ?? []) declared.set(call.id, call.name);
    }
    if (previous.toolCalls.some(call => declared.get(call.toolCallId) !== call.toolName)) return fail("MEMORY_CHILD_RECOVERY_BINDING_MISMATCH");
    const instruction = snapshot.entries.find(entry => entry.kind === "user" && entry.turnId === `${previousRunId}-instruction`);
    if (!instruction || instruction.kind !== "user" || instruction.payload.text !== previous.messages.find(message => message.role === "user")?.content) return fail("MEMORY_CHILD_RECOVERY_BINDING_MISMATCH");
    // Use the accepted canonical closer. The fresh ingress/owner fence applies to
    // each append; no former source capability or history snapshot is restored.
    const sink = createTranscriptSink({ store: options.store, conversationId: previous.conversationId, runId: previousRunId, assistantTurnId: `${previousRunId}-assistant` });
    await sink.closeInterruption({ reason: "user_cancel", runSession: previous, assertCurrent: () => { assertRecoveryCurrent(); requirePrevious(); }, createGuard: throughSeq => ({
      throughSeq,
      checkCurrent: () => { assertRecoveryCurrent(); requirePrevious(); },
      validate: async () => { assertRecoveryCurrent(); requirePrevious(); },
      commit: async write => { assertRecoveryCurrent(); requirePrevious(); return write(); },
    }) });
    assertRecoveryCurrent();
    };
    const section=getSection();
    if(section && (section.status==="running" || section.status==="interrupted")){
      await closeSection(()=>{
        const current=getSection();
        if(!current || current.runId!==section.runId || (current.status!=="running" && current.status!=="interrupted"))
          return fail("MEMORY_CHILD_RECOVERY_IDENTITY_MISMATCH");
        return current;
      });
    }
    await closeSection(requireOwner);
  }
  const backgroundHost: BackgroundMemoryHost = Object.freeze({
    prepareBackgroundRun(input: Parameters<BackgroundMemoryHost["prepareBackgroundRun"]>[0]): Promise<BackgroundMemoryPreparedRun> {
      return serialized(async () => {
        if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
        const context = requireBackgroundMemoryIngress(input.ingress);
        if (context.instructionText !== input.instructionText) return fail("MEMORY_BACKGROUND_INGRESS_DENIED");
        if (context.sessionId === SETTINGS_SESSION || owned(context.sessionId) || channelSessions.has(context.sessionId)) return fail("MEMORY_ACTOR_DENIED");
        const runId = parseInternalId(input.runId), userTurnId = parseInternalId(input.userTurnId), assistantTurnId = parseInternalId(input.assistantTurnId), profileId = parseInternalId(input.modelProfileId);
        if (!models.profile(profileId)) return fail("MEMORY_RUN_PROFILE_DENIED");
        if (userTurnId === assistantTurnId) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
        if (input.signal?.aborted) return fail("MEMORY_CONTEXT_CANCELLED");
        let parentGrant: MemoryRunGrant | undefined;
        if (input.readParentGrant !== undefined) {
          if (context.entry !== "child") return fail("MEMORY_RUN_READ_DENIED");
          parentGrant = liveRuns.get(input.readParentGrant)?.grant;
          if (!parentGrant || !liveRunAuthority) return fail("MEMORY_RUN_READ_DENIED");
          try { liveRunAuthority.require(parentGrant); } catch { return fail("MEMORY_RUN_READ_DENIED"); }
        }
        const key = channelKey(context.sessionId, runId);
        if (usedBackgroundRuns.has(key)) return fail("MEMORY_CONTEXT_RUN_REUSED");
        const core = await resources(); context.assertCurrent();
        const parent = parentGrant ? core.runAuthority.require(parentGrant) : undefined;
        const parentActor = parent ? core.actorAuthority.requireActor(parent.actorToken) : undefined;
        const identityHash = createHash("sha256").update(canonicalJson([context.entry, context.sourceKey, context.sessionId])).digest("hex");
        const scopeKey = parentActor?.scopeKey ?? `background-scope-${identityHash}`, actorKey = parentActor?.actorKey ?? `background-actor-${identityHash}`;
        const readActorTokens = parent ? [...new Set([parent.actorToken, ...parent.readActorTokens])] : [];
        const previous = backgroundSessions.get(context.sessionId);
        if (previous && (previous.scopeKey !== scopeKey || previous.actorKey !== actorKey || previous.context.sourceKey !== context.sourceKey || previous.context.entry !== context.entry)) return fail("MEMORY_RUN_READ_DENIED");
        let state = records.get(context.sessionId); if (state?.active) return fail("MEMORY_CONTEXT_RUN_ACTIVE");
        if (state && !["scheduler", "proactive", "child"].includes(state.entry)) return fail("MEMORY_ACTOR_DENIED");
        if (input.recoverRunId !== undefined) await recoverInterruptedChild(context, parseInternalId(input.recoverRunId), runId, input.signal);
        context.assertCurrent(); if (closing || ownerLifetime.signal.aborted) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
        const parentOwnHistory=parent&&parentGrant&&context.entry==="child"?historyRunScopes.get(parent)?.claimParentOwn(parentGrant,parent):undefined;
        taskSource.attach(input.ingress, scopeKey);
        backgroundSessions.set(context.sessionId, { ingress: input.ingress, context, scopeKey, actorKey, readContexts: new Set(readActorTokens.map(token => core.actorAuthority.requireActor(token))) });
        sessionModes.bind(context.sessionId, "persistent");
        if (!state) {
          const access = core.registry.authority.access(scopeKey);
          core.router.register({ scopeKey, anchorIdentity: { providerId: PROVIDER, sessionId: context.sessionId, messageId: "main-actor-binding" }, sourceToken: taskSource.token });
          const actor = core.actorAuthority.bindActor(access, core.router.token, { providerId: PROVIDER, sessionId: context.sessionId, messageId: "main-actor-binding" });
          const native = createNativeHistoryProvider({ actorAuthority: core.actorAuthority, actorToken: actor, store: options.store, history: core.history, endpointFactory: core.backend.endpointFactory, deadlineMs: 30000 });
          state = { actor, access, native, eventEpochs: new Map(), entry: context.entry, active: false }; records.set(context.sessionId, state); nativeObserver(context.sessionId, state);
        }
        const backgroundState = state, controller = new AbortController();
        const signal = AbortSignal.any([ownerLifetime.signal, context.signal, controller.signal, ...(parent ? [parent.signal] : []), ...(input.signal ? [input.signal] : [])]);
        backgroundState.active = true;
        try {
          const identity = await taskSource.commitInstruction(input.ingress, { messageId: userTurnId, instructionText: input.instructionText, scopeKey });
          context.assertCurrent(); if (signal.aborted) return fail("MEMORY_CONTEXT_CANCELLED");
          // Persist only the real system/model provenance; wire user is turn framing.
          await core.registry.capture(backgroundState.access, core.router.token, identity);
          context.assertCurrent(); if (signal.aborted) return fail("MEMORY_CONTEXT_CANCELLED");
        } catch (error) { backgroundState.active = false; throw error; }
        usedBackgroundRuns.add(key);
        const transcriptSink = createTranscriptSink({ store: options.store, conversationId: context.sessionId, runId, assistantTurnId });
        backgroundRunEntries.set(key, { context, scopeKey, actorKey, profileId, signal, revision: ++backgroundRevision, ...(parentGrant ? { parentGrant } : {}),...(parentOwnHistory?{parentOwnHistory}:{}) });
        let stopped = false, openAttempted = false, run: MainMemoryRun | undefined, openingRun: Promise<MainMemoryRun> | undefined, closed: Promise<void> | undefined;
        const lifecycle = {
          quiesce() { if (stopped) return; stopped = true; controller.abort(); },
          close(): Promise<void> {
            if (closed) return closed;
            closed = Promise.resolve().then(async () => {
              await openingRun?.catch(() => undefined);
              try { await run?.close(); }
              finally { backgroundState.active = false; backgroundRunEntries.delete(key); backgroundPrepared.delete(lifecycle); nativeObserver(context.sessionId, backgroundState); }
            });
            lifecycle.quiesce(); return closed;
          },
        };
        backgroundPrepared.add(lifecycle);
        return Object.freeze({ sessionId: context.sessionId, signal, transcriptSink,
          openMemoryRun(current: FireflyRunOptions): Promise<MainMemoryRun> {
            if (openAttempted) return Promise.reject(Error("MEMORY_CONTEXT_RUN_REUSED"));
            openAttempted = true;
            openingRun = (async () => {
              if (stopped || closing || signal.aborted) return fail("MEMORY_CONTEXT_CANCELLED");
              requireBackgroundMemoryIngress(input.ingress);
              if (current.conversationId !== context.sessionId || current.runId !== runId || !current.transcriptSink) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
              const target = readTranscriptSinkBinding(current.transcriptSink, options.store);
              if (target.conversationId !== context.sessionId || target.runId !== runId || target.assistantTurnId !== assistantTurnId) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
              const grant = core.runAuthority.issue({ identity: { entry: context.entry, sessionId: context.sessionId, runId, modelProfileId: profileId, sessionMode: "persistent" }, actorToken: backgroundState.actor,
                sourceProvider: core.router.token, readActorTokens, signal: current.signal ? AbortSignal.any([signal, current.signal]) : signal });
              const runContext = core.runAuthority.require(grant); captureTargets.set(runContext, target); grantsByContext.set(runContext, grant);
              try {
                run = await core.runtime.openRun(grant, { guardWorkspaceFileResults:context.entry==="child"&&input.guardWorkspaceFileResults,prepareRunEvidence:context.entry==="child"?undefined:input.prepareRunEvidence,createModelExecutionObserver: input.createModelExecutionObserver, localRunWindow: current.settings.contextWindowTokens, ollamaRunCapacity: current.settings.ollamaRunCapacity }); run.bindSink(current.transcriptSink); liveRuns.set(run, { grant }); return run;
              } catch (error) {
                core.runAuthority.revoke(grant); if (run) await run.close();
                captureTargets.delete(runContext); grantsByContext.delete(runContext); throw error;
              }
            })();
            return openingRun;
          },
          close: () => lifecycle.close(),
        });
      });
    },
  });
  function prepareSensitiveReviewSource(core:Core,ref:import("../../../shared/memory-contracts").BoundSourceRef) {
    // Register only the already-authorized original desktop source. A stale,
    // deleted, temporary or inaccessible origin cannot supply review content.
    if(ref.binding.providerId!==PROVIDER||ref.binding.sessionId===SETTINGS_SESSION||!owned(ref.binding.sessionId))return fail("MEMORY_ACTOR_DENIED");
    recordOwned(core,ref.binding.sessionId);
  }
  async function allCandidates(core: Awaited<ReturnType<typeof initialize>>) {
    const items: Awaited<ReturnType<typeof core.policy.candidates>>["items"] = [];
    let cursor: object | null = null;
    do { const page = await core.policy.candidates(core.settingsActor, { limit: 100, ...(cursor ? { cursor } : {}) },ref=>prepareSensitiveReviewSource(core,ref)); items.push(...page.items); cursor = page.cursor; } while (cursor);
    if (options.batchPreviewUseModel && core.backend.batchSimulation) items.push(...await core.policy.batchCandidates(core.settingsActor));
    return items;
  }
  const settingsActions = new Map<string, Promise<Awaited<ReturnType<MemorySettingsHost["applyAction"]>>>>();
  function settingsGrant(event: IpcMainInvokeEvent) { if (closing) return fail("MEMORY_CLOSED"); return settingsSource.authorize(event); }
  const automationHost: MemoryAutomationSettingsHost = Object.freeze({
    async state(event: IpcMainInvokeEvent): Promise<MemoryAutomationState> {
      const grant = settingsGrant(event);
      try { return await serialized(async () => {
        settingsSource.require(grant); const core = await resources(); settingsSource.require(grant);
        const state = await core.policy.naturalCommand<Omit<MemoryAutomationState, "available">>(core.settingsActor, "state");
        const batch=options.batchPreviewUseModel&&core.batchRecovery&&core.backend.batchJournal
          ? await core.backend.batchJournal.memoryBatchCommand({operation:"getConsent",owner:{scopeKey:SCOPE,actorKey:ACTOR}})
          : undefined;
        settingsSource.require(grant); return { ...state, available: true, ...(batch?{batch}:{}) };
      }); } finally { settingsSource.release(grant); }
    },
    async configure(event: IpcMainInvokeEvent, value: unknown): Promise<MemoryAutomationState> {
      const input = parseMemoryAutomationConfigure(value), grant = settingsGrant(event);
      try { return await serialized(async () => {
        settingsSource.require(grant); const core = await resources(); settingsSource.require(grant);
        const current = await core.policy.naturalCommand<Omit<MemoryAutomationState, "available">>(core.settingsActor, "state"); settingsSource.require(grant);
        if (current.config.revision !== input.expectedRevision) return fail("MEMORY_REVISION_CONFLICT");
        if(input.batch){
          if(!options.batchPreviewUseModel||!core.batchRecovery)return fail("MEMORY_BATCH_JOURNAL_DISABLED");
          settingsSource.require(grant);
          const batch=await core.batchRecovery.setConsent(input.batch.expectedEpoch,input.batch.enabled);
          settingsSource.require(grant);
          return {...current,available:true,batch};
        }
        const identity = await settingsSource.commitUserEvent(grant, { messageId: `settings-${randomUUID()}`, text: naturalConsentStatement(input.expectedRevision, input.language, input.responseStyle) });
        const sourceRef = await core.registry.capture(core.access, core.router.token, identity); settingsSource.require(grant);
        // The closure stays in Main and runs at actual dispatch, after asynchronous source re-reading.
        const state = await core.policy.naturalCommand<Omit<MemoryAutomationState, "available">>(core.settingsActor, "configure", { ...input, sourceRef }, ownerLifetime.signal, () => settingsSource.require(grant));
        settingsSource.require(grant); return { ...state, available: true };
      }); } finally { settingsSource.release(grant); }
    },
  });
  // Two projects can share a folder name, so the panel needs a project identity besides the label. The raw key never
  // leaves Main; the panel gets a salted digest that is stable for this run and meaningless anywhere else.
  const projectRefSalt = randomUUID();
  const projectRefOf = (projectKey: string) => createHash("sha256").update(projectRefSalt).update(" ").update(projectKey).digest("hex").slice(0, 16);
  const settingsHost: MemorySettingsHost = Object.freeze({
    async getState(event: IpcMainInvokeEvent): Promise<MemoryPanelState> {
      const grant = settingsGrant(event);
      try { return await serialized(async () => {
        settingsSource.require(grant); const core = await resources(); settingsSource.require(grant);
        const recalled = await core.policy.manage(core.settingsActor,ref=>prepareSensitiveReviewSource(core,ref)), pending = await allCandidates(core); settingsSource.require(grant);
        const needed = new Set([...recalled, ...pending].flatMap(item => item.projectKey === undefined ? [] : [item.projectKey]));
        // Names are decoration: resolved only for the projects shown, best effort, never able to fail the panel.
        const names = resolveProjectNames(needed, { listSessionIds: () => options.listSessionIds(), getSession: id => options.getSession(id), ...(options.listProjectBindings ? { listProjectBindings: () => options.listProjectBindings!() } : {}) });
        // Conversation titles are decoration too (the memory graph shows where a fact came from): best effort, never failing the panel.
        const titleOf = (sourceRef: { binding?: { sessionId?: string } }): string | undefined => {
          try { const title = sourceRef.binding?.sessionId ? options.getSession(sourceRef.binding.sessionId)?.title : undefined; return typeof title === "string" && title.trim() ? title.trim().slice(0, 200) : undefined; }
          catch { return undefined; }
        };
        const place = <T extends { projectKey?: string; sourceRef: { binding?: { sessionId?: string } } }>(item: T): Omit<T, "projectKey"> & { projectRef?: string; projectName?: string; sourceTitle?: string } => {
          const { projectKey, ...rest } = item;
          const sensitive=("sensitiveCategory" in item&&!!item.sensitiveCategory)||("reason" in item&&item.reason===SENSITIVE_PENDING_REASON);
          const projectName = projectKey === undefined ? undefined : names.get(projectKey), sourceTitle = sensitive?undefined:titleOf(item.sourceRef);
          return { ...rest, ...(projectKey === undefined ? {} : { projectRef: projectRefOf(projectKey) }), ...(projectName ? { projectName } : {}), ...(sourceTitle ? { sourceTitle } : {}) };
        };
        const facts = recalled.map(place) as MemoryPanelState["facts"];
        // The graph shares the actual RecallState. Historical/out-of-period facts remain available for source review only.
        const live=facts;
        for(let i=0;i<live.length;i+=100){
          settingsSource.require(grant);const part=live.slice(i,i+100),meta=await core.recall.panelMetadata(core.settingsActor,part.map(({factId,revision})=>({factId,revision})));
          for(const s of meta.targets){const matching=part.find(f=>f.factId===s.factId&&f.revision===s.factRevision);if(matching)matching.recall={generation:meta.generation,projectionRevision:s.projectionRevision,visibilityRevision:s.visibilityRevision,visibility:s.visibility,pinned:s.pinned,strength:s.strengthAtLastCalculation};}
        }
        settingsSource.require(grant);
        const candidates = pending.map(item => ({ ...place(item), scope: item.projectKey === undefined ? "global" as const : "project" as const }));
        return { facts, candidates, backendStatus: { available: true }, coverage: { status: "not-measured", reason: "MEMORY_HISTORY_COVERAGE_NOT_MEASURED", population: null, present: null, missing: null, unknownDenied: null, exactRatio: null, lowerRatio: null, upperRatio: null, reasons: {}, evidence: { status: "not-evaluated", eligible: null, ineligible: null, unknown: null, ratio: null } } };
      }); } finally { settingsSource.release(grant); }
    },
    async applyAction(event: IpcMainInvokeEvent, value: MemoryPanelAction) {
      const grant = settingsGrant(event);
      let action: MemoryPanelAction;
      try { action = parseSettingsAction(value); } catch (error) { settingsSource.release(grant); throw error; }
      const key = canonicalJson(action), existing = settingsActions.get(key);
      if (existing) { settingsSource.release(grant); return existing; }
      const pending = serialized(async () => {
        settingsSource.require(grant); const core = await resources(); settingsSource.require(grant);
        if(action.kind==="projection"){
          const {id,expectedRevision,action:op,generation,projectionRevision,visibilityRevision}=action;
          const cap=await core.recall.preview(core.settingsActor,[{factId:id,revision:expectedRevision}],op,{generation,projectionRevision,visibilityRevision});
          settingsSource.require(grant);await core.recall.apply(core.settingsActor,cap);
          panelInvalidated();return {status:"active" as const,factId:id,factRevision:expectedRevision};
        }
        let assertion = "",batchSession:string|undefined,sensitiveConfirmation=false;
        if (action.kind === "confirm" || action.kind === "reject") {
          const selected = (await allCandidates(core)).find(candidate => candidate.candidateId === action.id);
          if (!selected) return fail("MEMORY_CANDIDATE_NOT_FOUND");
          if (selected.revision !== action.expectedRevision) return fail("MEMORY_REVISION_CONFLICT");
          if (action.kind === "confirm") {
            if (selected.reviewState !== "ready" || !selected.assertion.trim()) return fail("MEMORY_POLICY_UNRESOLVED");
            if (!action.contentHash || action.contentHash !== selected.contentHash) return fail("MEMORY_CONFIRMATION_STALE");
          }
          sensitiveConfirmation=selected.reason===SENSITIVE_PENDING_REASON;
          assertion = sensitiveConfirmation?"":selected.assertion;
          if(selected.candidateId.startsWith("bp-"))batchSession=selected.sourceRef.binding?.sessionId;
        } else {
          const selected = await core.policy.audit(core.settingsActor, action.id);
          if (selected.revision === null) return fail("MEMORY_FACT_NOT_FOUND");
          if (selected.revision !== action.expectedRevision) return fail("MEMORY_REVISION_CONFLICT");
        }
        settingsSource.require(grant);
        const nonce = randomUUID(); let sourceRef: import("../../../shared/memory-contracts").BoundSourceRef | undefined;
        if (action.kind === "confirm" || action.kind === "correct") {
          if(sensitiveConfirmation&&action.text!==undefined)return fail("MEMORY_CONFIRMATION_STALE");
          const text = action.kind === "correct" ? action.text! : sensitiveConfirmation?sensitiveConfirmationStatement(action.id,action.expectedRevision,action.contentHash!):`I confirm the selected memory (${action.id}, revision ${action.expectedRevision}): ${assertion}${action.text ? "\n" + action.text : ""}`;
          const extraction = extractPreference(text);
          if (extraction.kind === "rejected") return fail("MEMORY_POLICY_SECRET");
          if (action.kind === "correct") await core.policy.validateCorrection(core.settingsActor, action.id, action.expectedRevision, text);
          const identity = await settingsSource.commitUserEvent(grant, { messageId: `settings-${nonce}`, text });
          sourceRef = await core.registry.capture(core.access, core.router.token, identity); settingsSource.require(grant);
        }
        const policyEvent = await core.policy.event(core.settingsActor, { kind: action.kind, nonce,
          ...(action.kind === "confirm" || action.kind === "reject" ? { candidateId: action.id } : { factId: action.id }),
          revision: action.expectedRevision, ...(sourceRef ? { sourceRef } : {}), ...(action.contentHash ? { contentHash: action.contentHash } : {}) });
        settingsSource.require(grant);
        if(batchSession&&action.kind==="confirm"){
          const {batchIntake,backend}=core;
          if(!options.batchPreviewUseModel||!backend.batchSimulation||!batchIntake||!backend.batchJournal)
            return fail("MEMORY_CANDIDATE_NOT_FOUND");
          const owner={scopeKey:SCOPE,actorKey:ACTOR},queue={...owner,sessionId:batchSession,projectKey:null};
          const consent=await backend.batchJournal.memoryBatchCommand({operation:"getConsent",owner});
          if(!consent.enabled)return fail("MEMORY_CANDIDATE_NOT_FOUND");
          const confirmed=await batchIntake.withCurrentQueue(queue,consent.epoch,async()=>{
            settingsSource.require(grant);
            return core.policy.act(core.settingsActor,policyEvent,()=>settingsSource.require(grant));
          });
          return confirmed??fail("MEMORY_CANDIDATE_NOT_FOUND");
        }
        return core.policy.act(core.settingsActor, policyEvent,()=>settingsSource.require(grant));
      });
      settingsActions.set(key, pending);
      try { return await pending; } finally { if (settingsActions.get(key) === pending) settingsActions.delete(key); settingsSource.release(grant); }
    },
    async auditSource(event: IpcMainInvokeEvent, factId: string): Promise<MemoryPanelSourceAudit> {
      const grant = settingsGrant(event);
      try { return await serialized(async () => {
        settingsSource.require(grant); const id = parseInternalId(factId), core = await resources(); settingsSource.require(grant);
        const audit = await core.policy.audit(core.settingsActor, id); settingsSource.require(grant);
        return { factId: audit.factId, revision: audit.revision, status: audit.status, reason: audit.reason,
          sources: [...audit.supports.map(support => ({ sourceId: support.sourceRef.sourceId, revision: support.sourceRef.revision, kind: support.kind, validity: support.validity, occurredAt: support.occurredAt ?? null })),
            ...audit.reviews.map(review => ({ sourceId: review.sourceRef.sourceId, revision: review.sourceRef.revision, kind: "review" as const, validity: review.validity ?? "unknown", occurredAt: review.occurredAt ?? null }))] };
      }); } finally { settingsSource.release(grant); }
    },
  });
  const compaction = createDesktopConversationCompaction({
    store: options.store, runReader: options.runReader, clock, lifetime: ownerLifetime.signal,
    settings: options.settings, getSession: options.getSession,
    lifecycleHooks: options.lifecycleHooks, onChanged: options.onCheckpointChanged, onPublished:id=>{void wakeNatural(id)},
    isRunning: id => pendingUserWrites.has(id) || admissions.has(id) || records.get(id)?.active === true,
    selectedProfile,
    modelFor: id => {
      const session = options.getSession(id);
      return models.bindForCompaction(selectedProfile(id),
        { mode: session?.mode, sessionTargetCompactTokens: session?.targetCompactWindowTokens });
    },
    async open(id) {
      const core = await resources(false), state = recordOwned(core, id);
      return { actorAuthority: core.actorAuthority, registry: core.registry, transport: core.backend.transport,
        actorToken: state.actor, eventEpochs: state.eventEpochs };
    },
  });
  function panelInvalidated(){try{const w=options.getSettingsWindow?.();if(w&&!w.isDestroyed()&&!w.webContents.isDestroyed())w.webContents.send(IPC.MEMORY_PANEL_INVALIDATED)}catch{/* May close mid-event. */}}
  function lessonSession(id:string):LessonSession|null {
      const session=workspaceSession(id);if(closing||!session||isTemporary(id)||!owned(id)||!["work","code"].includes(session.mode))return null;
      const workspace=session.workspaceBinding,root=workspace?.workspaceRoot,project=root?projectKeyForWorkspaceRoot(root):undefined;
      if(!root||!project||!workspace||!Number.isSafeInteger(workspace.boundAt)||workspace.boundAt<0)return null;
      const bindingId=workspace.bindingId??"legacy-"+workspace.boundAt;
      const profileId=selectedProfile(id),profile=options.settings().modelProfiles?.find(p=>p.id===profileId);
      if(!profile)return null;
      const wire=vendorConfigFromSettings(profile);
      const generation=getSavedModelDestinationGeneration(profileId);
      const destination=generation?createHash("sha256").update(JSON.stringify([profileId,generation,wire.provider,wire.model,wire.baseUrl,wire.explicitTransport??null])).digest("hex"):null;
      return {sessionId:id,root,project,profileId,destination,bindingId,account:SCOPE,actor:ACTOR};
  }
  function projectGrantScope(id:string) {
    const session=lessonSession(id),selection=options.getSessionModelSelectionRevision?.(id);
    if(!session||selection===undefined||!Number.isSafeInteger(selection))return fail("MEMORY_PROJECT_STALE");
    const root=inspectRepairRoot(session.root),model=models.profile(session.profileId);
    if(!root||!model)return fail("MEMORY_PROJECT_STALE");
    // The model registry revision already tracks the effective route and credential identity.
    // Do not bind to the journal's destination enrollment generation: first read consent may create it.
    return {
      stamp:canonicalJson([id,session.project,session.bindingId,root.key,session.profileId,model.revision,selection]),
      target:{sessionId:id,bindingId:session.bindingId,profileId:session.profileId},
    };
  }
  const projectGrantOffers=new Map<string,{id:string;page:object;foreground:AbortSignal;scope:string;revision:number;expires:number;used?:boolean;revoked?:boolean}>();
  const offerTTL=30_000;
  const projectLessons=createProjectLessons({clock,
    session:lessonSession,
    async read(project){const core=await resources(false);return core.recall.projectRead(core.settingsActor,project)},
    async epoch(project,request){const core=await resources(false);return core.recall.projectEpoch(core.settingsActor,project,request)},
    async cas(project,prev,j,check){const core=await resources(false);return core.recall.projectCas(core.settingsActor,project,prev,j,check)},
    hint:()=>dreaming.hint(),
    ownsSink(sink,id,run){try{const b=repairSinkBinding(sink as RepairSink,options.store);return b.conversationId===id&&b.runId===run}catch{return false}},
  });
  const dreaming=createDreamingScheduler({step:async signal=>{
    // Never initialize an opt-out/unused store for a background hint.
    if(!boot||closing||signal.aborted)return false;
    const core=await boot;if(closing||signal.aborted)return false;
    if(projectLessons.hasQueued()){await projectLessons.drainOne(signal);return !signal.aborted}
    if(naturalIdleDirty){naturalIdleDirty=false;await wakeNatural();if(closing || signal.aborted)return false;}
    const page=await core.recall.dreamPage(core.settingsActor,signal);if(page.archived||page.consolidated)panelInvalidated();return page.more;
  }});
  const releaseForeground:(()=>void)[]=[];
  const idleTimer=options.systemIdleSeconds?setInterval(()=>{try{if(boot&&!closing&&options.systemIdleSeconds!()>=60)dreaming.hint()}catch{/* unavailable while the OS is shutting down */}},60000):null;
  idleTimer?.unref();
  const pendingUserWrites = new Map<string, number>();
  function compactionPage(event: Event, id: string) {
    if (closing || !owned(id) || isTemporary(id)) return fail();
    const grant = authority.bind(event, id);
    return () => authority.require(grant, id).signal;
  }
  const owner = {
    projectLessons,
    async projectLessonGrant(event:Event,id:string,req?:ProjectLessonChange):Promise<ProjectLessonGrant>{
      const page=bind(event,id),foreground=options.targets.captureActiveSignal?.(),{stamp:scope,target}=projectGrantScope(id);
      if(!foreground||foreground.aborted)return fail("MEMORY_PROJECT_STALE");
      const offer=req?projectGrantOffers.get(req.scopeNonce):undefined;
      if(req){
        if(!offer||offer.used||offer.revoked||offer.id!==id||offer.page!==page||offer.foreground!==foreground||offer.scope!==scope||offer.revision!==req.revision||offer.expires<=clock())return fail("MEMORY_PROJECT_STALE");
        offer.used=true;
      }
      const check=()=>{
        // Leaving and returning to the same chat never revives the original click.
        if(foreground.aborted||options.targets.captureActiveSignal?.()!==foreground)return fail("MEMORY_PROJECT_STALE");
        authority.require(page,id);
        if(projectGrantScope(id).stamp!==scope||offer&&(offer.revoked||offer.expires<=clock()))return fail("MEMORY_PROJECT_STALE");
      };
      if(req?.op==="read"&&req.enabled){
        check();
        const session=workspaceSession(id);
        if(!session?.workspaceBinding?.workspaceRoot||isTemporary(id)||!owned(id)||!["work","code"].includes(session.mode))return fail();
        if(!ensureSavedModelDestinationGeneration(selectedProfile(id)))return fail();
      }
      const result=await (req?projectLessons.setGrant(id,req.op,req.enabled,req.revision,check):projectLessons.getGrant(id,check));
      check();
      for(const [nonce,saved] of projectGrantOffers)if(saved.foreground.aborted||saved.expires<=clock()||saved.page===page&&(saved.scope!==scope||saved.revision<result.revision))projectGrantOffers.delete(nonce);
      if(projectGrantOffers.size>=64){const oldest=projectGrantOffers.keys().next().value;if(oldest)projectGrantOffers.delete(oldest);}
      const scopeNonce=randomUUID();
      projectGrantOffers.set(scopeNonce,{id,page,foreground,scope,revision:result.revision,expires:clock()+offerTTL});
      return {...result,scopeNonce,target};
    },
    onForegroundStarted(){releaseForeground.push(dreaming.enterForeground())},
    onForegroundEnded(){releaseForeground.pop()?.()},
    async checkIdleConversation(event: Event, id: string): Promise<void> {
      try { await compaction.checkIdle(id, compactionPage(event, id)); }
      catch { /* Optional idle work never prevents navigation or reveals provider errors. */ }
    },
    async compactConversation(event: Event, id: string, action?: ConversationCompactionAction): Promise<ConversationCompactionResult> {
      try { return await compaction.respond(id, action, compactionPage(event, id)); }
      catch { return { ok: false, error: "当前会话不可整理" }; }
    },
    cancelInactiveCompaction() { compaction.cancelAll(); },
    /** Explicit startup entry for the isolated host without opening any chat or running the live model. */
    async recoverBatchSimulation() {
      if ((options.batchSimulationModel||options.batchPreviewUseModel) && !closing) await runBatchSimulation(await resources(false));
    },
    settingsHost, automationHost, channelHost, backgroundHost, prepareBackgroundRun: backgroundHost.prepareBackgroundRun,
    usesCanonicalUserContent: true as const,
    /** 默认 S/M/H 接管全部会话，旧历史向量索引不再写入；受控模式只管辖部分会话，没有此标记。 */
    retiresLegacyHistoryIndex: true as const,
    prepareAttachmentGrant(event: Event, id: string, input: { userTurnId: string; authorization?: object }): Promise<MainAttachmentGrant | undefined> {
      return serialized(async () => {
        // The bridge carries its exact Main-only handle after admission. Calls without
        // that handle remain page operations, including their post-await check.
        const page = input.authorization === undefined ? bind(event, id) : undefined;
        if (input.authorization !== undefined && (!runHandles.has(input.authorization) || runHandles.get(input.authorization) !== admissions.get(id))) return fail("MEMORY_ATTACHMENT_DENIED");
        const admission = requireAdmission(id), grant = admission.grant;
        const checkIssuer = () => {
          if (page) authority.require(page, id);
          else if (!input.authorization || runHandles.get(input.authorization) !== admission) return fail("MEMORY_ATTACHMENT_DENIED");
        };
        checkIssuer();
        const userTurnId = parseInternalId(input.userTurnId);
        const matches = options.getSession(id)?.messages.filter(message => message.id === userTurnId);
        if (matches?.length !== 1 || matches[0].role !== "user" || typeof matches[0].content !== "string" || matches[0].modelContext) return fail("MEMORY_ATTACHMENT_DENIED");
        const message = matches[0];
        if (!message.attachments?.length) return undefined;
        if (isTemporary(id)) return fail("MEMORY_ATTACHMENT_DENIED");
        const selected = copyResponseJson(message.attachments, true) as PendingChatAttachment[];
        const references = mainAttachmentReferences(selected), storedFingerprint = canonicalJson(selected), userText = message.content;
        // A text receipt authenticates text only. File access additionally requires this
        // process's exact authenticated append/edit attachment selection, including scope.
        const proof = attachmentProofs.get(attachmentKey(id, userTurnId));
        if (!proof || proof.text !== userText || proof.fingerprint !== storedFingerprint) return fail("MEMORY_ATTACHMENT_DENIED");
        const core = await resources(); await record(id); requireAdmission(id);
        const sourceRef = await core.registry.capture(core.access, core.router.token, { providerId: PROVIDER, sessionId: id, messageId: userTurnId });
        const verified = core.registry.resolveVerifiedSource(sourceRef);
        if (verified.kind !== "user" || verified.sourceTrust !== "direct-user-event" || verified.scopeKey !== SCOPE) return fail("MEMORY_USER_SOURCE_DENIED");
        const snapshot = await options.store.read(id);
        const active = materializeTranscript(snapshot.entries, { get: () => null }).messageSources?.filter(entry => entry.turnId === userTurnId && (entry.kind === "user" || entry.kind === "turn_rewind"));
        if (active?.length !== 1) return fail("MEMORY_ATTACHMENT_DENIED");
        const canonical = active[0], payload = canonical.kind === "user" ? canonical.payload : canonical.kind === "turn_rewind" ? canonical.payload.replacementUser : undefined;
        if (!payload?.attachments?.length || payload.text !== userText || canonical.revision !== sourceRef.binding.contentRevision || canonical.revision !== proof.revision
          || canonicalJson(mainAttachmentReferences(payload.attachments)) !== canonicalJson(references)) return fail("MEMORY_ATTACHMENT_DENIED");
        const assertCurrent = () => {
          if (attachmentProofs.get(attachmentKey(id, userTurnId)) !== proof) return fail("MEMORY_ATTACHMENT_DENIED");
          const checked = requireAdmissionWithSession(id);
          if (checked.admission !== admission) return fail("MEMORY_ATTACHMENT_DENIED");
          // The retained binding was just checked; its signal is a constituent of admission.signal.
          if (admission.signal.aborted) return fail("MEMORY_DESKTOP_SESSION_DENIED");
          const users = checked.session.messages.filter(current => current.id === userTurnId);
          const current = users?.length === 1 ? users[0] : undefined;
          if (!current || current.role !== "user" || current.modelContext || current.content !== userText || !current.attachments?.length
            || canonicalJson(copyResponseJson(current.attachments, true)) !== storedFingerprint) return fail("MEMORY_ATTACHMENT_DENIED");
        };
        assertCurrent(); checkIssuer();
        return attachments.issue({ sessionId: id, userTurnId, userRevision: canonical.revision!, userText, attachments: selected, assertCurrent, signal: admission.signal });
      });
    },
    ownsSession: (id: string) => owned(id) || knownSessions.has(id),
    refresh() { authority.refresh(); },
    /** Revalidate saved profile revisions synchronously after a real settings change.
     * require() revokes only drifted grants; unchanged/unrelated profiles stay live. */
    refreshModels(): void {
      if (closing) return;
      // Observe committed settings changes even between renderer requests. An old
      // click cannot be revived by saving a different destination and restoring it.
      for (const offer of projectGrantOffers.values()) {
        if (offer.revoked || offer.foreground.aborted || offer.expires <= clock()) continue;
        try { if (projectGrantScope(offer.id).stamp !== offer.scope) offer.revoked = true; }
        catch { offer.revoked = true; }
      }
      compaction.cancelAll();
      if (!liveRunAuthority) return;
      for (const grant of grantsByContext.values()) {
        try { liveRunAuthority.require(grant); }
        catch { /* The genuine run authority aborts invalid grants before throwing. */ }
      }
    },
    getHistoryCoverage(id: string): DefaultMemoryHistoryCoverage { return coverage.get(id) ?? Object.freeze({ status: "not-checked", selected: 0, covered: 0, diagnostics: Object.freeze([]) }); },
    noteFreshHistorySession(id:string,mode:ChatSession["mode"]){if(!closing&&owned(id)&&!isTemporary(id)&&options.getSession(id)?.messages.length===0)freshHistoryModes.set(id,mode);},
    // This predicate only permits the coordinator not to write a fictitious
    // empty backfill. It does not issue/consume a history origin or grant.
    // open() still consumes the original CREATE/APPEND exactly once and proves
    // the admitted canonical user against the complete physical incarnation.
    canSkipEmptyHistoryBackfill(id:string,userTurnId:string,authorization?:object):boolean {
      try{
        if(!authorization||closing||!owned(id)||isTemporary(id))return false;
        const admission=requireAdmission(id),original=originalHistoryUsers.get(id),session=options.getSession(id);
        const mode=options.getSessionKind?.(id)?.mode??session?.mode;
        if(runHandles.get(authorization)!==admission||!mode||freshHistoryModes.get(id)!==mode||!original||
          original.turnId!==userTurnId||original.origin.mode!==mode||!original.origin.check())return false;
        const rows=session?.messages.filter(m=>m.id===userTurnId&&m.role==="user");
        return rows?.length===1&&!rows[0].attachments?.length&&
          createHash("sha256").update(rows[0].content).digest("hex")===original.textDigest;
      }catch{return false;}
    },
    /** Fresh direct-user source proof for a narrow, tool-free intent request; never history or a memory management command. */
    canClassifyContinuation(id:string,userTurnId:string,text:string,authorization:object):boolean {
      try{
        const state=runHandles.get(authorization);
        return !!state&&admissions.get(id)===state&&!state.signal.aborted&&!pendingUserWrites.has(id)&&!isTemporary(id)
          &&!classifyExplicitMemoryCommand(text)&&source.hasUserReceipt(state.grant,id,userTurnId,text);
      }catch{return false;}
    },
    authorizeRun(event: Event, id: string) {
      const page = bind(event, id);
      compaction.cancel(id);
      let admission = admissions.get(id);
      if (admission?.signal.aborted) { revokeAdmission(id); admission = undefined; }
      if (!admission) {
        const grant = authority.retainRun(page, id), binding = authority.require(grant, id);
        const controller = new AbortController();
        admission = { grant, users: 0, revision: ++revision, controller, signal: AbortSignal.any([binding.signal, controller.signal]) }; admissions.set(id, admission);
      }
      const state = admission; state.users++; let released = false;
      const handle = Object.freeze({ signal: state.signal, release() { if (released) return; released = true; runHandles.delete(handle); if (--state.users === 0 && admissions.get(id) === state) revokeAdmission(id); } });
      runHandles.set(handle, state); return handle;
    },
    /** Private side admission uses only the independently issued temporary Chat lease. */
    authorizeSideRun(lease: SideChatLease) {
      if (!isLiveSideChatLease(lease)) return fail("MEMORY_DESKTOP_SESSION_DENIED");
      const id = lease.sessionId;
      if (closing || !owned(id) || !isTemporary(id) || admissions.has(id)) return fail("MEMORY_DESKTOP_SESSION_DENIED");
      const grant = authority.bindSideRun(lease);
      try {
        const binding = authority.require(grant, id);
        source.attachSession(grant, id);
        const controller = new AbortController();
        const state = { grant, users: 1, revision: ++revision, controller, signal: AbortSignal.any([binding.signal, controller.signal]) };
        admissions.set(id, state);
        let released = false;
        const handle = Object.freeze({ signal: state.signal, release() { if (released) return; released = true; runHandles.delete(handle); if (--state.users === 0 && admissions.get(id) === state) revokeAdmission(id); } });
        runHandles.set(handle, state); return handle;
      } catch (error) { authority.releaseRun(grant); throw error; }
    },
    afterTranscript(id: string, input: { userTurnId?: string; transcriptRewind?: { disposition: string } }, committedEdit?:CommittedWorkspacePreferenceEdit) {
      return serialized(async () => {
      if (!owned(id) || isTemporary(id)) return;
      const admission = requireAdmission(id);
      if (input.transcriptRewind?.disposition === "replace_user" && input.userTurnId) {
        await source.commitUserEdit(admission.grant, id, input.userTurnId);
        const core = await resources(); await record(id);
        const ref = await core.registry.capture(core.access, core.router.token, { providerId: PROVIDER, sessionId: id, messageId: input.userTurnId });
        const key = attachmentKey(id, input.userTurnId), pending = pendingAttachmentEdits.get(key);
        if (pending) {
          const users = options.getSession(id)?.messages.filter(message => message.id === input.userTurnId);
          const current = users?.length === 1 ? attachmentClaim(id, users[0]) : undefined;
          if (!current || current.text !== pending.text || current.fingerprint !== pending.fingerprint) return fail("MEMORY_ATTACHMENT_DENIED");
          attachmentProofs.set(key, { ...pending, revision: ref.binding.contentRevision }); pendingAttachmentEdits.delete(key);
        }
        let edit=pendingPreferenceEdits.get(key);pendingPreferenceEdits.delete(key);
        if(committedEdit){
          edit=undefined;
          const mode=options.getSessionKind?.(id)?.mode??options.getSession(id)?.mode;
          if((mode==="work"||mode==="code")&&committedEdit.sessionId===id&&committedEdit.turnId===input.userTurnId&&
             committedEdit.revision===ref.binding.contentRevision&&committedEdit.current()){
            authority.bind(committedEdit.event,id);
            const workspace=options.captureWorkspaceBindingForRun?.(id,mode),origin=preferenceOrigin(id);
            if(origin?.check()&&workspace?.directoryCurrent()&&workspace.binding.bindingId===committedEdit.bindingId)
              edit={origin,bodyDigest:userBodyDigest(committedEdit.text)};
          }
        }
        if(edit){
          const users=options.getSession(id)?.messages.filter(m=>m.id===input.userTurnId),message=users?.length===1?users[0]:undefined;
          if(message&&typeof message.content==="string"&&userBodyDigest(message.content)===edit.bodyDigest)
            await acceptPreferenceSource(id,ref,message,edit.origin,admission.grant,!message.attachments?.length||!!pending,committedEdit?.current);
        }
      }
      if (input.transcriptRewind) {
        const core=await resources(), state=records.get(id);
        if(core.batchIntake && state && projectOf(id)===undefined && options.getSession(id)?.mode==="chat") {
          const actor=core.actorAuthority.requireActor(state.actor);
          // Rewind is already durable. Failure leaves the batch transport disabled,
          // and the next authenticated snapshot reconciles before any recovery work.
          await core.batchIntake.reconcileRewind({scopeKey:actor.scopeKey,actorKey:actor.actorKey,sessionId:id,projectKey:null})
            .catch(()=>undefined);
        }
      }
      });
    },
    appendUser<T>(event: Event, id: string, message: ChatMessage, commit: () => T): Promise<T> {
      // Prove the sender before cancelling. Input takes precedence before any queued work.
      try { authority.bind(event, id); } catch (error) { return Promise.reject(error); }
      const originalHistory=currentHistoryClaim(id),originalPreference=preferenceOrigin(id);
      compaction.cancel(id);
      pendingUserWrites.set(id, (pendingUserWrites.get(id) ?? 0) + 1);
      return serialized(async () => {
        const grant = bind(event, id);
        if (isTemporary(id)) {
          // No source capture or ledger entry: a temporary message is never a memory source.
          if (message.attachments?.length) return fail("MEMORY_TEMPORARY_ATTACHMENT_UNSUPPORTED");
          if (message.role !== "user" || !message.id || typeof message.content !== "string" || message.modelContext) return fail("MEMORY_USER_SOURCE_DENIED");
          authority.require(grant, id);
          return commit();
        }
        if (message.attachments?.length) mainAttachmentReferences(message.attachments);
        if (message.role !== "user" || !message.id || typeof message.content !== "string" || message.modelContext) return fail("MEMORY_USER_SOURCE_DENIED");
        const approvedAttachment = attachmentClaim(id, message);
        const core = await resources(); await record(id); authority.require(grant, id);
        await records.get(id)?.native.invalidate("append");
        const result = await source.mutate(() => {
          const ticket = source.prepareUserCommit(grant, id, message.id);
          let value: T;
          try { value = commit(); }
          catch (error) {
            // A sync failure with no committed metadata can retry. A written or unknown
            // outcome keeps its reservation and can never be rolled back here.
            try { source.cancelUserCommit(ticket); } catch { /* Preserve the original failure. */ }
            throw error;
          }
          if (value === false) { source.cancelUserCommit(ticket); return value; }
          source.finishUserCommit(ticket);
          if (approvedAttachment) {
            const users = options.getSession(id)?.messages.filter(current => current.id === message.id);
            const current = users?.length === 1 ? attachmentClaim(id, users[0]) : undefined;
            if (!current || current.text !== approvedAttachment.text || current.fingerprint !== approvedAttachment.fingerprint) return fail("MEMORY_ATTACHMENT_DENIED");
            attachmentProofs.set(attachmentKey(id, message.id), { ...approvedAttachment, revision: 1 });
          }
          return value;
        });
        if (result !== false) {
          const ref=await core.registry.capture(core.access, core.router.token, { providerId: PROVIDER, sessionId: id, messageId: message.id });
          await acceptPreferenceSource(id,ref,message,originalPreference,grant,!message.attachments?.length||!!approvedAttachment);
          if(originalHistory?.check())originalHistoryUsers.set(id,{turnId:message.id,textDigest:createHash("sha256").update(message.content).digest("hex"),origin:originalHistory});else originalHistoryUsers.delete(id);}
        return result;
      }).finally(() => {
        const remaining = (pendingUserWrites.get(id) ?? 1) - 1;
        if (remaining) pendingUserWrites.set(id, remaining); else pendingUserWrites.delete(id);
      });
    },
    mutate<T>(event: Event, id: string, changedUsers: string[], commit: () => T): Promise<T> {
      return serialized(async () => {
        if (!owned(id) && !knownSessions.has(id)) return fail();
        const active = options.targets.getActive(); if (!active) return fail();
        const grant = bind(event, active.sessionId);
        const editOrigin=active.sessionId===id?preferenceOrigin(id):undefined;
        compaction.cancel(id);
        if (isTemporary(id)) {
          // Nothing of a temporary conversation is in the source ledger, so there is nothing to retire there.
          if (changedUsers.length) revokeAdmission(id);
          authority.require(grant, active.sessionId);
          return commit();
        }
        const core = await resources();
        if (owned(id)) await record(id);
        for (const messageId of new Set(changedUsers)) {
          attachments.revokeTurn(id, messageId); attachmentProofs.delete(attachmentKey(id, messageId)); pendingAttachmentEdits.delete(attachmentKey(id, messageId));pendingPreferenceEdits.delete(attachmentKey(id,messageId));
        }
        for (const messageId of new Set(changedUsers)) await core.registry.prepareIdentityChange(core.access, core.router.token, { providerId: PROVIDER, sessionId: id, messageId });
        if (changedUsers.length) { revokeAdmission(id); await records.get(id)?.native.invalidate("history-remove"); }
        authority.require(grant, active.sessionId);
        const result = await source.mutate(() => {
          const value = commit();
          if (value !== false) for (const messageId of new Set(changedUsers)) {
            const users = options.getSession(id)?.messages.filter(message => message.id === messageId);
            const proof = users?.length === 1 ? attachmentClaim(id, users[0]) : undefined;
            if (proof) pendingAttachmentEdits.set(attachmentKey(id, messageId), proof);
            const message=users?.length===1?users[0]:undefined;
            if(editOrigin?.check()&&message?.role==="user"&&!message.modelContext&&typeof message.content==="string"&&(!message.attachments?.length||proof)){
              pendingPreferenceEdits.set(attachmentKey(id,messageId),{origin:editOrigin,bodyDigest:userBodyDigest(message.content)});
              while(pendingPreferenceEdits.size>256)pendingPreferenceEdits.delete(pendingPreferenceEdits.keys().next().value!);
            }
          }
          return value;
        });
        for (const messageId of new Set(changedUsers)) await reconcile(id, messageId); return result;
      });
    },
    /** A successful desktop Chat turn may enqueue natural extraction. Never throws into chat. */
    async onTurnSucceeded(input: { sessionId: string; runId: string; localSettlement?: "memory-forget" }): Promise<void> {
      const key = naturalKey(input.sessionId, input.runId), item = naturalPending.get(key); naturalPending.delete(key);
      const route=learningRoutes.get(key); learningRoutes.delete(key);
      // Retire only this run's bookkeeping; a local memory receipt must not wake the natural queue.
      if (closing || input.localSettlement==="memory-forget") return;
      try {
        const session = options.getSession(input.sessionId);
        if (!session || !preferenceOrigin(input.sessionId)?.check()) return;
        const core = await resources();
        if (route === "blocked") return;
        if (route?.kind === "batch") {
          if(!item)return;
          const binding = item.sourceRef.binding;
          if (binding.sessionId === input.sessionId && binding.providerId === PROVIDER) {
            await route.settle({runId:input.runId,userTurnId:binding.messageId,userRevision:binding.contentRevision});
            void runBatchSimulation(core);
          }
          return;
        }
        // Success notifications are wakes, not evidence; the writer consumes the actual settlement.
        await wakeNatural(input.sessionId);
      } catch { /* Natural extraction is optional and must not affect the chat. */ }
    },
    openRun(input: FireflyRunOptions): Promise<MainMemoryRun> {
      const pending = open(input); opening.add(pending); void pending.then(() => opening.delete(pending), () => opening.delete(pending)); return pending;
    },
    quiesce() {
      if (closing) return; closing = true; if(idleTimer)clearInterval(idleTimer);dreaming.close();projectLessons.close();projectGrantOffers.clear();releaseForeground.length=0; preferenceSources.clear();pendingPreferenceEdits.clear();naturalPending.clear(); learningRoutes.clear(); ownerLifetime.abort(Error("MEMORY_CONTEXT_RUNTIME_CLOSED")); compaction.cancelAll(); attachments.quiesce(); attachmentProofs.clear(); pendingAttachmentEdits.clear(); authority.dispose(); releaseDeleted();
      for (const id of admissions.keys()) revokeAdmission(id);
      for (const prepared of channelPrepared) prepared.quiesce();
      for (const prepared of backgroundPrepared) prepared.quiesce();
      void boot?.then(core => {core.natural.quiesce();core.runtime.quiesce()}, () => undefined);
    },
    close(): Promise<void> {
      if (closePromise) return closePromise;
      // Publish before aborting: a synchronous abort listener may reenter close().
      closePromise = Promise.resolve().then(async () => {
        await Promise.allSettled([mutations, dreaming.drain(), compaction.drain(), ...opening, ...naturalTasks, ...(naturalRecovery?[naturalRecovery]:[])]);
        const core = await boot?.catch(() => undefined);
        if (!core) { await attachments.close(); await settingsSource.close(); await channelSource.close(); await taskSource.close(); models.close(); return; }
        const failures: unknown[] = [];
        try { await core.natural.close(); } catch (error) { failures.push(error); }
        const channels = await Promise.allSettled([...channelPrepared, ...backgroundPrepared].map(prepared => prepared.close()));
        for (const result of channels) if (result.status === "rejected") failures.push(result.reason);
        try { await core.runtime.close(); } catch (error) { failures.push(error); }
        const settled = await Promise.allSettled([...records.values()].map(async state => { state.releaseObserver?.(); state.releaseObserver = undefined; await state.native.close(); }));
        for (const result of settled) if (result.status === "rejected") failures.push(result.reason);
        try { await core.router.close(); await settingsSource.close(); await channelSource.close(); await taskSource.close(); } catch (error) { failures.push(error); }
        try { await attachments.close(); } catch (error) { failures.push(error); }
        try { await core.backend.close(); } catch (error) { failures.push(error); }
        models.close();
        if (failures.length) throw new AggregateError(failures, "MEMORY_DEFAULT_CLEANUP_FAILED");
      });
      owner.quiesce();
      return closePromise;
    },
  };
  return Object.freeze(owner);
}
export type MainDefaultMemory = ReturnType<typeof createMainDefaultMemory>;
