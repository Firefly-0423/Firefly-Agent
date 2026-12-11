import type {
  TtsAudioFormat,
  TtsEngineId,
  TtsMinimaxModel,
  TtsMinimaxRegion,
  TtsModeSetting,
  TtsReadGranularity,
  TtsSettingsSnapshot,
} from "../../shared/tts-types";
import { TtsAudioPlayer } from "../shared/tts-audio-player";
import type { SettingsApi } from "./shared/types";

export type TtsSettingsBridge = Pick<
  SettingsApi,
  | "getTtsSettings"
  | "saveTtsSettings"
  | "previewTts"
  | "stopTtsPreview"
  | "getTtsCacheStats"
  | "clearTtsCache"
  | "onTtsSettingsChanged"
  | "onTtsPlaybackEvent"
>;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatCacheSize(totalBytes: number, entryCount: number): string {
  return `语音缓存：${formatBytes(totalBytes)}（${Math.max(0, entryCount)} 项）`;
}

export interface TtsSettingsController {
  load: () => Promise<void>;
  dispose: () => void;
}

export function bindTtsSettings(
  root: Document,
  api?: TtsSettingsBridge,
  options?: { deferLoad?: boolean },
): TtsSettingsController {
  const form = root.querySelector<HTMLFormElement>("#tts-settings-form");
  if (!form || !api) {
    return { load: async () => {}, dispose: () => {} };
  }

  const status = form.querySelector<HTMLElement>('[role="status"]')!;
  const submitBtn = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
  const previewBtn = form.querySelector<HTMLButtonElement>("#tts-preview-btn")!;
  const clearCacheBtn = form.querySelector<HTMLButtonElement>("#tts-clear-cache-btn");
  const cacheSizeEl = form.querySelector<HTMLElement>("#tts-cache-size");
  const clearKeyBtn = form.querySelector<HTMLButtonElement>("#tts-clear-key-btn");
  const minimaxClearKeyBtn = form.querySelector<HTMLButtonElement>("#tts-minimax-clear-key-btn");
  const mosslandFieldset = form.querySelector<HTMLFieldSetElement>('fieldset[data-tts-engine="mossland"]');
  const minimaxFieldset = form.querySelector<HTMLFieldSetElement>('fieldset[data-tts-engine="minimax"]');

  const enabledInput = form.elements.namedItem("ttsEnabled") as HTMLInputElement;
  const chatModeSelect = form.elements.namedItem("ttsModeChat") as HTMLSelectElement;
  const workModeSelect = form.elements.namedItem("ttsModeWork") as HTMLSelectElement;
  const codeModeSelect = form.elements.namedItem("ttsModeCode") as HTMLSelectElement;
  const granularitySelect = form.elements.namedItem("ttsGranularity") as HTMLSelectElement | null;
  const engineSelect = form.elements.namedItem("ttsEngine") as HTMLSelectElement;
  const keyInput = form.elements.namedItem("ttsMosslandKey") as HTMLInputElement;
  const voiceIdInput = form.elements.namedItem("ttsMosslandVoiceId") as HTMLInputElement;
  const modelInput = form.elements.namedItem("ttsMosslandModel") as HTMLInputElement;
  const formatSelect = form.elements.namedItem("ttsMosslandFormat") as HTMLSelectElement;
  const minimaxKeyInput = form.elements.namedItem("ttsMinimaxKey") as HTMLInputElement;
  const minimaxVoiceIdInput = form.elements.namedItem("ttsMinimaxVoiceId") as HTMLInputElement;
  const minimaxModelSelect = form.elements.namedItem("ttsMinimaxModel") as HTMLSelectElement;
  const minimaxFormatSelect = form.elements.namedItem("ttsMinimaxFormat") as HTMLSelectElement;
  const minimaxRegionSelect = form.elements.namedItem("ttsMinimaxRegion") as HTMLSelectElement | null;

  const player = new TtsAudioPlayer();
  let loaded = false;
  let saving = false;
  let previewing = false;
  let previewGeneration = 0;
  let activePlaybackId: string | undefined;
  let mosslandHasKey = false;
  let minimaxHasKey = false;

  const selectedEngine = (): TtsEngineId => (engineSelect.value === "minimax" ? "minimax" : "mossland");
  const selectedMinimaxRegion = (): TtsMinimaxRegion =>
    minimaxRegionSelect?.value === "global" ? "global" : "cn";

  const syncEngineFieldsets = (engine: TtsEngineId): void => {
    if (mosslandFieldset) mosslandFieldset.hidden = engine !== "mossland";
    if (minimaxFieldset) minimaxFieldset.hidden = engine !== "minimax";
  };

  engineSelect.addEventListener("change", () => {
    syncEngineFieldsets(selectedEngine());
  });

  const applySnapshot = (snapshot: TtsSettingsSnapshot): void => {
    enabledInput.checked = snapshot.enabled;
    chatModeSelect.value = snapshot.modes.chat;
    workModeSelect.value = snapshot.modes.work;
    codeModeSelect.value = snapshot.modes.code;
    if (granularitySelect) {
      granularitySelect.value = snapshot.granularity || "sentence";
    }
    engineSelect.value = snapshot.engine;
    syncEngineFieldsets(snapshot.engine);

    voiceIdInput.value = snapshot.mossland.voiceId;
    modelInput.value = snapshot.mossland.model;
    formatSelect.value = snapshot.mossland.format;
    mosslandHasKey = snapshot.mossland.hasKey;
    keyInput.value = "";
    keyInput.placeholder = snapshot.mossland.hasKey
      ? `${snapshot.mossland.maskedKey}（已配置，留空保持不变）`
      : "输入 Mossland API Key";
    if (clearKeyBtn) {
      clearKeyBtn.disabled = !snapshot.mossland.hasKey;
    }

    minimaxVoiceIdInput.value = snapshot.minimax.voiceId;
    minimaxModelSelect.value = snapshot.minimax.model;
    minimaxFormatSelect.value = snapshot.minimax.format;
    if (minimaxRegionSelect) {
      minimaxRegionSelect.value = snapshot.minimax.region;
    }
    minimaxHasKey = snapshot.minimax.hasKey;
    minimaxKeyInput.value = "";
    minimaxKeyInput.placeholder = snapshot.minimax.hasKey
      ? `${snapshot.minimax.maskedKey}（已配置，留空保持不变）`
      : "输入 MiniMax API Key";
    if (minimaxClearKeyBtn) {
      minimaxClearKeyBtn.disabled = !snapshot.minimax.hasKey;
    }
  };

  const lock = (locked: boolean): void => {
    submitBtn.disabled = locked;
    enabledInput.disabled = locked;
    chatModeSelect.disabled = locked;
    workModeSelect.disabled = locked;
    codeModeSelect.disabled = locked;
    if (granularitySelect) {
      granularitySelect.disabled = locked;
    }
    engineSelect.disabled = locked;
    keyInput.disabled = locked;
    voiceIdInput.disabled = locked;
    modelInput.disabled = locked;
    formatSelect.disabled = locked;
    minimaxKeyInput.disabled = locked;
    minimaxVoiceIdInput.disabled = locked;
    minimaxModelSelect.disabled = locked;
    minimaxFormatSelect.disabled = locked;
    if (minimaxRegionSelect) {
      minimaxRegionSelect.disabled = locked;
    }
    if (clearKeyBtn) {
      clearKeyBtn.disabled = locked || !mosslandHasKey;
    }
    if (minimaxClearKeyBtn) {
      minimaxClearKeyBtn.disabled = locked || !minimaxHasKey;
    }
    if (clearCacheBtn) {
      clearCacheBtn.disabled = locked;
    }
  };

  /** Resets the preview locally; late audio of the old generation is dropped. */
  const resetPreview = (): void => {
    previewGeneration += 1;
    activePlaybackId = undefined;
    previewing = false;
    previewBtn.textContent = "试听";
    player.stop();
  };

  const stopPreview = (): void => {
    const wasPreviewing = previewing;
    const oldPlaybackId = activePlaybackId;
    resetPreview();
    // Without a playbackId the synthesis is still running; an empty request cancels this window's current one.
    if (wasPreviewing) {
      void api.stopTtsPreview(oldPlaybackId ? { playbackId: oldPlaybackId } : {});
    }
  };

  const refreshCacheStats = async (): Promise<void> => {
    if (!cacheSizeEl || !api.getTtsCacheStats) return;
    try {
      const res = await api.getTtsCacheStats();
      if (res.ok) {
        cacheSizeEl.textContent = formatCacheSize(res.totalBytes, res.entryCount);
      }
    } catch {
      // Ignore cache stats load errors
    }
  };

  const load = async (): Promise<void> => {
    lock(true);
    try {
      const res = await api.getTtsSettings();
      if (!res.ok) {
        status.textContent = res.message || "读取语音合成设置失败";
        return;
      }
      applySnapshot(res.settings);
      loaded = true;
      lock(false);
      void refreshCacheStats();
    } catch {
      status.textContent = "读取语音合成设置失败";
    }
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!loaded || saving) return;
    saving = true;
    lock(true);
    status.textContent = "正在保存语音合成设置…";

    const newKey = keyInput.value.trim();
    const newMinimaxKey = minimaxKeyInput.value.trim();
    void api
      .saveTtsSettings({
        enabled: enabledInput.checked,
        engine: selectedEngine(),
        ...(granularitySelect ? { granularity: (granularitySelect.value || "sentence") as TtsReadGranularity } : {}),
        modes: {
          chat: chatModeSelect.value as TtsModeSetting,
          work: workModeSelect.value as TtsModeSetting,
          code: codeModeSelect.value as TtsModeSetting,
        },
        mossland: {
          ...(newKey ? { apiKey: newKey } : {}),
          voiceId: voiceIdInput.value.trim(),
          model: modelInput.value.trim() || "moss-tts-1.5-flash",
          format: formatSelect.value as TtsAudioFormat,
        },
        minimax: {
          ...(newMinimaxKey ? { apiKey: newMinimaxKey } : {}),
          voiceId: minimaxVoiceIdInput.value.trim(),
          model: (minimaxModelSelect.value || "speech-2.8-turbo") as TtsMinimaxModel,
          format: "mp3",
          region: selectedMinimaxRegion(),
        },
      })
      .then(
        (res) => {
          if (!res.ok) {
            status.textContent = res.message || "保存语音合成设置失败";
            return;
          }
          applySnapshot(res.settings);
          status.textContent = "语音合成设置已保存";
        },
        () => {
          status.textContent = "保存语音合成设置失败";
        },
      )
      .finally(() => {
        saving = false;
        lock(false);
      });
  });

  const bindClearKey = (button: HTMLButtonElement | null, engine: TtsEngineId): void => {
    if (!button) return;
    button.addEventListener("click", () => {
      if (!loaded || saving) return;
      saving = true;
      lock(true);
      status.textContent = "正在清除 API Key…";
      void api
        .saveTtsSettings(engine === "minimax" ? { minimax: { clearKey: true } } : { mossland: { clearKey: true } })
        .then(
          (res) => {
            if (!res.ok) {
              status.textContent = res.message || "清除 API Key 失败";
              return;
            }
            applySnapshot(res.settings);
            status.textContent = "已清除 API Key";
          },
          () => {
            status.textContent = "清除 API Key 失败";
          },
        )
        .finally(() => {
          saving = false;
          lock(false);
        });
    });
  };

  bindClearKey(clearKeyBtn, "mossland");
  bindClearKey(minimaxClearKeyBtn, "minimax");

  clearCacheBtn?.addEventListener("click", () => {
    if (!loaded || saving || !api.clearTtsCache) return;
    saving = true;
    lock(true);
    status.textContent = "正在清除语音缓存…";
    void api
      .clearTtsCache()
      .then(
        (res) => {
          if (!res.ok) {
            status.textContent = res.message || "清除语音缓存失败";
            return;
          }
          if (cacheSizeEl) {
            cacheSizeEl.textContent = formatCacheSize(0, 0);
          }
          status.textContent =
            res.removedEntries > 0
              ? `已清除语音缓存（释放 ${formatBytes(res.freedBytes)}，${res.removedEntries} 项）`
              : "语音缓存已清空";
        },
        () => {
          status.textContent = "清除语音缓存失败";
        },
      )
      .finally(() => {
        saving = false;
        lock(false);
      });
  });

  previewBtn.addEventListener("click", () => {
    if (previewing) {
      stopPreview();
      status.textContent = "已停止试听";
      return;
    }

    const generation = ++previewGeneration;
    previewing = true;
    previewBtn.textContent = "停止试听";
    status.textContent = "正在合成试听音频…";

    const engine = selectedEngine();
    const previewParams =
      engine === "minimax"
        ? {
            engine,
            generation,
            voiceId: minimaxVoiceIdInput.value.trim() || undefined,
            model: minimaxModelSelect.value || undefined,
            format: (minimaxFormatSelect.value as TtsAudioFormat) || "mp3",
            region: selectedMinimaxRegion(),
          }
        : {
            engine,
            generation,
            voiceId: voiceIdInput.value.trim() || undefined,
            model: modelInput.value.trim() || undefined,
            format: formatSelect.value as TtsAudioFormat,
          };

    void api
      .previewTts(previewParams)
      .then(
        async (res) => {
          if (generation !== previewGeneration) return;
          if (!res.ok) {
            previewing = false;
            previewBtn.textContent = "试听";
            status.textContent = res.message || "试听合成失败";
            return;
          }

          activePlaybackId = res.playbackId;
          status.textContent = "正在播放试听…";
          const started = await player.playBytes(res.audioBytes, res.mimeType, {
            onEnded: () => {
              if (generation !== previewGeneration) return;
              activePlaybackId = undefined;
              previewing = false;
              previewBtn.textContent = "试听";
              status.textContent = "试听完成";
            },
            onError: () => {
              if (generation !== previewGeneration) return;
              activePlaybackId = undefined;
              previewing = false;
              previewBtn.textContent = "试听";
              status.textContent = "试听播放失败";
            },
          });
          if (!started && generation === previewGeneration) {
            activePlaybackId = undefined;
            previewing = false;
            previewBtn.textContent = "试听";
          }
        },
        () => {
          if (generation !== previewGeneration) return;
          previewing = false;
          previewBtn.textContent = "试听";
          status.textContent = "试听合成失败";
        },
      );
  });

  const unsubscribe = api.onTtsSettingsChanged?.((snapshot) => {
    if (!saving) {
      applySnapshot(snapshot);
    }
  });

  const unsubscribePlayback = api.onTtsPlaybackEvent?.((event) => {
    if (!previewing) return;
    if (activePlaybackId && event.playbackId && event.playbackId !== activePlaybackId) return;
    resetPreview();
  });

  if (!options?.deferLoad) {
    void load();
  }

  return {
    load,
    dispose: () => {
      stopPreview();
      player.dispose();
      unsubscribe?.();
      unsubscribePlayback?.();
    },
  };
}
