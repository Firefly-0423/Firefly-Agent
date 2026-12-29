import type { ConversationMode } from "./chat-types";

/** 按工具 id 记录的逐模式启用覆盖。 */
export type ToolModeOverrides = Record<string, Partial<Record<ConversationMode, boolean>>>;
