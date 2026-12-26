import {decodeCodeStatus} from "../../../../../shared/code-turn-observation";
import { FIREFLY_STICKERS } from "../../../../../shared/firefly-stickers";
import { ScrollPill } from "./ScrollPill";
import { isRetiredStickerId } from "../../../../../shared/retired-stickers";
import { StickerImage } from "./StickerImage";
import { Bubble, Think, ThoughtChain, type BubbleItemType, type ThoughtChainProps } from "@ant-design/x";
import { Component, createContext, createElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ErrorInfo, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { t, useTranslation } from "../../../i18n";
import { normalizeModelMarkdown } from "./markdown-normalize";
import { splitChatSegments } from "./chat-segments";
import { useSegmentedChat } from "../../../hooks/useSegmentedChat";
import { resolveAsset } from "../../../../../shared/renderer-base";
import { getRunAvatarUrl } from "../../../run-avatar";
import type { AgentRoundRecord, ChatMessageChannelSource, ConversationMode, ProcessMessageRecord, ReasoningBlock, RunActivityRecord, TaskDelegationDisplayRecord, ToolExecutionRecord, ToolFileChange, WorkReadReport } from "../../../../../shared/chat-types";
import { isMemoryUseReceipt, type ContextUsageSnapshot, type MemoryUseReceipt } from "../../../../../shared/context-usage";
import { useUserAvatar } from "../../../hooks/useUserAvatar";
import {
  assistantRenderStages,
  resolveReasoningExpanded,
  updateReasoningExpanded,
} from "./message-visibility";
import { observedCodeCaption, formatElapsed, resolveRunActivityExpanded, resolveRunActivitySnapshot, shouldAutoCollapseRunActivity } from "./run-activity";
import { RunStageIndicator } from "./RunStageIndicator";
import { TaskPlanCard } from "./TaskPlanCard";
import type { AgentRunStage, TaskPlanPresentation } from "./run-presentation";
import { CopyButton, copyTextToClipboard } from "./CopyButton";
import { sharedChatTtsController, type ChatTtsController } from "./chat-tts-controller";

import { LastTurnActionButton } from "./LastTurnActionButton";
import { resolveRevisableLastTurn } from "./last-turn-actions";
import { extractMessageStickerId, stripMessageStickerMarkers } from "./message-sticker";
import type { WeatherData } from "./weather/weather-types";
import { WeatherCard } from "./weather/WeatherCard";
import { buildAskUserQa, buildFlatRunTimeline, countRoundChangedFiles, countedTools, describeToolExecution, foldRunTimeline, groupToolSteps,
  summarizeToolFacts, type FlatRunTimelineEntry } from "./agent-rounds";
import { TaskDelegationRow } from "./TaskDelegationRow";
import { extractFileChanges, FileChangeCard } from "./FileChangeCard";
import { ReviewPanel } from "./ReviewPanel";
import { reportChatPerfRender } from "./chat-perf-probe";
import { StreamdownMessageContent } from "./StreamdownMessageContent";
import { FileLinkContext, MessageStreamingContext, type FileLinkEnv } from "./message-contexts";
import { relativePathInsideWorkspace } from "./file-link";
import { useScrollPinning } from "./useScrollPinning";
import { placeRunInsertionBubbles, type RunInsertionBubble, type RunInsertionContent } from "./run-insertion-bubbles";
import type { RunInsertion } from "../../../../../shared/chat-types";

export interface ChatMessageItem {
  sSettlement?: import("../../../../../shared/chat-types").ChatMessage["sSettlement"]; id: string; role: "user" | "assistant" | "system";
  content: string; transientText?: string; reasoning?: string;
  reasoningBlocks?: ReasoningBlock[]; processMessages?: ProcessMessageRecord[]; agentRounds?: AgentRoundRecord[];
  taskDelegations?: TaskDelegationDisplayRecord[]; reasoningStreaming?: boolean; responseStarted?: boolean;
  runStatusNotice?: string;
  streaming?: boolean; loading?: boolean; waitingForFirstEvent?: boolean;
  ttsCacheKey?: string; ttsCacheVersion?: string; sticker?: string | null;
  toolExecutions?: ToolExecutionRecord[]; runActivity?: RunActivityRecord; runStage?: AgentRunStage;
  runId?: string; taskPlan?: TaskPlanPresentation; attachments?: ChatMessageAttachment[];
  weather?: WeatherData; contextUsage?: ContextUsageSnapshot; workReadReport?: WorkReadReport;
  modelContext?: string; channelSource?: ChatMessageChannelSource;
  runInsertion?: RunInsertion; insertionBubbles?: RunInsertionBubble[];
  answersUserMessageId?: string; runSnapshot?: import("../../../../../shared/chat-types").ChatMessage["runSnapshot"];
}

export interface ChatMessageAttachment {
  name: string; kind: string; filePath?: string;
  mime?: string; previewUrl?: string; caption?: string;
  status?: string; reason?: string; imageSendMode?: "direct" | "caption";
}

interface ChatMessageListProps {
  messages: ChatMessageItem[]; conversationId?: string; mode: ConversationMode;
  preferredAddress: string; stickerSize?: "small" | "standard" | "large"; revisionBusy?: boolean;
  onEditLastUserMessage?: (messageId: string, content: string, expectedAssistantId?: string) => Promise<boolean>; onRegenerateLastResponse?: (userMessageId: string, assistantMessageId: string) => Promise<boolean>; onScrollToBottomVisibilityChange?: (visible: boolean) => void;
  onRegisterScrollToBottom?: (scroll: () => void) => void; onOpenReviewInspector?: (runId: string, fileIndex: number, filePath: string) => void; workspaceRoot?: string;
  onOpenFileLink?: (relPath: string, line?: number) => void;
}


const fireflyAvatarUrl = resolveAsset("avatars/firefly-avatar.png");
export interface LastTurnIds {
  userMessageId: string | null;
  assistantMessageId: string | null;
  /** Automatic reading can start before the answer is revisable and also runs in Work/Code. */
  latestAnswerId?: string;
}
export const LastTurnIdsContext = createContext<LastTurnIds>({ userMessageId: null, assistantMessageId: null });

export function LastTurnEditAction(props: {
  messageId?: string; content: string; disabled: boolean;
  onBeginEdit: (messageId: string, content: string) => void;
}) {
  const target = useContext(LastTurnIdsContext);
  const { messageId, content, disabled, onBeginEdit } = props;
  if (messageId && messageId === target.userMessageId) {
    return <LastTurnActionButton kind="edit" disabled={disabled} onClick={() => onBeginEdit(messageId, content)} />;
  }
  return null;
}

export function AssistantTtsControls(props: {
  conversationId?: string;
  messageId?: string;
  /** This is the conversation's latest answer, the one automatic reading speaks. */
  latestAnswer?: boolean;
  streaming?: boolean;
  controller?: ChatTtsController;
}) {
  const controller = props.controller ?? sharedChatTtsController;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const { conversationId, messageId } = props;

  useEffect(() => {
    return () => {
      if (messageId) {
        controller.stop(messageId);
      }
    };
  }, [controller, messageId]);

  if (!conversationId || !messageId) {
    return null;
  }

  // Automatic reading always reads the latest answer, so its pause and stop controls live there.
  const autoReadingHere = Boolean(props.latestAnswer && snapshot.autoReading);
  if (props.streaming && !autoReadingHere) return null;
  const autoReadErrorHere = Boolean(props.latestAnswer && snapshot.autoReadErrorSessionId === conversationId);
  const isThisMessage = snapshot.activeMessageId === messageId || autoReadingHere || autoReadErrorHere;
  const stopHere = () => (autoReadingHere ? controller.stop() : controller.stop(messageId));
  const state = isThisMessage ? snapshot.state : "idle";

  const controls = (
    <>
      {(state === "idle" || state === "error") && (
        <button
          type="button"
          className="ff-copy-button"
          aria-label="朗读"
          title="朗读"
          onClick={() => void controller.play(conversationId, messageId)}
        >
          🔊
        </button>
      )}
      {state === "synthesizing" && (
        <button
          type="button"
          className="ff-copy-button"
          aria-label="停止合成"
          title="停止合成"
          onClick={stopHere}
        >
          ⏹
        </button>
      )}
      {state === "playing" && (
        <>
          <button
            type="button"
            className="ff-copy-button"
            aria-label="暂停朗读"
            title="暂停朗读"
            onClick={() => controller.pause()}
          >
            ⏸
          </button>
          <button
            type="button"
            className="ff-copy-button"
            aria-label="停止朗读"
            title="停止朗读"
            onClick={stopHere}
          >
            ⏹
          </button>
        </>
      )}
      {state === "paused" && (
        <>
          <button
            type="button"
            className="ff-copy-button"
            aria-label="继续朗读"
            title="继续朗读"
            onClick={() => void controller.resume()}
          >
            ▶
          </button>
          <button
            type="button"
            className="ff-copy-button"
            aria-label="停止朗读"
            title="停止朗读"
            onClick={stopHere}
          >
            ⏹
          </button>
        </>
      )}
      {state === "error" && snapshot.errorMessage && (
        <span role="status">{snapshot.errorMessage}</span>
      )}
    </>
  );
  return props.streaming ? <div className="ff-message-actions ff-message-actions--live-tts">{controls}</div> : controls;
}

export function AssistantMessageFooter(props: {
  content: string; messageId?: string; streaming: boolean; conversationId?: string;
  mode: ConversationMode; preferredAddress: string; revisionBusy: boolean;
  onRegenerateLastResponse?: (userMessageId: string, assistantMessageId: string) => Promise<boolean>;
}) {
  const ids = useContext(LastTurnIdsContext);
  const text = props.content.trim();
  const regenerate = Boolean(props.messageId && props.messageId === ids.assistantMessageId);
  const latestAnswer = Boolean(props.messageId && props.messageId === ids.latestAnswerId);
  if (props.streaming) {
    if (!latestAnswer) return null;
    return <AssistantTtsControls conversationId={props.conversationId} messageId={props.messageId} latestAnswer streaming />;
  }
  if (!text && !regenerate) { return null; }
  const requestAgain = () => {
    if (!ids.userMessageId || !ids.assistantMessageId) { return; }
    void props.onRegenerateLastResponse?.(ids.userMessageId, ids.assistantMessageId);
  };
  return <div className="ff-message-actions">
    {text && <CopyButton text={text} />}
    {text && <AssistantTtsControls conversationId={props.conversationId} messageId={props.messageId}
      latestAnswer={latestAnswer} />}
    {regenerate && <LastTurnActionButton kind="regenerate" disabled={props.revisionBusy} onClick={requestAgain} />}
  </div>;
}

class MarkdownRenderBoundary extends Component<{ content: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[ReactChat] Markdown/KaTeX 渲染失败，已降级为原始文本", error, info);
  }
  render(): ReactNode {
    return this.state.failed
      ? <pre className="ff-message-markdown-fallback">{this.props.content}</pre>
      : this.props.children;
  }
}

