import type { TtsAudioFormat, TtsModeSetting, TtsSettingsSnapshot } from "../../shared/tts-types";
import { TtsAudioPlayer } from "../shared/tts-audio-player";
import type { SettingsApi } from "./shared/types";

export type TtsSettingsBridge = Pick<
  SettingsApi,
  "getTtsSettings" | "saveTtsSettings" | "previewTts" | "stopTtsPreview" | "onTtsSettingsChanged" | "onTtsPlaybackEvent"
>;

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
  const clearKeyBtn = form.querySelector<HTMLButtonElement>("#tts-clear-key-btn");

  const enabledInput = form.elements.namedItem("ttsEnabled") as HTMLInputElement;
  const chatModeSelect = form.elements.namedItem("ttsModeChat") as HTMLSelectElement;
  const workModeSelect = form.elements.namedItem("ttsModeWork") as HTMLSelectElement;
  const codeModeSelect = form.elements.namedItem("ttsModeCode") as HTMLSelectElement;
  const keyInput = form.elements.namedItem("ttsMosslandKey") as HTMLInputElement;
  const voiceIdInput = form.elements.namedItem("ttsMosslandVoiceId") as HTMLInputElement;
  const modelInput = form.elements.namedItem("ttsMosslandModel") as HTMLInputElement;
  const formatSelect = form.elements.namedItem("ttsMosslandFormat") as HTMLSelectElement;

  const player = new TtsAudioPlayer();
  let loaded = false;
  let saving = false;
  let previewing = false;
  let previewGeneration = 0;
  let activePlaybackId: string | undefined;

  const applySnapshot = (snapshot: TtsSettingsSnapshot): void => {
    enabledInput.checked = snapshot.enabled;
    chatModeSelect.value = snapshot.modes.chat;
    workModeSelect.value = snapshot.modes.work;
    codeModeSelect.value = snapshot.modes.code;
    voiceIdInput.value = snapshot.mossland.voiceId;
    modelInput.value = snapshot.mossland.model;
    formatSelect.value = snapshot.mossland.format;
    keyInput.value = "";
    keyInput.placeholder = snapshot.mossland.hasKey
      ? `${snapshot.mossland.maskedKey}（已配置，留空保持不变）`
      : "输入 Mossland API Key";
    if (clearKeyBtn) {
      clearKeyBtn.disabled = !snapshot.mossland.hasKey;
    }
  };

  const lock = (locked: boolean): void => {
    submitBtn.disabled = locked;
    enabledInput.disabled = locked;
    chatModeSelect.disabled = locked;
    workModeSelect.disabled = locked;
    codeModeSelect.disabled = locked;
    keyInput.disabled = locked;
    voiceIdInput.disabled = locked;
    modelInput.disabled = locked;
    formatSelect.disabled = locked;
    if (clearKeyBtn && locked) {
      clearKeyBtn.disabled = true;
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
    void api
      .saveTtsSettings({
        enabled: enabledInput.checked,
        engine: "mossland",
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

  if (clearKeyBtn) {
    clearKeyBtn.addEventListener("click", () => {
      if (!loaded || saving) return;
      saving = true;
      lock(true);
      status.textContent = "正在清除 API Key…";
      void api
        .saveTtsSettings({ mossland: { clearKey: true } })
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
  }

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

    void api
      .previewTts({
        generation,
        voiceId: voiceIdInput.value.trim() || undefined,
        model: modelInput.value.trim() || undefined,
        format: formatSelect.value as TtsAudioFormat,
      })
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
