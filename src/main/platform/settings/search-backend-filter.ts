import type { ConversationMode } from "../../../shared/chat-types";
import type { ToolModeOverrides } from "../../../shared/mode-overrides";

export interface KeyValidationResult {
  diagnostics: { length: number; trimmed: boolean; hasNonAscii: boolean; hasControlChars: boolean };
  error?: string;
  normalized: string;
  valid: boolean;
}

export const BUILTIN_SEARCH_TOOL_ID = "web_search";
export const LEGACY_MINIMAX_SEARCH_ID = "minimax-web-search-web_search";
const MINIMAX_IMAGE_ID = "minimax-web-search-understand_image";
export type SearchBackend = "off" | "bocha" | "tavily" | "minimax" | "anySearch";

export function validateSearchApiKey(rawKey: string, label: string): KeyValidationResult {
  const lengthBefore = rawKey.length;
  const clean = rawKey.trim();
  const wasTrimmed = clean.length !== lengthBefore;
  const outsideAscii = /[^\x20-\x7E]/.test(clean);
  const control = /[\x00-\x1F\x7F]/.test(clean);
  const details = { length: clean.length, trimmed: wasTrimmed, hasNonAscii: outsideAscii, hasControlChars: control };
  let reason: string;
  if (clean.length === 0) reason = `${label}不能为空`;
  else if (control) reason = `${label}包含控制字符，请重新输入`;
  else if (outsideAscii) reason = `${label}包含非 ASCII 字符，请确认是否复制了多余内容`;
  else return { valid: true, normalized: clean, diagnostics: details };
  return { valid: false, normalized: "", error: reason, diagnostics: details };
}

export interface SearchModeSettings {
  publicWebQueryEnabled?: boolean;
  toolModeOverrides?: ToolModeOverrides;
}

export function isPublicQueryTool(id: string): boolean {
  return id === BUILTIN_SEARCH_TOOL_ID || id === "fetch_url";
}

export function publicQueryAllowed(toolId: string, mode: ConversationMode | undefined, settings: SearchModeSettings, foreground: boolean): boolean {
  if (!isPublicQueryTool(toolId) || !foreground || settings.publicWebQueryEnabled !== true ||
      (mode !== "chat" && mode !== "work" && mode !== "code")) return false;
  if (settings.toolModeOverrides?.[toolId]?.[mode] === false) return false;
  if (toolId === BUILTIN_SEARCH_TOOL_ID && settings.toolModeOverrides?.[LEGACY_MINIMAX_SEARCH_ID]?.[mode] === false) return false;
  return true;
}

export function filterToolsBySearchBackend<T extends { id: string }>(
  tools: T[], activeBackend: SearchBackend, mode?: ConversationMode,
  settings: SearchModeSettings = {}, foreground = false,
): T[] {
  return tools.filter(({ id }) => {
    if (id === LEGACY_MINIMAX_SEARCH_ID || id === "weather" || id === "plan_trip") return false;
    if (isPublicQueryTool(id)) return publicQueryAllowed(id, mode, settings, foreground);
    return id !== MINIMAX_IMAGE_ID || activeBackend === "minimax";
  });
}