type MarkdownContentProps = { content: string; streaming?: boolean };
export function MarkdownContent({ content, streaming, blockInlineImages = false }: MarkdownContentProps & { blockInlineImages?: boolean }) {
  reportChatPerfRender("markdownRenders");
  const normalized = useMemo(() => normalizeModelMarkdown(content), [content]);
  return <MarkdownRenderBoundary content={normalized}>
    <MessageStreamingContext.Provider value={Boolean(streaming)}>
      <StreamdownMessageContent content={normalized} streaming={Boolean(streaming)} blockInlineImages={blockInlineImages} />
    </MessageStreamingContext.Provider>
  </MarkdownRenderBoundary>;
}

function ChatMarkdownContent(props: MarkdownContentProps) {
  return <MarkdownContent {...props} blockInlineImages />;
}

interface EnabledSticker { id: string; src: string; }
export type { EnabledSticker };
function resolveStickerUrl(id: string, stickers: readonly EnabledSticker[]): string | undefined {
  const builtin = FIREFLY_STICKERS.find((entry) => entry.id === id);
  const location = stickers.find((entry) => entry.id === id)?.src ?? (builtin ? `/stickers/${builtin.file}` : undefined);
  if (!location) { return undefined; }
  return location.startsWith("/stickers/") ? resolveAsset(location) : location;
}

const channelNameKeys: Record<ChatMessageChannelSource["channel"], string> = {
  wechat: "messageList.channelSource.wechat", feishu: "messageList.channelSource.feishu",
  qq: "messageList.channelSource.qq", qqbot: "messageList.channelSource.qqbot",
};
export function formatChannelSourceLabel(source: ChatMessageChannelSource, direction: "incoming" | "outgoing"): string {
  return direction === "outgoing" || source.chatType !== "group" ? "" : source.senderName?.trim() ?? "";
}
function ChannelSourceLabel({ source, direction }: { source: ChatMessageChannelSource; direction: "incoming" | "outgoing" }) {
  const text = formatChannelSourceLabel(source, direction);
  if (!text) { return null; }
  return <span className="ff-message__channel-source">{text}</span>;
}
export function resolveChannelConversationLabel(messages: readonly Pick<ChatMessageItem, "channelSource">[]): string | null {
  const unique = new Set(messages.map(({ channelSource }) => channelSource?.channel).filter(
    (entry): entry is ChatMessageChannelSource["channel"] => Boolean(entry),
  ));
  if (unique.size === 0) { return null; }
  const labels = Array.from(unique).map((channel) => {
    const translation = channelNameKeys[channel];
    return translation ? t(translation) : t("messageList.channelSource.unknown");
  });
  return t("messageList.channelSource.sameConversation", { channels: labels.join("、") });
}

