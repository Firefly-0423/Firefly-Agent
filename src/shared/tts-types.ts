export type TtsEngineId = "mossland" | "minimax";

export type TtsModeSetting = "off" | "manual" | "auto";

export type TtsReadGranularity = "sentence" | "paragraph" | "whole";

export type TtsAudioFormat = "mp3" | "wav";

export type TtsMinimaxModel = "speech-2.8-turbo" | "speech-2.8-hd";

export type TtsMinimaxRegion = "global" | "cn";

export type TtsErrorCode =
  | "tts_disabled"
  | "tts_mode_disabled"
  | "tts_missing_config"
  | "tts_invalid_input"
  | "tts_auth_failed"
  | "tts_rate_limited"
  | "tts_format_mismatch"
  | "tts_network_error"
  | "tts_timeout"
  | "tts_cancelled"
  | "tts_forbidden"
  | "tts_message_not_found"
  | "tts_credential_error"
  | "tts_engine_error";

export interface TtsMosslandSettings {
  voiceId: string;
  model: string;
  format: TtsAudioFormat;
}

export interface TtsMinimaxSettings {
  voiceId: string;
  model: TtsMinimaxModel;
  format: "mp3";
  region: TtsMinimaxRegion;
}

export interface TtsModesConfig {
  chat: TtsModeSetting;
  work: TtsModeSetting;
  code: TtsModeSetting;
}

export interface TtsSettingsSnapshot {
  enabled: boolean;
  engine: TtsEngineId;
  granularity: TtsReadGranularity;
  modes: TtsModesConfig;
  mossland: TtsMosslandSettings & {
    hasKey: boolean;
    maskedKey: string;
  };
  minimax: TtsMinimaxSettings & {
    hasKey: boolean;
    maskedKey: string;
  };
}

export interface TtsSettingsUpdate {
  enabled?: boolean;
  engine?: TtsEngineId;
  granularity?: TtsReadGranularity;
  modes?: Partial<TtsModesConfig>;
  mossland?: Partial<TtsMosslandSettings> & {
    apiKey?: string;
    clearKey?: boolean;
  };
  minimax?: Partial<TtsMinimaxSettings> & {
    apiKey?: string;
    clearKey?: boolean;
  };
}

export type TtsPlaybackState = "idle" | "synthesizing" | "playing" | "paused" | "error";

export interface TtsPlayMessageRequest {
  sessionId: string;
  messageId: string;
  generation: number;
}

export interface TtsPreviewRequest {
  engine?: TtsEngineId;
  text?: string;
  generation: number;
  voiceId?: string;
  model?: string;
  format?: TtsAudioFormat;
  region?: TtsMinimaxRegion;
}

export interface TtsStopRequest {
  playbackId?: string;
  generation?: number;
}

export interface TtsSynthesizedAudioResult {
  ok: true;
  playbackId: string;
  generation: number;
  format: TtsAudioFormat;
  mimeType: string;
  audioBytes: Uint8Array;
}

export interface TtsErrorResult {
  ok: false;
  code: TtsErrorCode;
  message: string;
  playbackId?: string;
  generation?: number;
}

export type TtsSynthesizeResponse = TtsSynthesizedAudioResult | TtsErrorResult;

export interface TtsStopResponse {
  ok: boolean;
  code?: TtsErrorCode;
  /**
   * The owner's latest auto-read run. Main ends it without an event, so the renderer uses this
   * to drop that run's segments that were already on their way when the stop was sent.
   */
  stoppedRunId?: string;
}

export type TtsPlaybackEvent =
  | {
      type: "started";
      playbackId: string;
      runId: string;
      sessionId: string;
    }
  | {
      type: "stopped" | "preempted";
      playbackId?: string;
      runId?: string;
      reason?: string;
    }
  | {
      type: "segment";
      playbackId: string;
      runId: string;
      sessionId: string;
      messageId?: string;
      generation?: number;
      segmentIndex: number;
      format: TtsAudioFormat;
      mimeType: string;
      audioBytes: Uint8Array;
    }
  | {
      type: "error";
      playbackId?: string;
      runId?: string;
      sessionId?: string;
      code: TtsErrorCode;
      message: string;
    };

export interface TtsSettingsSaveResponse {
  ok: true;
  settings: TtsSettingsSnapshot;
}

export interface TtsSettingsSaveError {
  ok: false;
  code: TtsErrorCode;
  message: string;
}

export type TtsSettingsSaveResult = TtsSettingsSaveResponse | TtsSettingsSaveError;

export type TtsCacheStatsResult =
  | { ok: true; totalBytes: number; entryCount: number }
  | TtsErrorResult;

export type TtsCacheClearResult =
  | { ok: true; freedBytes: number; removedEntries: number }
  | TtsErrorResult;

export interface ChatTtsApi {
  play: (request: TtsPlayMessageRequest) => Promise<TtsSynthesizeResponse>;
  stop: (request?: TtsStopRequest) => Promise<TtsStopResponse>;
  onEvent: (receive: (event: TtsPlaybackEvent) => void) => () => void;
}
