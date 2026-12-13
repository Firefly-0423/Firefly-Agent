import type { TtsAudioFormat, TtsEngineId, TtsErrorCode, TtsMinimaxRegion } from "../../../../shared/tts-types";

export interface TtsSynthesisRequest {
  text: string;
  voiceId: string;
  model: string;
  format: TtsAudioFormat;
  region?: TtsMinimaxRegion;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TtsSynthesisResult {
  audio: Buffer;
  format: TtsAudioFormat;
  mimeType: string;
}

export class TtsEngineError extends Error {
  readonly code: TtsErrorCode;
  readonly httpStatus?: number;

  constructor(code: TtsErrorCode, message: string, options?: { httpStatus?: number }) {
    super(message);
    this.name = "TtsEngineError";
    this.code = code;
    this.httpStatus = options?.httpStatus;
  }
}

export interface TtsEngine {
  readonly id: TtsEngineId;
  synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult>;
}