/** Segmented output: one borderless paragraph per segment; the last one grows while it streams. */
export function SegmentedReply({ content, streaming }: { content: string; streaming: boolean }) {
  const segments = useMemo(() => splitChatSegments(normalizeModelMarkdown(content)), [content]);
  return <div className="ff-chat-segments">
    {segments.map((segment, index) => <div className="ff-chat-segment" key={index}>
      <ChatMarkdownContent content={segment} streaming={streaming && index === segments.length - 1} />
    </div>)}
  </div>;
}
export function MemoryUseDetails({ receipt }: { receipt: unknown }) {
  const { t } = useTranslation();
  if (!isMemoryUseReceipt(receipt)) return null;
  return <details className="ff-memory-use"><summary>{t("messageList.memoryUseLabel")}</summary>
    <ul>
      <li>{t("messageList.memoryUseFacts", { count: receipt.facts })}</li>
      <li>{t("messageList.memoryUseHistory", { count: receipt.historyMatches })}</li>
      {receipt.historyExcerpted && <li>{t("messageList.memoryUseExcerpted")}</li>}
      {receipt.historyCoverage === "partial" && <li>{t("messageList.memoryUsePartial")}</li>}
    </ul>
    <p>{t("messageList.memoryUseLimit")}</p>
  </details>;
}
function AssistantContent(props: {
  content: string; streaming: boolean; segmented: boolean; stickerUrl?: string;
  stickerUnavailable?: string; channelSource?: ChatMessageChannelSource;
}) {
  return <div className="ff-message__assistant-body">
    {props.channelSource && <ChannelSourceLabel source={props.channelSource} direction="outgoing" />}
    {props.content && (props.segmented
      ? <SegmentedReply content={props.content} streaming={props.streaming} />
      : <ChatMarkdownContent content={props.content} streaming={props.streaming} />)}
    <StickerImage src={props.stickerUrl} unavailable={props.stickerUnavailable}
      alt={t("messageList.assistantStickerAlt")} className="ff-message__sticker" />
  </div>;
}
function DotSpinner() {
  const { t } = useTranslation();
  return <span className="ff-dot-spinner" aria-label={t("messageList.loadingAria")} role="status">
    {Array.from({ length: 8 }, (_, position) => <span className="ff-dot-spinner__dot" key={position} />)}
  </span>;
}
function ModelWaitContent() {
  const { t } = useTranslation();
  return <section className="ff-model-wait" aria-label={t("messageList.modelWaitAria")}>
    <span className="ff-model-wait__art" aria-hidden="true"><DotSpinner /></span>
    <span>{t("messageList.modelWaitText")}</span>
  </section>;
}

export function toQuote(text: string): string {
  const lines = text.trim().split("\n");
  return lines.map((entry) => entry ? `> ${entry}` : ">").join("\n");
}
/** spinner=false inside the run activity, whose header already spins while the run is live. */
function ReasoningContent(props: { content: string; loading: boolean; expanded: boolean; onExpand: (expanded: boolean) => void; spinner?: boolean }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(resetTimer.current), []);
  const quote = async (event: ReactMouseEvent) => {
    event.stopPropagation();
    if (!props.content.trim() || !(await copyTextToClipboard(toQuote(props.content)))) { return; }
    setCopied(true);
    window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopied(false), 2000);
  };
  const title = <span className="ff-message-reasoning__title">
    <button type="button" className="ff-message-reasoning__toggle" aria-expanded={props.expanded}>
      <span>{props.loading ? t("messageList.thinkingTitle") : t("messageList.thinkingDoneTitle")}</span>
      {!props.expanded && <span className="ff-message-reasoning__preview">{props.content.trim().replace(/\s+/g, " ")}</span>}
    </button>
    {props.content.trim() && <button type="button" className="ff-message-reasoning__quote" onClick={quote}>
      {copied ? t("messageList.quoteCopied") : t("messageList.copyAsQuote")}
    </button>}
  </span>;
  const icon = <span className={`ff-reasoning-status-art${props.loading ? " is-thinking" : " is-complete"}`} aria-hidden="true">
    {props.loading && props.spinner !== false && <DotSpinner />}
  </span>;
  return <Think rootClassName={`ff-message-reasoning${props.loading ? " is-live" : ""}`}
    title={title} icon={icon} blink={props.loading} expanded={props.expanded}
    onExpand={props.onExpand} destroyOnHidden>
    {props.content && <ChatMarkdownContent content={props.content} streaming={props.loading} />}
  </Think>;
}
function useRunActivityNow(processing: boolean): number {
  const [clock, updateClock] = useState(() => Date.now());
  useEffect(() => {
    if (processing) {
      updateClock(Date.now());
      const interval = window.setInterval(() => updateClock(Date.now()), 1_000);
      return () => window.clearInterval(interval);
    }
  }, [processing]);
  return clock;
}
function RunActivityReasoningBlock({ block }: { block: ReasoningBlock }) {
  const live = Boolean(block.streaming);
  // Streaming updates the preview without taking over the user's expansion choice.
  const [open, changeOpen] = useState(false);
  return <ReasoningContent content={block.content} loading={live} expanded={open} onExpand={changeOpen} spinner={false} />;
}

function FlatTimelineProcess({ message }: { message: ProcessMessageRecord }) {
  const { t } = useTranslation();
  return <div className="ff-run-activity__process">
    {message.interrupted && <div className="ff-run-activity__process-label">{t("messageList.interruptedCandidate")}</div>}
    <ChatMarkdownContent content={message.content} />
  </div>;
}

type ActivityDetailProps = {
  live?: boolean; agentRounds?: AgentRoundRecord[]; reasoningBlocks: ReasoningBlock[];
  processMessages: ProcessMessageRecord[]; taskDelegations?: TaskDelegationDisplayRecord[];
  tools: ToolExecutionRecord[]; interrupted?: boolean;
  insertionBubbles?: RunInsertionContent[];
};
function timelineEntryRows(entries: readonly FlatRunTimelineEntry[]): ReactNode[] {
  return entries.flatMap((entry) => {
    switch (entry.kind) {
      case "process": return entry.process?.content.trim() ? [<FlatTimelineProcess message={entry.process} key={entry.key} />] : [];
      case "reasoning": return entry.reasoning?.content.trim() ? [<RunActivityReasoningBlock block={entry.reasoning} key={entry.key} />] : [];
      case "tool": return entry.tool ? [<ToolExecutionContent key={entry.key} tools={[entry.tool]} />] : [];
      case "task": return entry.task ? [<TaskDelegationRow delegation={entry.task} key={entry.key} />] : [];
      case "insertion": return entry.insertion ? [<div key={entry.key} className="ff-run-activity__insertion">
        <span>{t("messageList.runInsertion")}</span>
        <UserContent content={stripMessageStickerMarkers(entry.insertion.content)}
          stickerUrl={entry.insertion.stickerUrl} stickerUnavailable={entry.insertion.stickerUnavailable} />
      </div>] : [];
    }
  });
}
/** One continuous timeline, live or finished: narration, folded look-around stretches, then each other step. */
function activityRows(input: Required<ActivityDetailProps>): ReactNode[] {
  return foldRunTimeline(buildFlatRunTimeline(input)).flatMap<ReactNode>((row) => row.kind === "group"
    ? [<section className="ff-tool-executions" key={row.key}>
      <ToolTimeline
        items={[toolGroupItem(row.key, row.tools, <div className="ff-tool-group__steps">{timelineEntryRows(row.entries)}</div>)]} />
    </section>]
    : timelineEntryRows([row]));
}
export function RunActivityDetail({ live = false, agentRounds = [], reasoningBlocks, processMessages, taskDelegations = [],
  tools, interrupted = false, insertionBubbles = [] }: ActivityDetailProps) {
  const { t } = useTranslation();
  const rows = activityRows({ live, agentRounds, reasoningBlocks, processMessages, taskDelegations, tools, interrupted, insertionBubbles });
  if (rows.length === 0) { return <div className="ff-run-activity__empty">{t("messageList.organizingReply")}</div>; }
  return <div className="ff-run-activity__detail">{rows}</div>;
}

type ActivityContentProps = {
  activityId: string; activity: RunActivityRecord; reasoningBlocks: ReasoningBlock[];
  processMessages: ProcessMessageRecord[]; agentRounds: AgentRoundRecord[]; taskDelegations: TaskDelegationDisplayRecord[];
  runStatusNotice?: string;
  tools: ToolExecutionRecord[]; stage?: AgentRunStage; taskPlan?: TaskPlanPresentation;
  insertionBubbles?: RunInsertionContent[];
  expanded: boolean; onExpand: (expanded: boolean) => void;
};
/** The facts after "处理了 N 秒" in a finished run's caption. Failed steps stay in it: a run that recovered still collapses,
 *  and its stage text only shows when it did not succeed. */
