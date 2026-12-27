import type { ConversationMode } from "../../../shared/chat-types";
import { buildModePrompt } from "./mode-prompt-profile";
import { isExternalDefinition } from "../../tooling/registry/disclosure-catalog";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";

export function buildSystemPrompt(promptName: string): string {
  let selected: ConversationMode = "work";
  if (promptName.startsWith("chat") || promptName.startsWith("talk")) selected = "chat";
  return buildModePrompt(selected);
}

export function buildToolSystemPrompt(mode: ConversationMode, enabledTools: ReadonlyArray<ToolDefinition>): string {
  // Descriptions and schemas already live in tools[]. Preserve only host-specific metadata.
  const entries = enabledTools.filter(tool => !isExternalDefinition(tool))
    .sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(tool => {
      const hint = tool.catalogHint?.trim();
      const uniqueHint = hint && !tool.description?.includes(hint) ? "；" + hint : "";
      return "- " + tool.id + "（风险：" + (tool.risk ?? "safe") + "）" + uniqueHint;
    });
  return entries.length ? ["## 当前工具补充信息（权限由宿主校验）", ...entries].join("\n") : "";
}

export function buildSoulSystemBasePrompt(promptName: string): string {
  const base = buildSystemPrompt(promptName);
  return base;
}
