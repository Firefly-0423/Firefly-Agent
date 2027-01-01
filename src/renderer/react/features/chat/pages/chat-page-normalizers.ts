import {pastCodeStatus} from "../../../../../shared/code-turn-observation";
import type { ChatMessage, ChatMessageChannelSource, ChatSession, ConversationMode } from "../../../../../shared/chat-types";
import { describePermissionRequest, type AgentRunStage, type ComposerInteraction } from "../components/run-presentation";
import type { ChatMessageItem } from "../components/ChatMessageList";
import type { WeatherData } from "../components/weather/weather-types";
import type { PermissionApprovalRequest } from "./chat-page-bridge";
import { isRunStatusCandidate } from "./session-run-status";
import { recoverInterruptedMessage } from "./session-runtime-state";
import { t } from "../../../i18n";
import type { RunStatusItem } from "../../../../../shared/run-status";
import { resolveRunFinishedStage } from "../../../../../shared/run-display";
import { isRunFailureCode, publicRunFailure, type RunFailure } from "../../../../../shared/run-failure";

export const LAST_MODE_STORAGE_KEY = "firefly-react-last-mode";
const modes: readonly ConversationMode[] = ["chat", "work", "code"];
const supportedChannels = new Set<ChatMessageChannelSource["channel"]>(["wechat", "feishu", "qq", "qqbot"]);

export function isConversationMode(value: string): value is ConversationMode {
  return modes.includes(value as ConversationMode);
}
function asRecord(raw: unknown): Record<string, unknown> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}
function asNonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return raw.trim() ? raw.trim() : undefined;
}
function normalizeChannelSource(raw: unknown): ChatMessageChannelSource | undefined {
  const fields = asRecord(raw);
  if (!fields || typeof fields.channel !== "string" || !supportedChannels.has(fields.channel as ChatMessageChannelSource["channel"])) return undefined;
  const display = asNonEmptyString(fields.senderName);
  const chatKind = fields.chatType === "private" || fields.chatType === "group" ? fields.chatType : undefined;
  return {
    channel: fields.channel as ChatMessageChannelSource["channel"],
    ...(chatKind ? { chatType: chatKind } : {}), ...(display ? { senderName: display } : {}),
  };
}

export function parseSessionRunActiveError(message: string): string | undefined {
  const marker = "SESSION_RUN_ACTIVE:";
  if (!message.startsWith(marker)) return undefined;
  return message.slice(marker.length) || undefined;
}

export function normalizeWeatherData(value: unknown): WeatherData | undefined {
  const fields = asRecord(value);
  if (!fields) return undefined;
  const provider = asNonEmptyString(fields.source);
  const place = asRecord(fields.location);
  const region = asNonEmptyString(place?.province);
  const cityName = asNonEmptyString(place?.city);
  const degrees = typeof fields.temp === "number" ? fields.temp : undefined;
  const moisture = typeof fields.humidity === "number" ? fields.humidity : undefined;
  if (!provider || !region || !cityName || degrees === undefined || moisture === undefined) return undefined;
  if (provider === "open-meteo") {
    const condition = typeof fields.weatherCode === "number" ? fields.weatherCode : undefined;
    const direction = typeof fields.windDeg === "number" ? fields.windDeg : undefined;
    const speed = typeof fields.windSpeed === "number" ? fields.windSpeed : undefined;
    if (condition === undefined || direction === undefined || speed === undefined) return undefined;
    return {
      source: "open-meteo", location: { province: region, city: cityName }, weatherCode: condition,
      temp: degrees, feelsLike: typeof fields.feelsLike === "number" ? fields.feelsLike : degrees,
      humidity: moisture, windDeg: direction, windSpeed: speed,
      precipitation: typeof fields.precipitation === "number" ? fields.precipitation : 0,
      pressure: typeof fields.pressure === "number" ? fields.pressure : 0,
    };
  }
  if (provider === "amap") {
    const description = asNonEmptyString(fields.weather);
    const direction = asNonEmptyString(fields.windDirection);
    const strength = asNonEmptyString(fields.windPower);
    const reported = asNonEmptyString(fields.reporttime);
    if (!description || !direction || !strength || !reported) return undefined;
    return {
      source: "amap", location: { province: region, city: cityName }, weather: description,
      temp: degrees, humidity: moisture, windDirection: direction, windPower: strength, reporttime: reported,
    };
  }
  return undefined;
}