export function finishedRunFacts(tools: readonly ToolExecutionRecord[]): string[] {
  const changed = countRoundChangedFiles(tools), failed = countedTools(tools).filter((tool) => tool.status === "error").length;
  return [...summarizeToolFacts(countedTools(tools)), ...(changed > 0 ? [t("messageList.roundChangedFiles", { count: changed })] : []),
    ...(failed > 0 ? [t("messageList.roundFailedTools", { count: failed })] : [])];
}
/** A settled run keeps its stage text only when it did not succeed: the generic caption cannot say so. */
const UNSUCCESSFUL_STAGES: ReadonlySet<AgentRunStage["kind"]> = new Set(["cancelled", "timeout", "failed"]);
export function RunActivityContent(props: ActivityContentProps) {
  const { t } = useTranslation();
  const time = useRunActivityNow(!props.runStatusNotice && props.activity.completedAt === undefined);
  const state = resolveRunActivitySnapshot(props.activity, time);
  const processing = state.processing && !props.runStatusNotice;
  const avatarUrl = getRunAvatarUrl(processing);
  const previous = useRef(processing);
  useEffect(() => {
    if (shouldAutoCollapseRunActivity(previous.current, processing, props.activity.keepExpanded)) { props.onExpand(false); }
    previous.current = processing;
  }, [props.activity.keepExpanded, props.onExpand, processing]);
  const caption = props.runStatusNotice ?? (state.processing ? t("messageList.activityProcessingTitle", { elapsed: formatElapsed(state.processingMs) })
    : observedCodeCaption(props.activity.observedCode) ?? [t("messageList.activityProcessedTitle", { elapsed: formatElapsed(state.processingMs) }), ...finishedRunFacts(props.tools)].join(" · "));
  return <section className={`ff-run-activity${processing ? " is-processing" : " is-complete"}`}>
    <button
      type="button"
      className="ff-run-activity__header ff-run-activity__toggle"
      onClick={() => props.onExpand(!props.expanded)}
      aria-expanded={props.expanded}
      aria-controls={`${props.activityId}-details`}
      aria-label={t(props.expanded ? "messageList.activityCollapse" : "messageList.activityExpand")}
    >
      <span className="ff-run-activity__title">
        {avatarUrl ? <span className="ff-run-activity__art" aria-hidden="true">
          <img className="ff-run-activity__art-img" src={avatarUrl} alt="" aria-hidden="true" draggable={false} />
        </span> : processing && <span className="ff-run-activity__art" aria-hidden="true"><DotSpinner /></span>}
        <span className={processing ? "ff-shimmer-text" : undefined}>{caption}</span>{props.stage && (processing || UNSUCCESSFUL_STAGES.has(props.stage.kind)) && <RunStageIndicator stage={props.stage} dot={false} />}
      </span>
      <svg className={`ff-run-activity__chevron${props.expanded ? " is-expanded" : ""}`} viewBox="0 0 16 16" aria-hidden="true">
        <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" />
      </svg>
    </button>
    {props.expanded && <div className="ff-run-activity__expanded" id={`${props.activityId}-details`}>
      {/* The header's hairline already separates it from the steps; a divider only sets a plan apart from them. */}
      {props.taskPlan && <><TaskPlanCard plan={props.taskPlan} /><div className="ff-run-activity__divider" /></>}
      <RunActivityDetail live={processing} agentRounds={props.agentRounds} reasoningBlocks={props.reasoningBlocks}
        processMessages={props.processMessages} taskDelegations={props.taskDelegations} tools={props.tools} insertionBubbles={props.insertionBubbles}
        interrupted={Boolean(props.activity.keepExpanded && props.activity.completedAt !== undefined)} />
    </div>}
  </section>;
}
function toolChainItem(tool: ToolExecutionRecord) {
  const view = describeToolExecution(tool);
  const changes = tool.changes?.length ? tool.changes : tool.result ? extractFileChanges(tool.result) : null;
  const fileTarget = ["read_file", "write_file", "edit_file", "str_replace", "apply_patch"].includes(tool.name);
  const hasDetails = Boolean(tool.argsText || tool.result || changes?.length);
  return {
    key: tool.id,
    title: view.label,
    // A finished step needs no "done" line under its name; running and failed steps say so.
    description: (tool.status !== "success" || view.detail || changes?.length) ? <span className="ff-tool-executions__description">
      {tool.status !== "success" && <span className="ff-tool-executions__status">{view.statusText}</span>}
      {changes?.length ? changes.map((change) => <span className="ff-tool-executions__change" key={change.file}>
        <ToolTarget target={change.file} file />
        <span className="ff-tool-executions__counts"><span className="is-add">+{change.insertions}</span> <span className="is-remove">−{change.deletions}</span></span>
      </span>) : view.detail && <ToolTarget target={view.detail} file={fileTarget} />}
    </span> : undefined,
    status: tool.status === "running" ? "loading" as const : tool.status === "error" ? "error" as const : "success" as const,
    blink: tool.status === "running",
    collapsible: hasDetails,
    content: hasDetails ? <div className="ff-tool-executions__expanded">
      {tool.argsText && <pre className="ff-tool-executions__result">{tool.argsText}</pre>}
      <ToolResultContent tool={tool} result={tool.result} changes={changes ?? undefined} />
    </div> : undefined,
  };
}

/** File targets use the same workspace-opening contract as links in message text. */
function ToolTarget({ target, file }: { target: string; file: boolean }) {
  const { workspaceRoot, openFile } = useContext(FileLinkContext);
  const normalized = target.replace(/\\/g, "/");
  const absolute = /^(?:[a-z]:|\/)/i.test(normalized);
  const relative = absolute ? workspaceRoot ? relativePathInsideWorkspace(normalized, workspaceRoot) : null : normalized;
  const safe = relative && relative !== "." && !relative.split("/").includes("..") && !relative.includes(":");
  const label = file ? normalized.split("/").pop() || target : target;
  return file && safe && workspaceRoot && openFile
    ? <button type="button" className="ff-tool-executions__detail ff-tool-executions__file" title={target}
      onClick={() => openFile(relative)}>{label}</button>
    : <span className="ff-tool-executions__detail" title={target}>{label}</span>;
}

