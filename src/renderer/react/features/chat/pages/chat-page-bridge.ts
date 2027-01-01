import type { WorkCodeTurnEdit } from "../../../../../shared/work-code-turn-edit";
import type { InterruptedRunSummary } from "../../../../../shared/run-recovery";
import type { SidebarLayoutApi } from "../../../../../shared/sidebar-layout";
import type { ChatMessage, ChatSession, ChatSessionMeta, ConversationMode, PendingChatMessage, PendingChatEnqueueInput, RunInsertionChanged, WorkspaceAuthorityMode, WorkspaceCreateRefs, WorkspaceSelectionIntent, WorkspacePickerResult, WorkspaceSetResult } from "../../../../../shared/chat-types";
import type { PopQuizCard, PopQuizResolveResponse, PopQuizSettledPayload, PopQuizSubmission } from "../../../../../shared/pop-quiz";
import type { ApprovalRequest as PermissionApprovalRequest, ApprovalSettledPayload as PermissionApprovalSettled } from "../../../../../shared/permission-approval";

export type { PermissionApprovalRequest, PermissionApprovalSettled };

export type PendingClaimResult =
  | { error: string; ok: false }
  | { claimed: false; ok: true }
  | {
    session: ChatSession; remainingQueue: PendingChatMessage[]; resumeFromRunId?: string;
    visibleContent: string; userMessage: ChatMessage; claimed: true; ok: true;
  };
export type PendingMutationResult =
  | { queue?: PendingChatMessage[]; error: string; ok: false }
  | { queue: PendingChatMessage[]; ok: true };

export type ChatStoreApi = {
  notifyReactReady: () => void;
  onReactSwitchSession: (callback: (sessionId: string) => void) => () => void;
  onChanged: (callback: (notice?: RunInsertionChanged) => void) => () => void;
  setActiveSession: (sessionId: string | null, mode?: ConversationMode) => Promise<unknown>;
  openWorkspace: (workspaceRoot: string) => Promise<{ ok: boolean; error?: string }>;
  setWorkspace: (sessionId: string, workspaceRoot: string, selectionRef?: string) => Promise<WorkspaceSetResult>;
  workspaceAuthorityMode: () => Promise<WorkspaceAuthorityMode>;
  pickWorkspaceFolder: (intent?: WorkspaceSelectionIntent) => Promise<WorkspacePickerResult>;
  setHarnessTier?: (id:string,tier:import("../../../../../shared/harness-tier").HarnessTier | "auto") => Promise<boolean>;
  setModelProfile: (id: string, modelProfileId?: string) => Promise<ChatSession | null>;
  setPinned: (id: string, pinned: boolean) => Promise<ChatSession | null>;
  pendingUnmark: (id: string, messageId: string) => Promise<PendingMutationResult>;
  pendingAdjust: (id: string, messageId: string) => Promise<PendingMutationResult>;
  pendingEdit: (id: string, messageId: string, update: { rawContent: string; visibleContent: string; userSticker?: string }) => Promise<PendingMutationResult>;
  pendingCompleteDispatch: (id: string, messageId: string) => Promise<{ ok: boolean; error?: string }>;
  pendingClaim: (id: string) => Promise<PendingClaimResult>;
  pendingRemove: (id: string, messageId: string) => Promise<{ ok: boolean; error?: string }>;
  pendingList: (id: string) => Promise<PendingChatMessage[] | null>;
  pendingEnqueue: (id: string, entry: PendingChatEnqueueInput) => Promise<
    { ok: true; queue: PendingChatMessage[] } | { ok: false; error?: string; canceled?: boolean }
  >;
  delete: (id: string) => Promise<boolean>;
  rename: (id: string, title: string) => Promise<ChatSession | null>;
  replaceTail: (id: string, startIndex: number, messages: ChatMessage[]) => Promise<ChatSession | null>;
  upsert: (id: string, message: ChatMessage) => Promise<ChatSession | null>;
  append: (id: string, message: ChatMessage) => Promise<ChatSession | null>;
  create: (input: WorkspaceCreateRefs & { identityId: null; mode: ConversationMode; title?: string }) => Promise<ChatSession>;
  exportWorkMarkdown: (id: string) => Promise<{ ok: boolean; canceled?: boolean; error?: string }>;
  get: (id: string) => Promise<ChatSession | null>;
  list: (options?: { mode?: ConversationMode }) => Promise<ChatSessionMeta[]>;
  sidebarLayout?: SidebarLayoutApi;
};

