import type { ConversationMode } from "../../../shared/chat-types";
import { loadFirstPartyPromptFile, requirePromptContent } from "../../base/prompts/prompt-loader";

export type PromptLoader = (filename: string) => string;

const MODE_FILES: Record<ConversationMode, readonly string[]> = {
  chat: ["soul.md", "chat_system.md", "chat_identity.md", "canon_quotes_lite.md"],
  work: ["soul.md", "work_system.md", "work_identity.md", "workflow-support/work-hygiene.md"],
  code: ["soul.md", "code_system.md", "code_identity.md"],
};

export function buildModePrompt(mode: ConversationMode, load: PromptLoader = loadFirstPartyPromptFile): string {
  if (mode !== "chat" && mode !== "work" && mode !== "code") throw new Error("INVALID_CONVERSATION_MODE");
  return MODE_FILES[mode].map(filename => {
    const content = load(filename);
    return filename === "soul.md" || filename === mode + "_system.md" || filename === "workflow-support/work-hygiene.md"
      ? requirePromptContent(filename, content) : content;
  }).filter(Boolean).join("\n\n---\n\n");
}
