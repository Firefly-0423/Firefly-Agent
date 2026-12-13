// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TtsSettingsSnapshot } from "../../shared/tts-types";
import { bindTtsSettings, type TtsSettingsBridge } from "./tts-settings";

const html = fs.readFileSync(path.resolve("src/renderer/settings/index.html"), "utf8");

function makeSnapshot(overrides?: Partial<TtsSettingsSnapshot>): TtsSettingsSnapshot {
  return {
    enabled: false,
    engine: "mossland",
    granularity: "sentence",
    modes: { chat: "manual", work: "off", code: "off" },
    mossland: {
      voiceId: "voice-1",
      model: "moss-tts-1.5-flash",
      format: "mp3",
      hasKey: true,
      maskedKey: "********",
    },
    minimax: {
      voiceId: "mini-voice-1",
      model: "speech-2.8-turbo",
      format: "mp3",
      region: "cn",
      hasKey: false,
      maskedKey: "",
    },
    ...overrides,
  };
}

describe("bindTtsSettings", () => {
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const audioInstances: Array<{ play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; paused: boolean; triggerEnded: () => void }> = [];

  beforeEach(() => {
    document.body.innerHTML = html;
    createdUrls.length = 0;
    revokedUrls.length = 0;
    audioInstances.length = 0;

    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => {
        const url = `blob:tts-${createdUrls.length + 1}`;
        createdUrls.push(url);
        return url;
      }),
      revokeObjectURL: vi.fn((url: string) => {
        revokedUrls.push(url);
      }),
    });

    vi.stubGlobal(
      "Audio",
      class MockAudio {
        paused = true;
        private readonly listeners = new Map<string, Array<() => void>>();
        play = vi.fn(async () => {
          this.paused = false;
        });
        pause = vi.fn(() => {
          this.paused = true;
        });
        removeAttribute = vi.fn();
        load = vi.fn();
        addEventListener(type: string, cb: () => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(cb);
          this.listeners.set(type, list);
        }
        triggerEnded = () => {
          for (const cb of this.listeners.get("ended") ?? []) cb();
        };
        constructor() {
          audioInstances.push(this);
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads masked key without populating raw key and saves updated settings", async () => {
    const getTtsSettings = vi.fn(async () => ({ ok: true as const, settings: makeSnapshot() }));
    const saveTtsSettings = vi.fn(async () => ({
      ok: true as const,
      settings: makeSnapshot({ enabled: true }),
    }));
    const api: TtsSettingsBridge = {
      getTtsSettings,
      saveTtsSettings,
      previewTts: vi.fn(),
      stopTtsPreview: vi.fn(),
    };

    const controller = bindTtsSettings(document, api);
    await vi.waitFor(() => expect(getTtsSettings).toHaveBeenCalledTimes(1));

    const form = document.querySelector<HTMLFormElement>("#tts-settings-form")!;
    const keyInput = form.elements.namedItem("ttsMosslandKey") as HTMLInputElement;
    const enabledInput = form.elements.namedItem("ttsEnabled") as HTMLInputElement;
    const workSelect = form.elements.namedItem("ttsModeWork") as HTMLSelectElement;

    expect(keyInput.value).toBe("");
    expect(keyInput.placeholder).toContain("********");
    expect(enabledInput.checked).toBe(false);

    enabledInput.checked = true;
    workSelect.value = "manual";
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => expect(saveTtsSettings).toHaveBeenCalledTimes(1));
    expect(saveTtsSettings).toHaveBeenCalledWith({
      enabled: true,
      engine: "mossland",
      granularity: "sentence",
      modes: { chat: "manual", work: "manual", code: "off" },
      mossland: {
        voiceId: "voice-1",
        model: "moss-tts-1.5-flash",
        format: "mp3",
      },
      minimax: {
        voiceId: "mini-voice-1",
        model: "speech-2.8-turbo",
        format: "mp3",
        region: "cn",
      },
    });
    controller.dispose();
  });

  it("allows preview when master toggle is OFF and cleans up Blob URL on completion", async () => {
    const previewTts = vi.fn(async () => ({
      ok: true as const,
      playbackId: "pb-prev-1",
      generation: 1,
      format: "mp3" as const,
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
    }));
    const api: TtsSettingsBridge = {
      getTtsSettings: async () => ({ ok: true, settings: makeSnapshot({ enabled: false }) }),
      saveTtsSettings: vi.fn(),
      previewTts,
      stopTtsPreview: vi.fn(async () => ({ ok: true })),
    };

    const controller = bindTtsSettings(document, api);
    await vi.waitFor(() => expect((document.querySelector("#tts-settings-form [type='submit']") as HTMLButtonElement).disabled).toBe(false));

    const previewBtn = document.querySelector<HTMLButtonElement>("#tts-preview-btn")!;
    previewBtn.click();

    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    expect(previewTts).toHaveBeenCalledTimes(1);
    expect(createdUrls).toEqual(["blob:tts-1"]);
    expect(audioInstances[0].play).toHaveBeenCalledTimes(1);

    audioInstances[0].triggerEnded();
    expect(revokedUrls).toEqual(["blob:tts-1"]);
    expect(previewBtn.textContent).toBe("试听");
    controller.dispose();
  });

  it("drops late preview audio when stopped before synthesis resolves", async () => {
    let resolvePreview!: (val: unknown) => void;
    const previewTts = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePreview = resolve;
        }),
    );
    const stopTtsPreview = vi.fn(async () => ({ ok: true }));
    const api: TtsSettingsBridge = {
      getTtsSettings: async () => ({ ok: true, settings: makeSnapshot({ enabled: false }) }),
      saveTtsSettings: vi.fn(),
      previewTts: previewTts as TtsSettingsBridge["previewTts"],
      stopTtsPreview,
    };

    const controller = bindTtsSettings(document, api);
    await vi.waitFor(() => expect((document.querySelector("#tts-settings-form [type='submit']") as HTMLButtonElement).disabled).toBe(false));

    const previewBtn = document.querySelector<HTMLButtonElement>("#tts-preview-btn")!;
    previewBtn.click();
    expect(previewBtn.textContent).toBe("停止试听");

    // Stop while synthesis is still in flight: main is asked to cancel it even without a playbackId
    previewBtn.click();
    expect(previewBtn.textContent).toBe("试听");
    expect(stopTtsPreview.mock.calls).toStrictEqual([[{}]]);

    // Late audio arrives -> must be dropped
    resolvePreview({
      ok: true,
      playbackId: "pb-late",
      generation: 1,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(createdUrls).toEqual([]);
    expect(audioInstances).toHaveLength(0);
    controller.dispose();
    expect(stopTtsPreview).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "pre-empted by chat reading", event: { type: "preempted" as const, playbackId: "pb-1", reason: "preempted" } },
    { name: "stopped when TTS is switched off", event: { type: "stopped" as const, playbackId: "pb-1", reason: "cancelled" } },
  ])("stops the playing preview when main reports it was $name", async ({ event }) => {
    let emit!: (event: { type: "stopped" | "preempted"; playbackId?: string; reason?: string }) => void;
    const unsubscribe = vi.fn();
    const stopTtsPreview = vi.fn(async () => ({ ok: true }));
    const api: TtsSettingsBridge = {
      getTtsSettings: async () => ({ ok: true, settings: makeSnapshot({ enabled: true }) }),
      saveTtsSettings: vi.fn(),
      previewTts: vi.fn(async () => ({
        ok: true, playbackId: "pb-1", generation: 1, format: "mp3", mimeType: "audio/mpeg",
        audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
      })) as TtsSettingsBridge["previewTts"],
      stopTtsPreview,
      onTtsPlaybackEvent: (receive) => { emit = receive; return unsubscribe; },
    };

    const controller = bindTtsSettings(document, api);
    await vi.waitFor(() => expect((document.querySelector("#tts-settings-form [type='submit']") as HTMLButtonElement).disabled).toBe(false));
    const previewBtn = document.querySelector<HTMLButtonElement>("#tts-preview-btn")!;
    previewBtn.click();
    await vi.waitFor(() => expect(audioInstances[0]?.paused).toBe(false));

    emit({ type: event.type, playbackId: "pb-other" });
    expect(audioInstances[0].paused).toBe(false);

    emit(event);
    expect(audioInstances[0].paused).toBe(true);
    expect(previewBtn.textContent).toBe("试听");
    // Main already stopped it, so the window does not send its own stop.
    expect(stopTtsPreview).not.toHaveBeenCalled();

    controller.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("switches visible engine fieldset, preserves Mossland config, and previews with MiniMax", async () => {
    const saveTtsSettings = vi.fn(async () => ({
      ok: true as const,
      settings: makeSnapshot({
        engine: "minimax",
        minimax: {
          voiceId: "mini-voice-2",
          model: "speech-2.8-hd",
          format: "mp3",
          region: "cn",
          hasKey: true,
          maskedKey: "********",
        },
      }),
    }));
    const previewTts = vi.fn(async () => ({
      ok: true as const,
      playbackId: "pb-mini-1",
      generation: 1,
      format: "mp3" as const,
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
    }));

    const controller = bindTtsSettings(document, {
      getTtsSettings: async () => ({ ok: true, settings: makeSnapshot() }),
      saveTtsSettings,
      previewTts,
      stopTtsPreview: vi.fn(async () => ({ ok: true })),
    });

    await vi.waitFor(() =>
      expect((document.querySelector("#tts-settings-form [type='submit']") as HTMLButtonElement).disabled).toBe(false),
    );

    const form = document.querySelector<HTMLFormElement>("#tts-settings-form")!;
    const engineSelect = form.elements.namedItem("ttsEngine") as HTMLSelectElement;
    const mosslandFieldset = form.querySelector<HTMLFieldSetElement>('fieldset[data-tts-engine="mossland"]')!;
    const minimaxFieldset = form.querySelector<HTMLFieldSetElement>('fieldset[data-tts-engine="minimax"]')!;
    const minimaxVoiceInput = form.elements.namedItem("ttsMinimaxVoiceId") as HTMLInputElement;
    const minimaxModelSelect = form.elements.namedItem("ttsMinimaxModel") as HTMLSelectElement;

    expect(mosslandFieldset.hidden).toBe(false);
    expect(minimaxFieldset.hidden).toBe(true);

    engineSelect.value = "minimax";
    engineSelect.dispatchEvent(new Event("change"));
    expect(mosslandFieldset.hidden).toBe(true);
    expect(minimaxFieldset.hidden).toBe(false);

    minimaxVoiceInput.value = "mini-voice-2";
    minimaxModelSelect.value = "speech-2.8-hd";
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => expect(saveTtsSettings).toHaveBeenCalledTimes(1));
    expect(saveTtsSettings).toHaveBeenCalledWith({
      enabled: false,
      engine: "minimax",
      granularity: "sentence",
      modes: { chat: "manual", work: "off", code: "off" },
      mossland: {
        voiceId: "voice-1",
        model: "moss-tts-1.5-flash",
        format: "mp3",
      },
      minimax: {
        voiceId: "mini-voice-2",
        model: "speech-2.8-hd",
        format: "mp3",
        region: "cn",
      },
    });

    document.querySelector<HTMLButtonElement>("#tts-preview-btn")!.click();
    await vi.waitFor(() => expect(previewTts).toHaveBeenCalledTimes(1));
    expect(previewTts).toHaveBeenCalledWith({
      engine: "minimax",
      generation: 1,
      voiceId: "mini-voice-2",
      model: "speech-2.8-hd",
      format: "mp3",
      region: "cn",
    });

    controller.dispose();
  });

  it("persists minimax region selection and preserves configured key when switching region", async () => {
    const saveTtsSettings = vi.fn(async () => ({
      ok: true as const,
      settings: makeSnapshot({
        engine: "minimax",
        minimax: {
          voiceId: "mini-voice-keep",
          model: "speech-2.8-hd",
          format: "mp3",
          region: "global",
          hasKey: true,
          maskedKey: "********",
        },
      }),
    }));

    const controller = bindTtsSettings(document, {
      getTtsSettings: async () => ({
        ok: true,
        settings: makeSnapshot({
          engine: "minimax",
          minimax: {
            voiceId: "mini-voice-keep",
            model: "speech-2.8-hd",
            format: "mp3",
            region: "cn",
            hasKey: true,
            maskedKey: "********",
          },
        }),
      }),
      saveTtsSettings,
      previewTts: vi.fn(),
      stopTtsPreview: vi.fn(async () => ({ ok: true })),
    });

    await vi.waitFor(() =>
      expect((document.querySelector("#tts-settings-form [type='submit']") as HTMLButtonElement).disabled).toBe(false),
    );

    const form = document.querySelector<HTMLFormElement>("#tts-settings-form")!;
    const regionSelect = form.elements.namedItem("ttsMinimaxRegion") as HTMLSelectElement;
    const keyInput = form.elements.namedItem("ttsMinimaxKey") as HTMLInputElement;
    const clearKeyBtn = form.querySelector<HTMLButtonElement>("#tts-minimax-clear-key-btn")!;

    expect(regionSelect.value).toBe("cn");
    expect([...regionSelect.options].map((o) => [o.value, o.textContent])).toEqual([
      ["cn", "中国大陆（minimaxi.com）"],
      ["global", "国际（minimax.io）"],
    ]);

    regionSelect.value = "global";
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => expect(saveTtsSettings).toHaveBeenCalledTimes(1));
    expect(saveTtsSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        minimax: {
          voiceId: "mini-voice-keep",
          model: "speech-2.8-hd",
          format: "mp3",
          region: "global",
        },
      }),
    );
    expect(keyInput.placeholder).toContain("********");
    expect(clearKeyBtn.disabled).toBe(false);

    controller.dispose();
  });

  it("loads TTS cache size on init and clears cache on button click", async () => {
    const getTtsCacheStats = vi.fn(async () => ({ ok: true as const, totalBytes: 2048, entryCount: 2 }));
    const clearTtsCache = vi.fn(async () => ({ ok: true as const, freedBytes: 2048, removedEntries: 2 }));
    const api: TtsSettingsBridge = {
      getTtsSettings: async () => ({ ok: true, settings: makeSnapshot() }),
      saveTtsSettings: vi.fn(),
      previewTts: vi.fn(),
      stopTtsPreview: vi.fn(),
      getTtsCacheStats,
      clearTtsCache,
    };

    const controller = bindTtsSettings(document, api);
    const cacheSizeEl = document.querySelector<HTMLElement>("#tts-cache-size")!;
    const clearCacheBtn = document.querySelector<HTMLButtonElement>("#tts-clear-cache-btn")!;
    const status = document.querySelector<HTMLElement>('#tts-settings-form [role="status"]')!;

    await vi.waitFor(() => expect(getTtsCacheStats).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(clearCacheBtn.disabled).toBe(false));
    expect(cacheSizeEl.textContent).toBe("语音缓存：2.0 KB（2 项）");

    clearCacheBtn.click();
    await vi.waitFor(() => expect(clearTtsCache).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(cacheSizeEl.textContent).toBe("语音缓存：0 B（0 项）"));
    expect(status.textContent).toContain("已清除语音缓存");

    controller.dispose();
  });
});
