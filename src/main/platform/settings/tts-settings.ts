import * as fs from "node:fs";
import type {
  TtsAudioFormat,
  TtsEngineId,
  TtsModeSetting,
  TtsSettingsSnapshot,
  TtsSettingsUpdate,
} from "../../../shared/tts-types";
import { logger, LogTag } from "../../base/logging/logger";
import { getTtsSettingsPath } from "../../base/storage/settings-store";
import {
  decodeCredentials,
  migrateCredentials,
  TTS_CREDENTIAL_FIELDS,
  writeCredentials,
} from "./credential-storage";

export interface TtsSettings {
  enabled: boolean;
  engine: TtsEngineId;
  modes: {
    chat: TtsModeSetting;
    work: TtsModeSetting;
    code: TtsModeSetting;
  };
  mossland: {
    apiKey: string;
    voiceId: string;
    model: string;
    format: TtsAudioFormat;
  };
}

export const DEFAULT_TTS_MODEL = "moss-tts-1.5-flash";

const FALLBACK_TTS_SETTINGS: TtsSettings = {
  enabled: false,
  engine: "mossland",
  modes: {
    chat: "manual",
    work: "off",
    code: "off",
  },
  mossland: {
    apiKey: "",
    voiceId: "",
    model: DEFAULT_TTS_MODEL,
    format: "mp3",
  },
};

const changeListeners = new Set<(before: TtsSettings, after: TtsSettings) => void>();

let ttsSettingsCache: TtsSettings | null = null;
let ttsReadHadFailed = false;

export function onTtsSettingsChanged(
  listener: (before: TtsSettings, after: TtsSettings) => void,
): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function asMode(value: unknown, fallback: TtsModeSetting): TtsModeSetting {
  return value === "off" || value === "manual" ? value : fallback;
}

function asFormat(value: unknown, fallback: TtsAudioFormat): TtsAudioFormat {
  return value === "mp3" || value === "wav" ? value : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function normalizeTtsSettings(input: unknown): TtsSettings {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const modes = (src.modes && typeof src.modes === "object" ? src.modes : {}) as Record<string, unknown>;
  const mossland = (src.mossland && typeof src.mossland === "object" ? src.mossland : {}) as Record<string, unknown>;

  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : FALLBACK_TTS_SETTINGS.enabled,
    engine: src.engine === "mossland" ? "mossland" : FALLBACK_TTS_SETTINGS.engine,
    modes: {
      chat: asMode(modes.chat, FALLBACK_TTS_SETTINGS.modes.chat),
      work: asMode(modes.work, FALLBACK_TTS_SETTINGS.modes.work),
      code: asMode(modes.code, FALLBACK_TTS_SETTINGS.modes.code),
    },
    mossland: {
      apiKey: asString(mossland.apiKey).trim(),
      voiceId: asString(mossland.voiceId).trim(),
      model: asString(mossland.model).trim() || DEFAULT_TTS_MODEL,
      format: asFormat(mossland.format, FALLBACK_TTS_SETTINGS.mossland.format),
    },
  };
}

function readTtsDocument(filePath: string): { raw: string; present: boolean } {
  let exists = true;
  try {
    fs.statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    exists = false;
  }
  return { raw: exists ? fs.readFileSync(filePath, "utf8") : "{}", present: exists };
}

function readFromDisk(): TtsSettings {
  try {
    ttsReadHadFailed = false;
    const filePath = getTtsSettingsPath();
    const { raw, present } = readTtsDocument(filePath);
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid TTS settings");
    }
    const existing = decodeCredentials(parsed, TTS_CREDENTIAL_FIELDS);
    if (present) {
      migrateCredentials(filePath, raw, existing, TTS_CREDENTIAL_FIELDS);
    }
    return normalizeTtsSettings(existing);
  } catch {
    ttsReadHadFailed = true;
    logger.warn(LogTag.Runtime, "TTS settings read failed; writes blocked");
    return {
      enabled: FALLBACK_TTS_SETTINGS.enabled,
      engine: FALLBACK_TTS_SETTINGS.engine,
      modes: { ...FALLBACK_TTS_SETTINGS.modes },
      mossland: { ...FALLBACK_TTS_SETTINGS.mossland },
    };
  }
}

export function assertTtsSettingsReadable(): void {
  loadTtsSettings();
  if (ttsReadHadFailed) {
    throw new Error("TTS_SETTINGS_READ_FAILED: 语音合成设置读取失败，原文件已保留");
  }
}

export function loadTtsSettings(): TtsSettings {
  if (ttsSettingsCache === null) {
    ttsSettingsCache = readFromDisk();
  }
  return ttsSettingsCache;
}

export function toTtsSettingsSnapshot(settings: TtsSettings): TtsSettingsSnapshot {
  const hasKey = settings.mossland.apiKey.length > 0;
  return {
    enabled: settings.enabled,
    engine: settings.engine,
    modes: { ...settings.modes },
    mossland: {
      voiceId: settings.mossland.voiceId,
      model: settings.mossland.model,
      format: settings.mossland.format,
      hasKey,
      maskedKey: hasKey ? "********" : "",
    },
  };
}

export function getTtsSettingsSnapshot(): TtsSettingsSnapshot {
  return toTtsSettingsSnapshot(loadTtsSettings());
}

export function saveTtsSettings(update: TtsSettingsUpdate): TtsSettings {
  assertTtsSettingsReadable();
  const before = loadTtsSettings();
  assertTtsSettingsReadable();

  const incomingMossland = update.mossland;
  let nextApiKey = before.mossland.apiKey;
  if (incomingMossland?.clearKey) {
    nextApiKey = "";
  } else if (typeof incomingMossland?.apiKey === "string") {
    const trimmed = incomingMossland.apiKey.trim();
    if (trimmed) {
      nextApiKey = trimmed;
    }
  }

  const next = normalizeTtsSettings({
    enabled: update.enabled ?? before.enabled,
    engine: update.engine ?? before.engine,
    modes: {
      ...before.modes,
      ...(update.modes ?? {}),
    },
    mossland: {
      ...before.mossland,
      ...(incomingMossland ?? {}),
      apiKey: nextApiKey,
    },
  });

  writeCredentials(getTtsSettingsPath(), next, TTS_CREDENTIAL_FIELDS);
  ttsSettingsCache = next;
  changeListeners.forEach((listener) => listener(before, next));
  return next;
}