export function permissionInteraction(request: PermissionApprovalRequest): ComposerInteraction {
  const path = request.approvalTarget
    ?? [request.args.path, request.args.filePath].find((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0);
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0 ? value : undefined;
  const command = text(request.args.command);
  const cwd = text(request.args.cwd);
  return {
    ...(request.canRejectAndStop === true && request.runId && request.toolCallId
      ? { canRejectAndStop: true as const, runId: request.runId } : {}),
    kind: "permission", id: request.id, toolName: request.toolName || request.toolId,
    summary: describePermissionRequest(request), targetPath: path,
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(request.declaredBy ? { declaredBy: request.declaredBy } : {}),
    ...(request.agentId ? { agentId: request.agentId } : {}),
    ...(request.agentName ? { agentName: request.agentName } : {}),
    ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
    ...(request.childRunId ? { childRunId: request.childRunId } : {}),
  };
}

export function stageForStep(stepName: string | undefined): AgentRunStage | undefined {
  switch (stepName) {
    case "agent-graph-action-gate": return { kind: "understanding" };
    case "agent-graph-plan": return { kind: "planning" };
    case "agent-graph-soul": return { kind: "responding" };
  }
  const toolPrefix = "agent-graph-tool-";
  return stepName?.startsWith(toolPrefix) ? { kind: "executing", detail: stepName.slice(toolPrefix.length) } : undefined;
}

export function formatRunFailureNotice(failure: RunFailure, runId?: string): string {
  const labels = {
    context: "chatPage.errorContextFailedWith", model: "chatPage.errorModelRequestFailedWith",
    tool: "chatPage.errorToolFailedWith", runtime: "chatPage.errorRuntimeFailedWith",
  } as const;
  // Only a failure Main classified as a dropped connection or a silent provider is the network; an HTTP
  // rejection (bad key, bad request) keeps the generic model notice. A Chat attachment too long to read
  // without an index tells the user to switch to Work. The code stays for support.
  const plainNotices = {
    E_MODEL_CONNECTION_LOST: "chatPage.errorNetworkInterrupted", E_MODEL_REQUEST_TIMEOUT: "chatPage.errorModelTimedOut",
    MEMORY_ATTACHMENT_NEEDS_WORK_MODE: "chatPage.errorAttachmentNeedsWorkMode",
    MEMORY_ATTACHMENT_DENIED:"chatPage.errorAttachmentDenied",
    MEMORY_ATTACHMENT_DOCUMENT_UNAVAILABLE:"chatPage.errorAttachmentDocumentUnavailable",
    WORKSPACE_SELECTION_REQUIRED: "terminalPanel.workspaceRequired",
    MEMORY_CONTEXT_PROVIDER_CONTINUATION_UNAVAILABLE: "chatPage.errorProviderContinuation",
    MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE: "chatPage.errorOllamaWindowTooLarge",
    MEMORY_CONTEXT_OLLAMA_WINDOW_UNVERIFIED: "chatPage.errorOllamaWindowUnverified",
    E_DESKTOP_BACKGROUND_NOT_APPROVED: "chatPage.errorDesktopBackgroundNotApproved",
    E_DESKTOP_WINDOW_SELECTION_CANCELLED: "chatPage.errorDesktopNoWindowSelected",
    E_DESKTOP_WINDOW_SELECTION_CHANGED: "chatPage.errorDesktopWindowChanged",
    E_DESKTOP_WINDOW_LIST_UNAVAILABLE: "chatPage.errorDesktopWindowListUnavailable",
    E_DESKTOP_BACKGROUND_OBSERVATION_UNAVAILABLE: "chatPage.errorDesktopWindowReadUnavailable",
    E_DESKTOP_BACKGROUND_ACTION_OBSERVATION_FAILED: "chatPage.errorDesktopActionObservationFailed",
    E_DESKTOP_BACKGROUND_ACTION_UNKNOWN: "chatPage.errorDesktopActionUnknown",
  } as Partial<Record<string, "terminalPanel.workspaceRequired" | "chatPage.errorProviderContinuation" | "chatPage.errorNetworkInterrupted" | "chatPage.errorModelTimedOut"
    | "chatPage.errorAttachmentNeedsWorkMode" | "chatPage.errorAttachmentDenied" | "chatPage.errorAttachmentDocumentUnavailable" | "chatPage.errorOllamaWindowTooLarge" | "chatPage.errorOllamaWindowUnverified"
    | "chatPage.errorDesktopBackgroundNotApproved" | "chatPage.errorDesktopNoWindowSelected" | "chatPage.errorDesktopWindowChanged"
    | "chatPage.errorDesktopWindowListUnavailable" | "chatPage.errorDesktopWindowReadUnavailable"
    | "chatPage.errorDesktopActionObservationFailed" | "chatPage.errorDesktopActionUnknown">>;
  const plain = plainNotices[failure.code];
  const reference=runId&&/^[A-Za-z0-9_-]{1,128}$/.test(runId)
    ? "\n"+t("chatPage.errorRunSupport",{runId}):"";
  return (plain ? t(plain, { code: failure.code }) : t(labels[failure.source], { message: failure.code }))+reference;
}

// Main keeps a finite error code in its canonical terminal process record.
// Localize only the matching, authoritative finished run, not an editable
// history row or the interrupted/model text that may surround its error.
export function isMatchingCanonicalFailure(stored: ChatMessage, sessionId: string, status?: RunStatusItem): status is Extract<RunStatusItem, { phase: "finished" }> {
  if (status?.phase !== "finished" || status.sessionId !== sessionId
    || status.assistantTurnId !== stored.id || stored.role !== "model"
    || stored.runSnapshot?.status !== "terminal" || stored.runSnapshot.terminalStatus !== "runtime_error"
    || stored.runSnapshot.runId !== status.runId
    || status.message.role !== "model" || status.message.id !== stored.id
    || status.message.runSnapshot?.status !== "terminal"
    || status.message.runSnapshot.terminalStatus !== "runtime_error"
    || status.message.runSnapshot.runId !== status.runId) return false;
  const code = status.message.processMessages?.findLast(entry => !entry.interrupted)?.content;
  return isRunFailureCode(code) && stored.processMessages?.findLast(entry => !entry.interrupted)?.content === code;
}

function canonicalFailureProcess(stored: ChatMessage, sessionId: string, status?: RunStatusItem): ChatMessage["processMessages"] {
  if (!isMatchingCanonicalFailure(stored, sessionId, status)) return stored.processMessages;
  const entries=status.message.processMessages!;
  const index=entries.findLastIndex(entry => !entry.interrupted);
  return entries.map((entry, i) => i === index ? {
    ...entry, content: formatRunFailureNotice(publicRunFailure({ code:entry.content }), status.runId),
  } : entry);
}

export function toUiMessages(session: ChatSession, statuses?: readonly RunStatusItem[]): ChatMessageItem[] {
  return session.messages.map((original) => {
    const status = original.role === "model" ? statuses?.find(item => item.assistantTurnId === original.id
      && (item.phase === "unavailable" || item.sessionId === session.id
        && (!original.runSnapshot?.runId || original.runSnapshot.runId === item.runId))) : undefined;
    const stored = status?.phase === "finished" && status.message.id === original.id && status.message.role === "model"
      ? { ...original, ...status.message } : original;
    // Ordinary history rows can be edited. Neither their facts nor a matching copied ID is authority.
    let runActivity=stored.runActivity;
    if(runActivity?.observedCode){
      const {observedCode:_untrusted,...timing}=runActivity;
      const matched=session.mode==="code" && original.role==="model" && original.runSnapshot?.runId
        && status?.phase==="finished" && status.sessionId===session.id && status.runId===original.runSnapshot.runId
        && status.assistantTurnId===original.id && status.message.id===original.id && status.message.role==="model"
        && status.message.runSnapshot?.status==="terminal" && status.message.runSnapshot.runId===status.runId;
      const observedCode=matched?pastCodeStatus(status.message.runActivity?.observedCode):undefined;
      runActivity=observedCode?{...timing,observedCode}:timing;
    }
    const view: ChatMessageItem = {
      id: stored.id, role: stored.role === "model" ? "assistant" : "user", content: stored.content,
      modelContext: stored.modelContext, channelSource: normalizeChannelSource(stored.channelSource),
      ...(session.mode !== "chat" ? { answersUserMessageId: stored.answersUserMessageId, runSnapshot: stored.runSnapshot } : {}),
      reasoning: stored.reasoning, reasoningBlocks: stored.reasoningBlocks, processMessages: canonicalFailureProcess(stored, session.id, status),
      agentRounds: stored.agentRounds, taskDelegations: stored.taskDelegations, runActivity,
      ttsCacheKey: stored.ttsCacheKey, ttsCacheVersion: stored.ttsCacheVersion,
      responseStarted: stored.role === "model" && Boolean(stored.content.trim() || stored.sticker),
      sticker: stored.sticker, toolExecutions: stored.toolExecutions, attachments: stored.attachments,
      contextUsage: stored.contextUsage, workReadReport: stored.workReadReport, runId: stored.runSnapshot?.runId,
      ...(stored.role === "user" && stored.runInsertion && { runInsertion: stored.runInsertion }),
    };
    if (status?.phase === "running" || status?.phase === "settling") return {
      ...view, runId: status.runId, loading: true, streaming: false, reasoningStreaming: false,
      runStage: { kind: "executing", detail: t(status.phase === "settling" ? "runPresentation.observedSettling" : "runPresentation.observedRunning") },
    };
    if (status?.phase === "finished") return applySSettlementProjection({ ...view,
      loading: false, streaming: false, reasoningStreaming: false,
      runStage: resolveRunFinishedStage({ status: stored.runSnapshot?.terminalStatus }),
    }, stored.sSettlement);
    if (statuses !== undefined && (!status || status.phase === "unavailable")
      && isRunStatusCandidate(stored)) return {
      ...view, loading: false, streaming: false, reasoningStreaming: false,
      runStatusNotice: t("runPresentation.observedUnavailable"),
    };
    // Unknown ownership must not turn a live checkpoint into an interrupted run.
    const recover = statuses === undefined || status?.phase === "interrupted";
    const restored = recover && stored.runSnapshot ? recoverInterruptedMessage(view, stored.runSnapshot) : view;
    return applySSettlementProjection(restored, stored.sSettlement);
  });
}

export function applySSettlementProjection(item: ChatMessageItem, projection: ChatMessage["sSettlement"]): ChatMessageItem {
  if (!projection) return item;
  const committed = projection.state === "success";
  return {
    ...item, sSettlement: projection, content: committed ? projection.originalText : "", transientText: undefined,
    loading: false, waitingForFirstEvent: false, streaming: false, reasoningStreaming: false, responseStarted: committed,
    runId: projection.runId, sticker: committed ? item.sticker : undefined,
    ttsCacheKey: committed ? item.ttsCacheKey : undefined, ttsCacheVersion: committed ? item.ttsCacheVersion : undefined,
    runStage: { kind: committed ? "completed" : "failed" },
    processMessages: (item.processMessages ?? []).filter((entry) => !entry.interrupted || entry.content !== projection.originalText),
    runActivity: item.runActivity ? {
      ...item.runActivity, activeReasoningStartedAt: undefined,
      completedAt: item.runActivity.completedAt ?? item.runActivity.startedAt, keepExpanded: !committed,
    } : undefined,
  };
}

export function getInitialMode(): ConversationMode {
  try {
    const last = localStorage.getItem(LAST_MODE_STORAGE_KEY);
    if (last && isConversationMode(last)) return last;
  } catch { return "chat"; }
  return "chat";
}
