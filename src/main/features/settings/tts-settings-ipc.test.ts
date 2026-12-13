import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import type { TtsAudioCache } from "../../platform/speech/tts/tts-cache";
import type { ChatTtsService } from "../chat/chat-tts-service";
import { registerTtsSettingsIpc } from "./tts-settings-ipc";

function makeWebContents(id: number): WebContents & EventEmitter {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id,
    isDestroyed: () => false,
    mainFrame: { id: `main-${id}` },
  }) as unknown as WebContents & EventEmitter;
}

describe("registerTtsSettingsIpc", () => {
  it("rejects callers that are not the settings window mainFrame", async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipc: Pick<IpcScope, "handle"> = {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
        return () => {};
      },
    };
    const settingsOwner = makeWebContents(20);
    const chatWindow = makeWebContents(10);
    const getTtsSettingsSnapshot = vi.fn();
    const saveTtsSettings = vi.fn();
    const service = { preview: vi.fn(), stop: vi.fn(), cancelOwner: vi.fn(), cancelAll: vi.fn() } as unknown as ChatTtsService;

    registerTtsSettingsIpc({
      ipc,
      getSettingsContents: () => settingsOwner,
      getTtsSettingsSnapshot,
      saveTtsSettings,
      toSnapshot: vi.fn(),
      service,
    });

    expect(
      await handlers.get(IPC.SETTINGS_TTS_GET)!({ sender: chatWindow, senderFrame: chatWindow.mainFrame } as unknown as IpcMainInvokeEvent),
    ).toMatchObject({ ok: false, code: "tts_forbidden" });

    expect(
      await handlers.get(IPC.SETTINGS_TTS_SAVE)!({ sender: settingsOwner, senderFrame: { id: "sub" } } as unknown as IpcMainInvokeEvent, {}),
    ).toMatchObject({ ok: false, code: "tts_forbidden" });

    expect(getTtsSettingsSnapshot).not.toHaveBeenCalled();
    expect(saveTtsSettings).not.toHaveBeenCalled();
  });

  it("cancels active chat playback when master toggle is saved as disabled", async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipc: Pick<IpcScope, "handle"> = {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
        return () => {};
      },
    };
    const settingsOwner = makeWebContents(20);
    const service = { preview: vi.fn(), stop: vi.fn(), cancelOwner: vi.fn(), cancelAll: vi.fn() } as unknown as ChatTtsService;
    const broadcastChanged = vi.fn();

    registerTtsSettingsIpc({
      ipc,
      getSettingsContents: () => settingsOwner,
      getTtsSettingsSnapshot: vi.fn(),
      saveTtsSettings: () => ({
        enabled: false,
        engine: "mossland",
        modes: { chat: "manual", work: "off", code: "off" },
        mossland: { apiKey: "sk-1", voiceId: "v1", model: "moss-tts-1.5-flash", format: "mp3" },
        minimax: { apiKey: "", voiceId: "", model: "speech-2.8-turbo", format: "mp3", region: "cn" },
      }),
      toSnapshot: (s) => ({
        enabled: s.enabled,
        engine: s.engine,
        modes: s.modes,
        mossland: { voiceId: s.mossland.voiceId, model: s.mossland.model, format: s.mossland.format, hasKey: true, maskedKey: "********" },
        minimax: { voiceId: s.minimax.voiceId, model: s.minimax.model, format: s.minimax.format, region: s.minimax.region, hasKey: false, maskedKey: "" },
      }),
      service,
      broadcastChanged,
    });

    const result = await handlers.get(IPC.SETTINGS_TTS_SAVE)!(
      { sender: settingsOwner, senderFrame: settingsOwner.mainFrame } as unknown as IpcMainInvokeEvent,
      { enabled: false },
    );

    expect(result).toMatchObject({ ok: true, settings: { enabled: false } });
    expect(service.cancelAll).toHaveBeenCalledTimes(1);
    expect(broadcastChanged).toHaveBeenCalledTimes(1);
  });

  it("validates sender and returns stats/clear shapes for TTS cache IPCs", async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipc: Pick<IpcScope, "handle"> = {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
        return () => {};
      },
    };
    const settingsOwner = makeWebContents(20);
    const chatWindow = makeWebContents(10);
    const service = { preview: vi.fn(), stop: vi.fn(), cancelOwner: vi.fn(), cancelAll: vi.fn() } as unknown as ChatTtsService;
    const cache = {
      getStats: vi.fn(() => ({ totalBytes: 2048, entryCount: 3 })),
      clear: vi.fn(() => ({ freedBytes: 2048, removedEntries: 3 })),
    } as unknown as TtsAudioCache;

    registerTtsSettingsIpc({
      ipc,
      getSettingsContents: () => settingsOwner,
      getTtsSettingsSnapshot: vi.fn(),
      saveTtsSettings: vi.fn(),
      toSnapshot: vi.fn(),
      service,
      cache,
    });

    // Unauthorized caller rejected
    expect(
      await handlers.get(IPC.SETTINGS_TTS_CACHE_STATS)!({ sender: chatWindow, senderFrame: chatWindow.mainFrame } as unknown as IpcMainInvokeEvent),
    ).toMatchObject({ ok: false, code: "tts_forbidden" });
    expect(
      await handlers.get(IPC.SETTINGS_TTS_CACHE_CLEAR)!({ sender: settingsOwner, senderFrame: { id: "sub" } } as unknown as IpcMainInvokeEvent),
    ).toMatchObject({ ok: false, code: "tts_forbidden" });

    // Authorized caller gets stats and clear shapes
    const statsResult = await handlers.get(IPC.SETTINGS_TTS_CACHE_STATS)!(
      { sender: settingsOwner, senderFrame: settingsOwner.mainFrame } as unknown as IpcMainInvokeEvent,
    );
    expect(statsResult).toEqual({ ok: true, totalBytes: 2048, entryCount: 3 });

    const clearResult = await handlers.get(IPC.SETTINGS_TTS_CACHE_CLEAR)!(
      { sender: settingsOwner, senderFrame: settingsOwner.mainFrame } as unknown as IpcMainInvokeEvent,
    );
    expect(clearResult).toEqual({ ok: true, freedBytes: 2048, removedEntries: 3 });
  });
});
