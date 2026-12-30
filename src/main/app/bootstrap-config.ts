import type { BrowserWindow } from "electron";
import { IPC } from "../../shared/ipc-channels";
import type { GeneralSettings } from "../platform/settings/general-settings";
import { loadModelSettings } from "../model/config/model-settings";
import { loadUserProfile } from "../base/storage/settings-store";
import { setPublicQueryConfig, configureMiniMaxCodingPlan, setUserTimezoneConfig } from "../agent/tools/built-in-tools";
import { setEmailConfig } from "../agent/tools/email-tools";
import { resolveVendorRuntimeSettings, setVendorRuntimeSettingsGetter } from "../model/providers/runtime-settings";
import { setChoiceCardSender, setChoiceDismissSender } from "../platform/interaction/user-choice";
import { setAsrConfig } from "../platform/speech/asr/asr-config";
import { setTunFakeIpCompatGetter } from "../platform/security/egress-tun-compat";
import { reactChatWindow } from "../platform/windows/window-state";

export type BootstrapConfigContext = { loadGeneralSettings: () => GeneralSettings };

function getReactChatWindow(): BrowserWindow | null {
  return reactChatWindow && !reactChatWindow.isDestroyed() ? reactChatWindow : null;
}
function sendChatCustomEvent(eventName: string, card: unknown, run?: { runId?: string }): void {
  const chat = getReactChatWindow();
  if (chat) chat.webContents.send(IPC.AGUI_EVENT, {
    type: "CUSTOM", name: eventName, value: card, ...(run?.runId ? { runId: run.runId } : {}),
  });
}

export function bootstrapConfigGetters(environment: BootstrapConfigContext): void {
  const { loadGeneralSettings: readSettings } = environment;
  const setting = <K extends keyof GeneralSettings>(key: K): (() => GeneralSettings[K]) => () => readSettings()[key];

  setVendorRuntimeSettingsGetter(() => resolveVendorRuntimeSettings(loadModelSettings()));
  setUserTimezoneConfig(() => loadUserProfile().timezone);
  setChoiceCardSender((choice) => sendChatCustomEvent("firefly.choice", choice));
  setChoiceDismissSender((settled) => sendChatCustomEvent("firefly.choice.dismiss", settled));
  setPublicQueryConfig(readSettings);
  configureMiniMaxCodingPlan(() => readSettings().searchEngine === "minimax", setting("searchMinimaxKey"));
  setEmailConfig(
    setting("emailEnabled"), setting("emailSmtpHost"), setting("emailSmtpPort"), setting("emailSmtpSecure"),
    setting("emailSmtpUser"), setting("emailSmtpPass"), setting("emailFromName"),
  );
  setAsrConfig(() => {
    const preferences = readSettings();
    // Legacy provider labels and credentials remain stored, but live ASR is always local.
    return preferences.asrEngine === "off" ? null : { engine: "local", language: preferences.asrLanguage };
  });
  setTunFakeIpCompatGetter(setting("tunFakeIpCompatEnabled"));
}