/** Fail closed when this version cannot determine the actual Main composition. */
export async function readWorkspaceAuthorityMode(store: Pick<ChatStoreApi,"workspaceAuthorityMode"> | undefined):Promise<"legacy"|"isolated"|undefined>{
  try { const mode=await store?.workspaceAuthorityMode?.(); return mode==="legacy"||mode==="isolated" ? mode : undefined; } catch { return undefined; }
}
export type SidebarApi = { openSettings: (section?: string) => void };
export type { AguiEvent } from "../../../../../shared/run-display";
import type { AguiEvent } from "../../../../../shared/run-display";
export type CandidateTextEventValue =
  | { roundId: string; action: "discard" }
  | { delta: string; roundId: string; action: "delta" };

export type AguiApi = {
  getRunStatus?: (request: import("../../../../../shared/run-status").RunStatusRequest) => Promise<import("../../../../../shared/run-status").RunStatusItem[]>;
  getInterruptedRun?: (sessionId: string) => Promise<InterruptedRunSummary | null>;
  reportRunPersisted?: (payload: { runId: string; finalMessageId?: string }) => void;
  cancel: (runId?: string) => Promise<unknown>;
  onEvent: (callback: (event: AguiEvent) => void) => () => void;
  run: (input: {
    transcriptRewind?: { disposition: "keep_user" | "replace_user"; anchorUserTurnId: string };
    workCodeTurnEdit?: WorkCodeTurnEdit;
    takeoverFromRunId?: string;
    resumeFromRunId?: string;
    recoveryContext?: string;
    imageAttachments?: Array<{ mime?: string; filePath: string; name: string }>;
    sessionId: string;
    assistantTurnId: string;
    userTurnId: string;
    messages: Array<{ at?: number; content: string; role: "user" | "model" }>;
  }) => Promise<import("../../../../../shared/run-terminal").AguiRunAck>;
};

export type ChoiceApi = { resolve: (id: string, value: unknown) => Promise<{ ok: boolean }> };
export type SettingsApprovalApi = {
  setPlanMode?: (payload: {conversationId:string;target:"on"}) => Promise<{ok:boolean;state?:string}>;
  onPopQuizSettled: (callback: (settlement: PopQuizSettledPayload) => void) => () => void;
  skipPopQuiz: (quizId: string) => Promise<{ ok: boolean; error?: string }>;
  resolvePopQuiz: (submission: PopQuizSubmission) => Promise<PopQuizResolveResponse>;
  onPopQuizRequest: (callback: (card: PopQuizCard) => void) => () => void;
  onPermissionApprovalSettled: (callback: (settlement: PermissionApprovalSettled) => void) => () => void;
  rejectAndStopApproval?: (id: string, sessionId: string, runId: string, toolCallId: string) =>
    Promise<import("../../../../../shared/permission-approval").RejectAndStopReceipt>;
  resolvePermissionApproval: (id: string, allowed: boolean) => Promise<{ ok: boolean }>;
  onPermissionApprovalRequest: (callback: (request: PermissionApprovalRequest) => void) => () => void;
};
export type PublicModelConfig = { stickerSize?: "small" | "standard" | "large"; displayName?: string; model?: unknown };
export type ModelConfigApi = {
  onChanged: (callback: (config: PublicModelConfig) => void) => () => void;
  get: () => Promise<PublicModelConfig>;
};

export function chatStore(): ChatStoreApi | undefined {
  const bridge = window as typeof window & { chatStore?: ChatStoreApi };
  return bridge.chatStore;
}
export function sidebarApi(): SidebarApi | undefined {
  const bridge = window as typeof window & { sidebar?: SidebarApi };
  return bridge.sidebar;
}
export function aguiApi(): AguiApi | undefined {
  const bridge = window as typeof window & { agui?: AguiApi };
  return bridge.agui;
}
export function choiceApi(): ChoiceApi | undefined {
  const bridge = window as typeof window & { choice?: ChoiceApi };
  return bridge.choice;
}
export function settingsApprovalApi(): SettingsApprovalApi | undefined {
  const bridge = window as typeof window & { settings?: SettingsApprovalApi };
  return bridge.settings;
}
