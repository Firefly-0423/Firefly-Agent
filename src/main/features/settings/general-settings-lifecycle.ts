import { app, nativeImage, type Tray } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import { broadcastToAllWindows } from "../../platform/windows/broadcast";
import type { WindowManager } from "../../platform/windows/window-manager";
import { setGetCurrentAppIconPath } from "../../platform/windows/window-state";
import { normalizeChatDisplay } from "../../../shared/chat-appearance";
import { updateLocaleContext } from "../../base/identity/locale-context";
import { validateSearchApiKey } from "../../platform/settings/search-backend-filter";
import { getAppIconPath } from "../../platform/windows/app-icon";
import { loadTrayIcon } from "../../platform/windows/tray-icon";
import { syncBuiltInToolToggles } from "../../agent/tools/tool-registration";
import { loadModelSettings, getPublicModelConfig } from "../../model/config/model-settings";
import type { GeneralSettings } from "../../platform/settings/general-settings";
import type { UiIcon } from "../../../shared/ui-icon";
import { syncLaunchAtLogin } from "../../platform/settings/launch-at-login";
import { logger, LogTag } from "../../base/logging/logger";

export interface GeneralSettingsLifecycleDependencies {
  get windowManager(): WindowManager | null;
  get tray(): Tray | null;
  get screenshotService(): { replaceHotkey: (hotkey: string) => { ok: boolean } | null } | null;
  get proactiveLifecycle(): { getProactiveChatService: () => { invalidate: () => void } | null };
  broadcastToAuxWindows(channel: string, payload: unknown): void;
}

type Deps = GeneralSettingsLifecycleDependencies;

/** 对象类设置用 JSON 形态比较是否变化。 */
const jsonChanged = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);

/** 启动时（无 before）整体应用窗口类设置；保存时仅处理发生变化的项。 */
export function applyGeneralSettings(settings: GeneralSettings, deps: Deps, before?: GeneralSettings): void {
  const moved = (read: (s: GeneralSettings) => unknown): boolean => !before || read(before) !== read(settings);

  if (moved((s) => s.petAlwaysOnTop)) {
    deps.windowManager?.setPetWindowAlwaysOnTop(settings.petAlwaysOnTop);
  }
  if (moved((s) => s.petVisible)) {
    const manager = deps.windowManager;
    if (settings.petVisible) {
      manager?.showPetWindow();
    } else {
      manager?.hidePetWindow();
    }
  }
  if (moved((s) => s.launchAtLogin)) {
    syncLaunchAtLogin(settings.launchAtLogin, app);
  }
  if (moved((s) => s.petZoom)) {
    deps.windowManager?.applyPetWindowZoom(settings.petZoom);
  }
}

/** 切换应用图标。图标文件加载失败时仅告警，保留当前图标。 */
export function applyUiIcon(iconSetting: UiIcon, deps: Deps): void {
  const image = nativeImage.createFromPath(getAppIconPath(iconSetting));
  if (image.isEmpty()) {
    console.warn("[Firefly] failed to load selected app icon:", iconSetting);
    return;
  }
  deps.tray?.setImage(loadTrayIcon());
  deps.windowManager?.setIconForAllWindows(image);
}

/** Compatibility result for Settings; both built-in tools now read the protected key on demand. */
export async function syncVolcanoSearchMcp(settings: GeneralSettings): Promise<{ mcpSyncResult: string }> {
  if (settings.searchEngine !== "minimax") return { mcpSyncResult: "no_change" };
  const result = validateSearchApiKey(settings.searchMinimaxKey, "MiniMax API Key");
  return { mcpSyncResult: result.valid ? "host_ready" : `key_invalid: ${result.error}` };
}

/** 把当前公开的模型配置推送给辅助窗口。 */
export function broadcastModelConfigChanged(broadcastToAuxWindows: (channel: string, payload: unknown) => void, settings = loadModelSettings()): void {
  broadcastToAuxWindows(IPC.MODEL_CONFIG_CHANGED, getPublicModelConfig(settings));
}

// ---- 保存后的各项反应，按既定顺序在 handleGeneralSettingsChanged 中调用 ----

function reactToLocale(before: GeneralSettings, after: GeneralSettings): void {
  if (before.language === after.language && before.asrLanguage === after.asrLanguage) { return; }
  updateLocaleContext({ uiLocale: after.language, dateLocale: after.language, asrLanguage: after.asrLanguage });
}

function reactToThemeAndAppearance(before: GeneralSettings, after: GeneralSettings, deps: Deps): void {
  const broadcast = (channel: string, payload: unknown) => deps.windowManager?.broadcast(channel, payload);
  if (jsonChanged(before.uiColors, after.uiColors)) { broadcast(IPC.UI_COLORS_CHANGED, after.uiColors); }
  if (before.uiTheme !== after.uiTheme) { broadcast(IPC.UI_THEME_CHANGED, after.uiTheme); }
  if (jsonChanged(before.uiFont, after.uiFont)) { broadcast(IPC.UI_FONT_CHANGED, after.uiFont); }

  const oldLook = normalizeChatDisplay(before);
  const newLook = normalizeChatDisplay(after);
  if (jsonChanged(oldLook, newLook)) { broadcastToAllWindows(IPC.CHAT_TYPOGRAPHY_CHANGED, newLook); }
}

function reactToHotkey(before: GeneralSettings, after: GeneralSettings, deps: Deps): void {
  if (before.screenshotHotkey === after.screenshotHotkey) { return; }
  const outcome = deps.screenshotService?.replaceHotkey(after.screenshotHotkey);
  if (outcome && !outcome.ok) {
    console.warn("[Firefly] 截图热键注册失败，可能被其他应用占用:", after.screenshotHotkey);
  }
}

function reactToProactive(before: GeneralSettings, after: GeneralSettings, deps: Deps): void {
  const changed = before.proactiveChatMode !== after.proactiveChatMode || before.proactiveDeliveryTarget !== after.proactiveDeliveryTarget;
  if (changed) { deps.proactiveLifecycle.getProactiveChatService()?.invalidate(); }
}

/**
 * 保存通用设置之后的副作用调度，执行顺序固定：
 * 窗口 -> 工具开关 -> 语言 -> 颜色/主题/字体 -> 外观广播 -> 图标 -> 截图热键 -> 主动消息 -> 搜索 MCP。
 */
export function handleGeneralSettingsChanged(before: GeneralSettings, after: GeneralSettings, deps: Deps): void {
  const steps: Array<() => void> = [
    () => applyGeneralSettings(after, deps, before),
    () => syncBuiltInToolToggles(after),
    () => reactToLocale(before, after),
    () => reactToThemeAndAppearance(before, after, deps),
    () => { if (before.uiIcon !== after.uiIcon) { applyUiIcon(after.uiIcon, deps); } },
    () => reactToHotkey(before, after, deps),
    () => reactToProactive(before, after, deps),
    () => setGetCurrentAppIconPath(() => getAppIconPath(after.uiIcon)),
    () => { void syncVolcanoSearchMcp(after); },
  ];
  steps.forEach((step) => step());
}
