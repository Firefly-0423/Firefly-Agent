import type { AnthropicNativeOptions } from "../../../shared/api-endpoint";

function controls() {
  return {
    options: document.getElementById("anthropic-native-options"),
    cache: document.querySelector<HTMLSelectElement>("#anthropic-cache-ttl"),
    edit: document.querySelector<HTMLSelectElement>("#anthropic-context-edit"),
  };
}

export function toggleAnthropicNativeDraft(provider: string, protocol: string): void {
  const { options } = controls();
  if (options) options.hidden = provider !== "Claude（Anthropic）" || protocol !== "anthropic";
}

export function loadAnthropicNativeDraft(provider: string, protocol: string, value?: AnthropicNativeOptions): void {
  toggleAnthropicNativeDraft(provider, protocol);
  const { cache, edit } = controls();
  if (cache) cache.value = value?.cacheSystemTtl === "1h" ? "1h" : "";
  if (edit) edit.value = value?.contextEdit ?? "";
}

export function readAnthropicNativeDraft(): AnthropicNativeOptions | undefined {
  const { options, cache, edit } = controls();
  if (!options || options.hidden) return undefined;
  const cacheSystemTtl = cache?.value === "1h" ? "1h" : undefined;
  const contextEdit = edit?.value === "clear_tool_uses" || edit?.value === "compact" ? edit.value : undefined;
  return cacheSystemTtl || contextEdit ? { cacheSystemTtl, contextEdit } : undefined;
}
