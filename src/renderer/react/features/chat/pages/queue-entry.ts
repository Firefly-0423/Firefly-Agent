import type { ConversationMode } from "../../../../../shared/chat-types";
import type { InterruptedRunSummary } from "../../../../../shared/run-recovery";
import type { ComposerAttachment } from "../components/ChatComposer";

type Parsed = { rawContent: string; visibleContent: string; userSticker?: string };

/** The pre-existing desktop recovery is the only renderer-selected resume route. */
export function desktopRecoveryForMode(run: InterruptedRunSummary | null | undefined, mode: ConversationMode): Extract<InterruptedRunSummary, {kind:"desktop"}> | null {
  return run?.kind === "desktop" && typeof run.runId === "string" && !!run.runId && run.desktopMode === mode ? run : null;
}
export function isLegacyDesktopContinue(value: string): boolean {
  return /^(继续|继续上次任务|continue|resume last task)$/i.test(value.trim());
}

/** A host selection or old explicit desktop ID makes any unresolved claimed dispatch non-replayable. */
export function hasRecoveryDispatchMarker(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const row = value as { resumeFromRunId?: unknown; recoveryDisposition?: unknown };
  return (typeof row.resumeFromRunId === "string" && !!row.resumeFromRunId)
    || (Object.hasOwn(row, "recoveryDisposition") && row.recoveryDisposition !== undefined);
}

/** Freeze the draft's attachment list before any asynchronous session or queue work. */
export function createQueueEntry(parsed: Parsed, attachments: ComposerAttachment[], id: string, requireDocumentRead: boolean, resumeFromRunId?: string) {
  return {
    id, rawContent: parsed.rawContent, visibleContent: parsed.visibleContent,
    attachments: attachments.map(item => ({ ...item })), requireDocumentRead,
    userSticker: parsed.userSticker,
    ...(resumeFromRunId ? { resumeFromRunId } : {}),
  };
}