/** Native title buttons keep the library's controlled collapse accessible from the keyboard. */
function ToolTimeline({ items = [] }: Pick<ThoughtChainProps, "items">) {
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
  return <ThoughtChain rootClassName="ff-tool-executions__chain" line="dashed" expandedKeys={expandedKeys} onExpand={setExpandedKeys}
    items={items.map((item) => ({ ...item, title: item.collapsible
      ? <button type="button" className="ff-tool-executions__toggle" aria-expanded={expandedKeys.includes(item.key!)}>{item.title}</button>
      : item.title }))} />;
}
/** A folded stretch of reads and searches: one line of counts, the steps themselves one click away. */
function toolGroupItem(key: string, tools: readonly ToolExecutionRecord[], content: ReactNode) {
  const targets = tools.map((tool) => describeToolExecution(tool).detail).filter((detail): detail is string => Boolean(detail))
    .map((detail) => detail.split(/[\\/]/).pop() || detail);
  const shown = [...new Set(targets)];
  return {
    key,
    title: summarizeToolFacts(tools).join(" · "),
    description: shown.length > 0 ? <span className="ff-tool-executions__description">
      <span className="ff-tool-executions__detail" title={targets.join(", ")}>{shown.slice(0, 3).join(", ")}{shown.length > 3 ? ` +${shown.length - 3}` : ""}</span>
    </span> : undefined,
    status: "success" as const,
    collapsible: true,
    content,
  };
}
function ToolExecutionContent({ tools, grouped = true }: { tools: ToolExecutionRecord[]; grouped?: boolean }) {
  const { t } = useTranslation();
  const items = grouped
    ? groupToolSteps(tools).map((step) => step.kind === "single" ? toolChainItem(step.tool)
      : toolGroupItem(`group-${step.tools[0].id}`, step.tools, <ToolExecutionContent tools={step.tools} grouped={false} />))
    : tools.map(toolChainItem);
  return <section className="ff-tool-executions" aria-label={t("messageList.toolExecutionsAria")}>
    <ToolTimeline items={items} />
  </section>;
}
function AskUserQaContent({ rows }: { rows: string[] }) {
  const pairs = rows.map((row) => {
    const at = row.indexOf("→");
    const question = at >= 0 ? row.slice(0, at).trim() : row;
    const answer = at >= 0 ? row.slice(at + 1).trim() : "";
    return <li className="ff-ask-user-qa__row" key={row}>
      <span className="ff-ask-user-qa__question">{question}</span><span className="ff-ask-user-qa__answer">{answer}</span>
    </li>;
  });
  return <ul className="ff-ask-user-qa">{pairs}</ul>;
}
function ToolResultContent({ tool, result, changes }: { tool?: ToolExecutionRecord; result?: string; changes?: ToolFileChange[] }) {
  if (tool?.name === "ask_user") {
    const answers = buildAskUserQa(tool);
    if (answers.length > 0) { return <AskUserQaContent rows={answers} />; }
  }
  if (changes && changes.length > 0) { return <FileChangeCard changes={changes} />; }
  if (!result) { return null; }
  const diff = extractFileChanges(result);
  return diff ? <FileChangeCard changes={diff} /> : <pre className="ff-tool-executions__result">{result}</pre>;
}

function attachmentStatus(attachment: ChatMessageAttachment): string | undefined {
  switch (attachment.status) {
    case "processing": return t("messageList.attachmentProcessing");
    case "error": return attachment.reason ?? t("messageList.attachmentErrorFallback");
  }
  if (attachment.imageSendMode === "direct") { return t("messageList.attachmentDirect"); }
  return attachment.imageSendMode === "caption" && attachment.status === "done" ? t("messageList.attachmentDone") : undefined;
}
function UserAttachments({ attachments }: { attachments: ChatMessageAttachment[] }) {
  useTranslation();
  if (attachments.length === 0) { return null; }
  const children = attachments.map((attachment, position) => {
    const caption = attachmentStatus(attachment);
    const key = `${attachment.filePath ?? attachment.name}-${position}`;
    if (attachment.kind !== "image" || !(attachment.previewUrl || attachment.filePath)) {
      return <span className="ff-message__file-attachment" key={key}>{attachment.name}</span>;
    }
    return <figure className="ff-message__image-attachment" key={key}>
      <AttachmentImage attachment={attachment} />
      {caption && <figcaption className={attachment.status === "error" ? "is-error" : ""}>{caption}</figcaption>}
    </figure>;
  });
  return <div className="ff-message__attachments">{children}</div>;
}
function AttachmentImage({ attachment }: { attachment: ChatMessageAttachment }) {
  const [source, changeSource] = useState(attachment.previewUrl);
  const triedDisk = useRef(false);
  const readFromDisk = (): void => {
    if (attachment.filePath) {
      void window.chat?.getImagePreview?.(attachment.filePath).then((preview) => {
        if (preview.ok && preview.dataUrl) { changeSource(preview.dataUrl); }
      });
    }
  };
  useEffect(() => {
    changeSource(attachment.previewUrl);
    triedDisk.current = false;
    if ((!attachment.previewUrl || attachment.previewUrl.startsWith("file:")) && attachment.filePath) {
      let mounted = true;
      void window.chat?.getImagePreview?.(attachment.filePath).then((preview) => {
        if (mounted && preview.ok && preview.dataUrl) { changeSource(preview.dataUrl); }
      });
      return () => { mounted = false; };
    }
  }, [attachment.filePath, attachment.previewUrl]);
  const failed = (): void => {
    if (triedDisk.current) { return; }
    triedDisk.current = true;
    readFromDisk();
  };
  return <img src={source} alt={attachment.name} draggable={false} onError={failed} />;
}
function UserContent({ content, stickerUrl, stickerUnavailable, attachments = [], channelSource }: {
  content: string; stickerUrl?: string; stickerUnavailable?: string;
  attachments?: ChatMessageAttachment[]; channelSource?: ChatMessageChannelSource;
}) {
  const { t } = useTranslation();
  return <div className="ff-message__user-body">
    {channelSource && <ChannelSourceLabel source={channelSource} direction="incoming" />}
    <UserAttachments attachments={attachments} />{content && <ChatMarkdownContent content={content} />}
    <StickerImage src={stickerUrl} unavailable={stickerUnavailable}
      alt={t("messageList.userStickerAlt")} className="ff-message__sticker" />
  </div>;
}
function LastUserMessageEditor(props: {
  value: string; busy: boolean; onChange: (value: string) => void; onCancel: () => void; onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") { event.preventDefault(); props.onCancel(); }
    else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); props.onSubmit(); }
  };
  return <div className="ff-last-message-editor">
    <textarea autoFocus value={props.value} disabled={props.busy} aria-label={t("messageList.editLastMessageAria")}
      onChange={(event) => props.onChange(event.target.value)} onKeyDown={keyDown} />
    <div className="ff-last-message-editor__actions">
      <button type="button" disabled={props.busy} onClick={props.onCancel}>{t("common.cancel")}</button>
      <button type="button" className="is-primary" disabled={props.busy || !props.value.trim()} onClick={props.onSubmit}>
        {t("messageList.saveAndRegenerate")}
      </button>
    </div>
  </div>;
}
function FireflyMessageAvatar() {
  const { t } = useTranslation();
  return <img className="ff-message-avatar__image" src={fireflyAvatarUrl}
    alt={t("messageList.fireflyAvatarAlt")} draggable={false} />;
}
function UserMessageAvatar({ src }: { src: string | null }) {
  const { t } = useTranslation();
  return src ? <img className="ff-message-avatar__image" src={src} alt={t("messageList.userAvatarAlt")} draggable={false} />
    : <span className="ff-message-avatar__user" role="img" aria-label={t("messageList.userAvatarAlt")}>U</span>;
}

