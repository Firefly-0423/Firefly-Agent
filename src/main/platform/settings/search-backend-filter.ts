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
  chatToolsEnabled?: boolean;
  toolModeOverrides?: ToolModeOverrides;
}

export function searchAllowedForMode(backend: string, mode: ConversationMode | undefined, settings: SearchModeSettings): boolean {
  if ((mode !== "chat" && mode !== "work" && mode !== "code") || !["bocha", "tavily", "anySearch", "minimax"].includes(backend)) return false;
  const generic = settings.toolModeOverrides?.[BUILTIN_SEARCH_TOOL_ID]?.[mode];
  const mini = settings.toolModeOverrides?.[LEGACY_MINIMAX_SEARCH_ID]?.[mode];
  // The old Chat opt-ins belonged to different providers, not to interchangeable tool names.
  const choice = backend === "minimax" ? mini ?? (mode === "chat" ? undefined : generic) : generic;
  return mode === "chat" ? settings.chatToolsEnabled === true && choice === true : choice !== false;
}

export function effectiveSearchOverrides(backend: SearchBackend, mode: ConversationMode, settings: SearchModeSettings): ToolModeOverrides | undefined {
  if (backend !== "minimax") return settings.toolModeOverrides;
  return { ...settings.toolModeOverrides, [BUILTIN_SEARCH_TOOL_ID]: {
    ...settings.toolModeOverrides?.[BUILTIN_SEARCH_TOOL_ID], [mode]: searchAllowedForMode(backend, mode, settings),
  } };
}

export function shouldExposeSearchTool(toolId: string, activeBackend: SearchBackend): boolean {
  if (toolId === BUILTIN_SEARCH_TOOL_ID) {
    return ["bocha", "tavily", "anySearch", "minimax"].includes(activeBackend);
  }
  if (toolId === LEGACY_MINIMAX_SEARCH_ID) return false;
  return toolId !== MINIMAX_IMAGE_ID || activeBackend === "minimax";
}

export function filterToolsBySearchBackend<T extends { id: string }>(tools: T[], activeBackend: SearchBackend): T[] {
  return tools.filter(({ id }) => shouldExposeSearchTool(id, activeBackend));
}
