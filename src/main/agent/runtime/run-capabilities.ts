import { desktopToolId } from "./desktop-control-owner";
import { registeredDesktopControl } from "./desktop-control-tool";
import type { ConversationMode } from "../../../shared/chat-types";
import type { SkillEntry, SkillMode, SkillModeOverrides } from "../../knowledge/skills/types";
import type { ToolDefinition, ToolModeOverrides } from "../../tooling/registry/tool-registry";
import { isPublicQueryTool, filterToolsBySearchBackend, type SearchBackend } from "../../platform/settings/search-backend-filter";

export interface RunCapabilities {
  skillIds: ReadonlySet<string>;
  skills: readonly SkillEntry[];
  toolIds: ReadonlySet<string>;
  tools: readonly ToolDefinition[];
  mode: ConversationMode;
}
export interface ResolveRunCapabilitiesInput {
  skillRegistry: { getEnabledForMode(mode: SkillMode, overrides?: SkillModeOverrides): SkillEntry[] };
  toolRegistry: { getEnabledToolsForMode(mode: ConversationMode, overrides?: ToolModeOverrides): ToolDefinition[] };
  chatToolsEnabled?: boolean;
  skillModeOverrides?: SkillModeOverrides;
  toolModeOverrides?: ToolModeOverrides;
  activeSearchBackend: SearchBackend;
  publicWebQueryEnabled?: boolean;
  foregroundPublicQuery?: boolean;
  mode: ConversationMode;
}

export function resolveRunCapabilities(input: ResolveRunCapabilitiesInput): RunCapabilities {
  if (input.mode !== "chat" && input.mode !== "work" && input.mode !== "code") {
    throw new Error("INVALID_CONVERSATION_MODE");
  }
  const effectiveOverrides = input.toolModeOverrides;
  let enabled: ToolDefinition[];
  let selectedSkills: SkillEntry[];
  if (input.mode === "chat") {
    enabled = input.toolRegistry.getEnabledToolsForMode("chat", effectiveOverrides)
      .filter((entry) => (entry.chatBuiltin === true || isPublicQueryTool(entry.id)) && !entry.pluginMeta
        && (entry.id !== desktopToolId || registeredDesktopControl(entry)?.owner.selectedMode() === "foreground"));
    if (input.chatToolsEnabled) {
      const opted = input.toolRegistry.getEnabledToolsForMode("chat", effectiveOverrides)
        .filter((entry) => !entry.pluginMeta && entry.id !== desktopToolId && effectiveOverrides?.[entry.id]?.chat === true);
      enabled = [...enabled];
      for (const entry of opted) {
        if (!enabled.some((present) => present.id === entry.id)) enabled.push(entry);
      }
    }
    const filtered = filterToolsBySearchBackend(enabled, input.activeSearchBackend, input.mode, input, input.foregroundPublicQuery === true);
    return { mode: input.mode, tools: filtered, toolIds: new Set(filtered.map((entry) => entry.id)), skills: [], skillIds: new Set() };
  }
  enabled = input.toolRegistry.getEnabledToolsForMode(input.mode, effectiveOverrides);
  const filtered = filterToolsBySearchBackend(enabled, input.activeSearchBackend, input.mode, input, input.foregroundPublicQuery === true);
  selectedSkills = input.skillRegistry.getEnabledForMode(input.mode, input.skillModeOverrides);
  return { mode: input.mode, tools: filtered, toolIds: new Set(filtered.map((entry) => entry.id)), skills: selectedSkills, skillIds: new Set(selectedSkills.map((entry) => entry.id)) };
}