type RoleInfo = { extraInfo?: {
  messageId?: string; stickerUrl?: string; stickerUnavailable?: string; attachments?: ChatMessageAttachment[];
  channelSource?: ChatMessageChannelSource; streaming?: boolean; reviewRunId?: string; memoryUse?: MemoryUseReceipt;
  reasoningId?: string; reasoning?: string; reasoningStreaming?: boolean; state?: string;
  runStatusNotice?: string;
  activityId?: string; activity?: RunActivityRecord; reasoningBlocks?: ReasoningBlock[];
  processMessages?: ProcessMessageRecord[]; agentRounds?: AgentRoundRecord[]; taskDelegations?: TaskDelegationDisplayRecord[];
  tools?: ToolExecutionRecord[]; runStage?: AgentRunStage; taskPlan?: TaskPlanPresentation; weather?: WeatherData; runId?: string;
  insertionBubbles?: RunInsertionContent[];
} };
function plainRole(name: string) {
  return { placement: "start" as const, variant: "borderless" as const, avatar: null, rootClassName: `ff-message ff-message--${name}` };
}
function createRoles(
  userAvatarUrl: string | null, conversationId: string | undefined, mode: ConversationMode, preferredAddress: string,
  editingMessageId: string | null, editDraft: string, revisionBusy: boolean,
  onBeginEdit: (messageId: string, content: string) => void, onEditDraftChange: (value: string) => void,
  onCancelEdit: () => void, onSubmitEdit: () => void,
  onRegenerateLastResponse: ((userMessageId: string, assistantMessageId: string) => Promise<boolean>) | undefined,
  reasoningExpanded: Readonly<Record<string, boolean>>, onReasoningExpand: (id: string, expanded: boolean) => void,
  onOpenReviewInspector?: (runId: string, fileIndex: number, filePath: string) => void, segmented = false,
) {
  const user = {
    placement: "end" as const, variant: "filled" as const, rootClassName: "ff-message ff-message--user",
    avatar: <UserMessageAvatar src={userAvatarUrl} />,
    contentRender: (content: string, info: RoleInfo) => {
      if (info.extraInfo?.messageId === editingMessageId) {
        return <LastUserMessageEditor value={editDraft} busy={revisionBusy} onChange={onEditDraftChange}
          onCancel={onCancelEdit} onSubmit={onSubmitEdit} />;
      }
      return <UserContent content={content} stickerUrl={info.extraInfo?.stickerUrl} stickerUnavailable={info.extraInfo?.stickerUnavailable}
        attachments={info.extraInfo?.attachments} channelSource={info.extraInfo?.channelSource} />;
    },
    footer: (content: string, info: RoleInfo) => {
      const copyable = content.replace(/\[sticker:[^\]]+\]/g, "").trim();
      const id = info.extraInfo?.messageId;
      if (!copyable || id === editingMessageId) { return null; }
      return <div className="ff-message-actions">
        <LastTurnEditAction messageId={id} content={copyable} disabled={revisionBusy} onBeginEdit={onBeginEdit} />
        <CopyButton text={copyable} />
      </div>;
    },
  };
  const assistant = {
    placement: "start" as const, variant: "filled" as const, rootClassName: "ff-message ff-message--assistant",
    avatar: <FireflyMessageAvatar />,
    contentRender: (content: string, info: RoleInfo) => <>
      <AssistantContent content={content} streaming={Boolean(info.extraInfo?.streaming)} segmented={segmented} stickerUrl={info.extraInfo?.stickerUrl}
        stickerUnavailable={info.extraInfo?.stickerUnavailable} channelSource={info.extraInfo?.channelSource} />
      {mode === "chat" && !info.extraInfo?.streaming && !info.extraInfo?.channelSource && <MemoryUseDetails receipt={info.extraInfo?.memoryUse} />}
      {info.extraInfo?.reviewRunId && <ReviewPanel runId={info.extraInfo.reviewRunId} onOpenInspector={onOpenReviewInspector} />}
    </>,
    footer: (content: string, info: RoleInfo) => <AssistantMessageFooter content={content} messageId={info.extraInfo?.messageId}
      streaming={Boolean(info.extraInfo?.streaming)} conversationId={conversationId} mode={mode} preferredAddress={preferredAddress}
      revisionBusy={revisionBusy} onRegenerateLastResponse={onRegenerateLastResponse} />,
  };
  const reasoning = {
    placement: "start" as const, variant: "borderless" as const, rootClassName: "ff-message ff-message--reasoning",
    contentRender: (_content: string, info: RoleInfo) => <ReasoningContent content={info.extraInfo?.reasoning ?? ""}
      loading={Boolean(info.extraInfo?.reasoningStreaming)}
      expanded={info.extraInfo?.reasoningId ? resolveReasoningExpanded(reasoningExpanded, info.extraInfo.reasoningId) : false}
      onExpand={(open) => { if (info.extraInfo?.reasoningId) { onReasoningExpand(info.extraInfo.reasoningId, open); } }} />,
  };
  const sAudit = {
    placement: "start" as const, variant: "borderless" as const,
    contentRender: (content: string, info: RoleInfo) => <details open>
      <summary>{t(`messageList.sSettlement${info.extraInfo?.state ?? "unknown"}`)}</summary><ChatMarkdownContent content={content} />
    </details>,
  };
  const activity = {
    ...plainRole("activity"),
    contentRender: (_content: string, info: RoleInfo) => {
      const id = info.extraInfo?.activityId;
      const record = info.extraInfo?.activity;
      if (!id || !record) { return null; }
      return <RunActivityContent activityId={id} activity={record} reasoningBlocks={info.extraInfo?.reasoningBlocks ?? []}
        processMessages={info.extraInfo?.processMessages ?? []} agentRounds={info.extraInfo?.agentRounds ?? []}
        taskDelegations={info.extraInfo?.taskDelegations ?? []} tools={info.extraInfo?.tools ?? []}
        insertionBubbles={info.extraInfo?.insertionBubbles}
        runStatusNotice={info.extraInfo?.runStatusNotice} stage={info.extraInfo?.runStage} taskPlan={info.extraInfo?.taskPlan}
        expanded={resolveRunActivityExpanded(reasoningExpanded, id, record)} onExpand={(open) => onReasoningExpand(id, open)} />;
    },
  };
  const tool = { ...plainRole("tool"), contentRender: (_content: string, info: RoleInfo) =>
    info.extraInfo?.tools?.length ? <ToolExecutionContent tools={info.extraInfo.tools} /> : null };
  const waiting = { ...plainRole("waiting"), contentRender: () => <ModelWaitContent /> };
  const weather = { ...plainRole("weather"), contentRender: (_content: string, info: RoleInfo) =>
    info.extraInfo?.weather ? <WeatherCard data={info.extraInfo.weather} /> : null };
  const review = { ...plainRole("review"), contentRender: (_content: string, info: RoleInfo) =>
    info.extraInfo?.runId ? <ReviewPanel runId={info.extraInfo.runId} onOpenInspector={onOpenReviewInspector} /> : null };
  const system = { placement: "start" as const, variant: "borderless" as const, rootClassName: "ff-message ff-message--system" };
  return { user, assistant, reasoning, sAudit, activity, tool, waiting, weather, review, system };
}
function unavailableSticker(id: string | null | undefined, stickers: readonly EnabledSticker[]): string | undefined {
  if (id && isRetiredStickerId(id)) { return "表情包已下架"; }
  return id && !resolveStickerUrl(id, stickers) ? "表情包不可用" : undefined;
}
function userSticker(message: { content: string; sticker?: string | null }, stickers: readonly EnabledSticker[]) {
  const id = extractMessageStickerId(message.content, message.sticker);
  return {
    stickerUrl: id ? resolveStickerUrl(id, stickers) : undefined,
    stickerUnavailable: unavailableSticker(id, stickers),
  };
}
function nonAssistantItem(message: ChatMessageItem, stickers: readonly EnabledSticker[]): BubbleItemType {
  return {
    key: message.id, role: message.role, content: stripMessageStickerMarkers(message.content),
    extraInfo: {
      ...userSticker(message, stickers),
      attachments: message.attachments, messageId: message.id, channelSource: message.channelSource,
    },
  };
}
function appendMessageActivity(items: BubbleItemType[], message: ChatMessageItem, blocks: ReasoningBlock[],
  tools: ToolExecutionRecord[], visible: boolean, stickers: readonly EnabledSticker[]): void {
  if (!visible) { return; }
  items.push({
    key: `${message.id}-activity`,
    role: "activity",
    content: "", avatar: createElement(FireflyMessageAvatar),
    extraInfo: {
      runStatusNotice: message.runStatusNotice, activityId: `${message.id}-activity`, activity: message.runActivity, reasoningBlocks: blocks,
      processMessages: message.processMessages ?? [], agentRounds: message.agentRounds ?? [],
      taskDelegations: message.taskDelegations ?? [], tools, runStage: message.runStage, taskPlan: message.taskPlan,
      insertionBubbles: message.insertionBubbles?.map(bubble => ({ ...bubble, ...userSticker(bubble, stickers) })),
    },
  });
}
function appendMessageSteps(items: BubbleItemType[], message: ChatMessageItem, blocks: ReasoningBlock[], tools: ToolExecutionRecord[]): void {
  for (let index = 0; index <= tools.length; index += 1) {
    blocks.filter((block) => (block.afterToolCount ?? 0) === index).forEach((block) => {
      items.push({
        key: `${message.id}-reasoning-${block.id}`, role: "reasoning", content: "",
        extraInfo: { reasoningId: block.id, reasoning: block.content, reasoningStreaming: block.streaming },
      });
    });
    if (index < tools.length) {
      items.push({
        key: `${message.id}-tool-${tools[index].id}`,
        role: "tool", content: "", extraInfo: { tools: [tools[index]] },
      });
    }
  }
}
function appendMessageAnswer(items: BubbleItemType[], message: ChatMessageItem, stickers: readonly EnabledSticker[], hideAvatar: boolean, reviewReady: boolean): void {
  items.push({
    key: message.id, role: "assistant", content: message.transientText ?? message.content, streaming: message.streaming,
    ...(hideAvatar ? { rootClassName: "ff-message ff-message--assistant ff-message--assistant-run" } : {}),
    extraInfo: {
      messageId: message.id, streaming: message.streaming, ttsCacheKey: message.ttsCacheKey,
      ...(!message.loading && message.contextUsage?.phase === "terminal" && isMemoryUseReceipt(message.contextUsage.memoryUse) ? { memoryUse: message.contextUsage.memoryUse } : {}),
      stickerUrl: message.sticker ? resolveStickerUrl(message.sticker, stickers) : undefined,
      stickerUnavailable: unavailableSticker(message.sticker, stickers), channelSource: message.channelSource,
      ...(reviewReady ? { reviewRunId: message.runId } : {}),
    },
  });
}
function appendReadReport(items: BubbleItemType[], message: ChatMessageItem): void {
  if (!message.workReadReport || message.streaming || message.loading) { return; }
  const report = message.workReadReport;
  const lines = [`文件读取：${t(`workRead.${report.status}`)}`,
    ...report.files.map((file) => `${file.name}：${t(`workRead.${file.status}`)}（${file.coveredLines}/${file.requiredLines} 行；全文 ${file.totalLines} 行）`)];
  items.push({ key: `${message.id}-read-report`, role: "system", content: lines.join("\n") });
}
function convertMessage(message: ChatMessageItem, enabledStickers: readonly EnabledSticker[]): readonly BubbleItemType[] {
  if (message.role !== "assistant") { return [nonAssistantItem(message, enabledStickers)]; }
  const items: BubbleItemType[] = [];
  const stages = assistantRenderStages(message);
  if (message.waitingForFirstEvent && !message.runActivity) {
    items.push({ key: `${message.id}-waiting`, role: "waiting", content: "" });
  }
  const blocks: ReasoningBlock[] = message.reasoningBlocks?.length ? message.reasoningBlocks
    : stages.includes("reasoning") ? [{ id: `${message.id}-legacy`, content: message.reasoning ?? "", streaming: message.reasoningStreaming }] : [];
  const tools = message.toolExecutions ?? [];
  const hasProcess = (message.processMessages ?? []).some((entry) => entry.content.trim()) || tools.length > 0
    || (message.taskDelegations ?? []).length > 0 || blocks.some((entry) => entry.content.trim()) || Boolean(message.insertionBubbles?.length);
  const processing = message.runActivity?.completedAt === undefined;
  const activityVisible = Boolean(message.runActivity) && (processing || hasProcess || Boolean(decodeCodeStatus(message.runActivity?.observedCode)));
  if (message.runActivity) { appendMessageActivity(items, message, blocks, tools, activityVisible, enabledStickers); }
  else { appendMessageSteps(items, message, blocks, tools); }
  if (message.runStatusNotice && !message.runActivity) {
    items.push({ key: `${message.id}-run-status`, role: "system", content: message.runStatusNotice });
  }
  if (message.weather) { items.push({ key: `${message.id}-weather`, role: "weather", content: "", extraInfo: { weather: message.weather } }); }
  if (message.sSettlement && message.sSettlement.state !== "success") {
    items.push({ key: `${message.id}-s-audit`, role: "sAudit", content: message.sSettlement.originalText, extraInfo: { state: message.sSettlement.state } });
  }
  const reviewReady = Boolean(message.runId && !message.streaming && !message.loading);
  const answerShown = stages.includes("assistant") && (!message.sSettlement || message.sSettlement.state === "success");
  if (answerShown) { appendMessageAnswer(items, message, enabledStickers, activityVisible, reviewReady); }
  if (reviewReady && !answerShown) {
    items.push({
      key: `${message.id}-review`, role: "review", content: "", avatar: createElement(FireflyMessageAvatar),
      rootClassName: "ff-message ff-message--review ff-message--review-run", extraInfo: { runId: message.runId },
    });
  }
  appendReadReport(items, message);
  return items;
}
export function createMessageItems(messages: ChatMessageItem[], enabledStickers: EnabledSticker[], mode: ConversationMode = "chat"): BubbleItemType[] {
  const items = placeRunInsertionBubbles(messages, mode).flatMap((entry) => convertMessage(entry, enabledStickers));
  return items;
}
export interface MessageItemsCacheState {
  stickers: readonly EnabledSticker[]; byMessage: WeakMap<ChatMessageItem, readonly BubbleItemType[]>;
}
export function assembleMessageItems(messages: readonly ChatMessageItem[], stickers: readonly EnabledSticker[], cache: MessageItemsCacheState | null): { items: BubbleItemType[]; cache: MessageItemsCacheState } {
  const current = cache && cache.stickers === stickers ? cache
    : { stickers, byMessage: new WeakMap<ChatMessageItem, readonly BubbleItemType[]>() };
  const output: BubbleItemType[] = [];
  for (const message of messages) {
    let rows = current.byMessage.get(message);
    if (rows === undefined) { rows = convertMessage(message, stickers); current.byMessage.set(message, rows); }
    for (const row of rows) { output.push(row); }
  }
  return { items: output, cache: current };
}

