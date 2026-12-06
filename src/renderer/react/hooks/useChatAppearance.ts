import { useEffect, useState } from "react";
import { DEFAULT_CHAT_APPEARANCE, normalizeChatAppearance, type ChatDisplaySettings } from "../../../shared/chat-appearance";
import { applyAppearancePrefs } from "../../ui/appearance-prefs";

/** Writes the appearance settings to the root CSS variables and returns the normalized UI font size. */
export function applyChatAppearance(input: unknown): number {
  const normalized = normalizeChatAppearance(input);
  const rootStyle = document.documentElement.style;
  const properties = [
    ["--ff-chat-line-height", String(normalized.chatLineHeight)],
    ["--ff-chat-para-spacing", normalized.chatParaSpacing + "em"],
    ["--ff-ui-font-size", normalized.uiFontSize + "px"],
    ["--ff-chat-font-size", normalized.chatFontSize + "px"],
    ["--ff-code-font-size", normalized.codeFontSize + "px"],
  ];
  for (const [property, value] of properties) rootStyle.setProperty(property, value);
  applyAppearancePrefs(input);
  return normalized.uiFontSize;
}

/** Applies the saved appearance and follows changes; returns the UI font size (界面字号) for components that need it as a number. */
export function useChatAppearance(): number {
  const [uiFontSize, setUiFontSize] = useState(DEFAULT_CHAT_APPEARANCE.uiFontSize);
  useEffect(() => {
    const bridge = window.fireflyAppearance;
    if (!bridge) return;
    let closed = false;
    let changed = false;
    const stop = bridge.onChanged((update: ChatDisplaySettings) => {
      if (closed) return;
      changed = true;
      setUiFontSize(applyChatAppearance(update));
    });
    void bridge.get().then((initial) => {
      if (!closed && !changed) setUiFontSize(applyChatAppearance(initial));
    }).catch((failure: unknown) => {
      console.warn("[ChatAppearance] Failed to load settings:", failure);
    });
    return () => { closed = true; stop(); };
  }, []);
  return uiFontSize;
}
