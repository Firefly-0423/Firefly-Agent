import type { IpcMainInvokeEvent, WebContents } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import type {
  TtsErrorResult,
  TtsSettingsSaveResult,
  TtsSettingsSnapshot,
  TtsSettingsUpdate,
} from "../../../shared/tts-types";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import type { TtsSettings } from "../../platform/settings/tts-settings";
import type { ChatTtsService } from "../chat/chat-tts-service";

export interface TtsSettingsIpcDeps {
  ipc: Pick<IpcScope, "handle">;
  getSettingsContents: () => WebContents | null | undefined;
  getTtsSettingsSnapshot: () => TtsSettingsSnapshot;
  saveTtsSettings: (update: TtsSettingsUpdate) => TtsSettings;
  toSnapshot: (settings: TtsSettings) => TtsSettingsSnapshot;
  service: ChatTtsService;
  broadcastChanged?: (snapshot: TtsSettingsSnapshot) => void;
}

const FORBIDDEN: TtsErrorResult = {
  ok: false,
  code: "tts_forbidden",
  message: "来源窗口不受信任",
};

export function registerTtsSettingsIpc(deps: TtsSettingsIpcDeps): { dispose(): void } {
  const owners = new Map<WebContents, () => void>();

  const ownerFor = (event: IpcMainInvokeEvent): WebContents | undefined => {
    const owner = deps.getSettingsContents();
    if (!owner || owner.isDestroyed() || event.sender !== owner || !event.senderFrame || event.senderFrame !== owner.mainFrame) {
      return undefined;
    }
    return owner;
  };

  const bind = (owner: WebContents): void => {
    if (owners.has(owner)) return;
    const cancel = (): void => deps.service.cancelOwner(owner.id);
    const navigate = (event: { isMainFrame: boolean }): void => {
      if (event.isMainFrame) cancel();
    };
    const destroyed = (): void => {
      cancel();
      owners.get(owner)?.();
    };
    owner.on("did-start-navigation", navigate);
    owner.on("render-process-gone", cancel);
    owner.on("destroyed", destroyed);
    owners.set(owner, () => {
      owner.removeListener("did-start-navigation", navigate);
      owner.removeListener("render-process-gone", cancel);
      owner.removeListener("destroyed", destroyed);
      owners.delete(owner);
    });
  };

  deps.ipc.handle(IPC.SETTINGS_TTS_GET, (event: IpcMainInvokeEvent): TtsSettingsSaveResult => {
    if (!ownerFor(event)) return FORBIDDEN;
    try {
      return { ok: true, settings: deps.getTtsSettingsSnapshot() };
    } catch {
      return { ok: false, code: "tts_credential_error", message: "读取语音合成设置失败" };
    }
  });

  deps.ipc.handle(IPC.SETTINGS_TTS_SAVE, (event: IpcMainInvokeEvent, update: unknown): TtsSettingsSaveResult => {
    const owner = ownerFor(event);
    if (!owner) return FORBIDDEN;
    try {
      const payload = (update && typeof update === "object" ? update : {}) as TtsSettingsUpdate;
      const saved = deps.saveTtsSettings(payload);
      if (!saved.enabled) {
        deps.service.cancelAll();
      }
      const snapshot = deps.toSnapshot(saved);
      deps.broadcastChanged?.(snapshot);
      return { ok: true, settings: snapshot };
    } catch {
      return { ok: false, code: "tts_credential_error", message: "保存语音合成设置失败，凭据加密不可用" };
    }
  });

  deps.ipc.handle(IPC.SETTINGS_TTS_PREVIEW, (event: IpcMainInvokeEvent, req: unknown) => {
    const owner = ownerFor(event);
    if (!owner) return FORBIDDEN;
    bind(owner);
    return deps.service.preview(owner.id, req);
  });

  deps.ipc.handle(IPC.SETTINGS_TTS_STOP, (event: IpcMainInvokeEvent, req: unknown) => {
    const owner = ownerFor(event);
    if (!owner) return FORBIDDEN;
    return deps.service.stop(owner.id, req);
  });

  return {
    dispose: () => {
      for (const unbind of owners.values()) {
        unbind();
      }
    },
  };
}
