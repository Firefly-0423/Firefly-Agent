import * as fs from "node:fs";
import type {
  TtsAudioFormat,
  TtsEngineId,
  TtsMinimaxModel,
  TtsMinimaxRegion,
  TtsModeSetting,
  TtsReadGranularity,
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
  granularity: TtsReadGranularity;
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
  minimax: {
    apiKey: string;
    voiceId: string;
    model: TtsMinimaxModel;
    format: "mp3";
    region: TtsMinimaxRegion;
  };
}

export const DEFAULT_TTS_MODEL = "moss-tts-1.5-flash";
export const DEFAULT_MINIMAX_TTS_MODEL: TtsMinimaxModel = "speech-2.8-turbo";
export const DEFAULT_MINIMAX_TTS_REGION: TtsMinimaxRegion = "cn";

const FALLBACK_TTS_SETTINGS: TtsSettings = {
  enabled: false,
  engine: "mossland",
  granularity: "sentence",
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
  minimax: {
    apiKey: "",
    voiceId: "",
    model: DEFAULT_MINIMAX_TTS_MODEL,
    format: "mp3",
    region: DEFAULT_MINIMAX_TTS_REGION,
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
  return value === "off" || value === "manual" || value === "auto" ? value : fallback;
}

function asGranularity(value: unknown, fallback: TtsReadGranularity): TtsReadGranularity {
  return value === "sentence" || value === "paragraph" || value === "whole" ? value : fallback;
}

function asFormat(value: unknown, fallback: TtsAudioFormat): TtsAudioFormat {
  return value === "mp3" || value === "wav" ? value : fallback;
}

function asEngine(value: unknown, fallback: TtsEngineId): TtsEngineId {
  return value === "mossland" || value === "minimax" ? value : fallback;
}

function asMinimaxModel(value: unknown): TtsMinimaxModel {
  return value === "speech-2.8-hd" ? "speech-2.8-hd" : DEFAULT_MINIMAX_TTS_MODEL;
}

function asMinimaxRegion(value: unknown): TtsMinimaxRegion {
  return value === "global" || value === "cn" ? value : DEFAULT_MINIMAX_TTS_REGION;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function normalizeTtsSettings(input: unknown): TtsSettings {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const modes = (src.modes && typeof src.modes === "object" ? src.modes : {}) as Record<string, unknown>;
  const mossland = (src.mossland && typeof src.mossland === "object" ? src.mossland : {}) as Record<string, unknown>;
  const minimax = (src.minimax && typeof src.minimax === "object" ? src.minimax : {}) as Record<string, unknown>;

  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : FALLBACK_TTS_SETTINGS.enabled,
    engine: asEngine(src.engine, FALLBACK_TTS_SETTINGS.engine),
    granularity: asGranularity(src.granularity, FALLBACK_TTS_SETTINGS.granularity),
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
    minimax: {
      apiKey: asString(minimax.apiKey).trim(),
      voiceId: asString(minimax.voiceId).trim(),
      model: asMinimaxModel(minimax.model),
      format: "mp3",
      region: asMinimaxRegion(minimax.region),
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
      granularity: FALLBACK_TTS_SETTINGS.granularity,
      modes: { ...FALLBACK_TTS_SETTINGS.modes },
      mossland: { ...FALLBACK_TTS_SETTINGS.mossland },
      minimax: { ...FALLBACK_TTS_SETTINGS.minimax },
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
  const mosslandHasKey = settings.mossland.apiKey.length > 0;
  const minimaxHasKey = settings.minimax.apiKey.length > 0;
  return {
    enabled: settings.enabled,
    engine: settings.engine,
    granularity: settings.granularity,
    modes: { ...settings.modes },
    mossland: {
      voiceId: settings.mossland.voiceId,
      model: settings.mossland.model,
      format: settings.mossland.format,
      hasKey: mosslandHasKey,
      maskedKey: mosslandHasKey ? "********" : "",
    },
    minimax: {
      voiceId: settings.minimax.voiceId,
      model: settings.minimax.model,
      format: settings.minimax.format,
      region: settings.minimax.region,
      hasKey: minimaxHasKey,
      maskedKey: minimaxHasKey ? "********" : "",
    },
  };
}

export function getTtsSettingsSnapshot(): TtsSettingsSnapshot {
  return toTtsSettingsSnapshot(loadTtsSettings());
}

function resolveNextApiKey(
  current: string,
  incoming?: { apiKey?: string; clearKey?: boolean },
): string {
  if (incoming?.clearKey) {
    return "";
  }
  if (typeof incoming?.apiKey === "string") {
    const trimmed = incoming.apiKey.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return current;
}

export function saveTtsSettings(update: TtsSettingsUpdate): TtsSettings {
  assertTtsSettingsReadable();
  const before = loadTtsSettings();
  assertTtsSettingsReadable();

  const incomingMossland = update.mossland;
  const incomingMinimax = update.minimax;

  const next = normalizeTtsSettings({
    enabled: update.enabled ?? before.enabled,
    engine: update.engine ?? before.engine,
    granularity: update.granularity ?? before.granularity,
    modes: {
      ...before.modes,
      ...(update.modes ?? {}),
    },
    mossland: {
      ...before.mossland,
      ...(incomingMossland ?? {}),
      apiKey: resolveNextApiKey(before.mossland.apiKey, incomingMossland),
    },
    minimax: {
      ...before.minimax,
      ...(incomingMinimax ?? {}),
      apiKey: resolveNextApiKey(before.minimax.apiKey, incomingMinimax),
    },
  });

  writeCredentials(getTtsSettingsPath(), next, TTS_CREDENTIAL_FIELDS);
  ttsSettingsCache = next;
  changeListeners.forEach((listener) => listener(before, next));
  return next;
}