export function ChatMessageList({
  messages, conversationId, mode, preferredAddress, stickerSize = "standard", revisionBusy = false,
  onEditLastUserMessage, onRegenerateLastResponse, onScrollToBottomVisibilityChange, onRegisterScrollToBottom,
  onOpenReviewInspector, workspaceRoot, onOpenFileLink,
}: ChatMessageListProps) {
  reportChatPerfRender("listRenders");
  const avatar = useUserAvatar();
  const [stickers, changeStickers] = useState<EnabledSticker[]>([]);
  const [expanded, changeExpanded] = useState<Record<string, boolean>>({});
  const [editingId, changeEditingId] = useState<string | null>(null);
  const [draft, changeDraft] = useState("");
  const origin = useRef<{ conversationId?: string; mode: ConversationMode; assistantId?: string } | null>(null);
  const [detachedDrafts, changeDetachedDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const detachedDraft = mode !== "chat" && conversationId ? detachedDrafts.get(conversationId) : undefined;
  const dismissDetached = useCallback((id: string, submitted?: string) => {
    changeDetachedDrafts(previous => {
      if (!previous.has(id) || submitted !== undefined && previous.get(id) !== submitted) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }, []);
  const revisable = useMemo(() => mode !== "chat" && !onEditLastUserMessage ? null : resolveRevisableLastTurn(messages, mode), [messages, mode, onEditLastUserMessage]);
  const latestAnswerId = messages.findLast(message => message.role === "assistant")?.id;
  const turnIds = useMemo<LastTurnIds>(() => ({
    userMessageId: revisable?.userMessageId ?? null,
    assistantMessageId: mode === "chat" ? revisable?.assistantMessageId ?? null : null,
    latestAnswerId,
  }), [revisable?.userMessageId, revisable?.assistantMessageId, latestAnswerId, mode]);
  const expandReasoning = useCallback((id: string, open: boolean) => {
    changeExpanded((previous) => updateReasoningExpanded(previous, id, open));
  }, []);
  const beginEdit = useCallback((id: string, text: string) => {
    origin.current = { conversationId, mode, assistantId: revisable?.assistantMessageId };
    changeEditingId(id); changeDraft(text);
  }, [conversationId, mode, revisable?.assistantMessageId]);
  const cancelEdit = useCallback(() => {
    if (revisionBusy) { return; }
    origin.current = null;
    changeEditingId(null); changeDraft("");
  }, [revisionBusy]);
  const submitEdit = useCallback(() => {
    const selected = origin.current;
    if (!editingId || editingId !== revisable?.userMessageId || !selected || selected.conversationId !== conversationId
        || selected.mode !== mode || mode !== "chat" && selected.assistantId !== revisable?.assistantMessageId
        || !draft.trim() || !onEditLastUserMessage || revisionBusy) return;
    const submitted = mode === "chat" ? onEditLastUserMessage(editingId, draft.trim())
      : onEditLastUserMessage(editingId, draft.trim(), selected.assistantId);
    void submitted.then((accepted) => {
      if (!accepted) return;
      if (selected.mode !== "chat" && selected.conversationId) dismissDetached(selected.conversationId, draft);
      if (origin.current === selected) {
        origin.current = null;
        changeEditingId(null); changeDraft("");
      }
    });
  }, [conversationId, dismissDetached, draft, editingId, mode, onEditLastUserMessage, revisable?.assistantMessageId, revisable?.userMessageId, revisionBusy]);
  const { containerRef, onScroll, scrollToBottom, markUserScroll } = useScrollPinning(onScrollToBottomVisibilityChange);
  useEffect(() => { onRegisterScrollToBottom?.(scrollToBottom); }, [onRegisterScrollToBottom, scrollToBottom]);
  useLayoutEffect(() => {
    scrollToBottom("auto");
  }, [conversationId, scrollToBottom]);
  // Segmented output applies to Chat mode only.
  const segmented = useSegmentedChat() && mode === "chat";
  const roles = useMemo(() => createRoles(avatar, conversationId, mode, preferredAddress, editingId, draft, revisionBusy,
    beginEdit, changeDraft, cancelEdit, submitEdit, onRegenerateLastResponse, expanded, expandReasoning, onOpenReviewInspector, segmented),
    [beginEdit, cancelEdit, conversationId, draft, editingId, mode, onOpenReviewInspector, expandReasoning,
      onRegenerateLastResponse, preferredAddress, expanded, revisionBusy, submitEdit, avatar, segmented]);
  useEffect(() => {
    const selected = origin.current;
    if (!editingId || editingId === revisable?.userMessageId && selected?.conversationId === conversationId && selected?.mode === mode
        && (mode === "chat" || selected.assistantId === revisable?.assistantMessageId)) return;
    if (selected?.mode !== "chat" && selected?.conversationId && draft.trim()) {
      const sessionId = selected.conversationId;
      changeDetachedDrafts(previous => new Map(previous).set(sessionId, draft));
    }
    origin.current = null;
    changeEditingId(null); changeDraft("");
  }, [conversationId, draft, editingId, mode, revisable?.assistantMessageId, revisable?.userMessageId]);
  useEffect(() => {
    let mounted = true;
    void (window.stickerManager?.getConfig?.() ?? window.chat?.getEnabledStickers?.())?.then((next) => {
      if (mounted) { changeStickers(next); }
    }).catch(() => { if (mounted) { changeStickers([]); } });
    return () => { mounted = false; };
  }, []);
  const cacheRef = useRef<MessageItemsCacheState | null>(null);
  const items = useMemo(() => {
    const batch = assembleMessageItems(placeRunInsertionBubbles(messages, mode), stickers, cacheRef.current);
    cacheRef.current = batch.cache;
    return batch.items;
  }, [messages, mode, stickers]);
  const channelLabel = resolveChannelConversationLabel(messages);
  // While a reply is live the newest avatar floats (ChatMessageList.css); idle, nothing animates.
  const live = messages.some(message => message.streaming || message.loading || message.waitingForFirstEvent || message.reasoningStreaming
    || (message.runActivity !== undefined && message.runActivity.completedAt === undefined));
  const fileEnvironment = useMemo<FileLinkEnv>(() => ({ workspaceRoot, openFile: onOpenFileLink }), [workspaceRoot, onOpenFileLink]);
  return <FileLinkContext.Provider value={fileEnvironment}>
    <LastTurnIdsContext.Provider value={turnIds}>
      <div className="ff-message-scroll">
        <div ref={containerRef} className={`ff-message-list ff-message-list--stickers-${stickerSize}${live ? " is-live" : ""}`} aria-live="polite" onScroll={onScroll}>
          {channelLabel && <div className="ff-message-list__channel-context" role="note" aria-label={channelLabel}>
            <span className="ff-message-list__channel-dot" aria-hidden="true" /><span>{channelLabel}</span>
          </div>}
          <Bubble.List items={items} role={roles} autoScroll={false} />
          {detachedDraft && conversationId && <section className="ff-last-message-editor" role="note">
            <p>{t("lastTurn.taskDraftStale")}</p>
            <textarea readOnly value={detachedDraft} aria-label={t("lastTurn.taskDraftLabel")} />
            <div className="ff-last-message-editor__actions">
              <CopyButton text={detachedDraft} />
              <button type="button" onClick={() => dismissDetached(conversationId)}>{t("common.close")}</button>
            </div>
          </section>}
        </div>
        <ScrollPill target={containerRef} panel=".ff-workspace-body" onUserScroll={markUserScroll} />
      </div>
    </LastTurnIdsContext.Provider>
  </FileLinkContext.Provider>;
}
