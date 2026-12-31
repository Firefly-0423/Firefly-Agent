import type { ConversationMode } from "../../../../../shared/chat-types";
import type { InterruptedRunSummary } from "../../../../../shared/run-recovery";
import type { ComposerAttachment } from "../components/ChatComposer";

type Parsed = { rawContent: string; visibleContent: string; userSticker?: string };

/** Display metadata is never an authorization. The Main resume gate revalidates the chosen run. */
export function recoveryForMode(run: InterruptedRunSummary | null | undefined, mode: ConversationMode): InterruptedRunSummary | null {
  if (!run || typeof run.runId !== "string" || !run.runId) return null;
  if (run.kind === "desktop") return run.desktopMode === mode ? run : null;
  return run.kind === "work_code" && mode !== "chat" && run.mode === mode ? run : null;
}
export function isExplicitContinue(value: string): boolean {
  return /^(继续|继续上次任务|继续此任务|continue|resume last task|continue this task)$/i.test(value.trim());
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
