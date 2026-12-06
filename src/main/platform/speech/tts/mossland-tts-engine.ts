import type { TtsAudioFormat, TtsErrorCode } from "../../../../shared/tts-types";
import { resolveTimeoutPolicy } from "../../../base/runtime-policy";
import { createAbortError, raceWithSignal } from "../../../base/utils/abort-utils";
import { MOSSLAND_BASE_URL } from "../mossland/api-client";
import { TtsEngineError, type TtsEngine, type TtsSynthesisRequest, type TtsSynthesisResult } from "./tts-engine";

export const DEFAULT_MOSSLAND_TTS_MODEL = "moss-tts-1.5-flash";

const SAFE_ERROR_CODES: ReadonlySet<string> = new Set([
  "timeout",
  "service",
  "upstream",
  "internal",
  "safety_guardrail_blocked",
  "concurrency_limit_exceeded",
  "rate_limit_exceeded",
  "voice_not_found",
  "permission_error",
  "authentication_error",
  "insufficient_credits",
  "unsupported_response_format",
  "invalid_field_value",
  "missing_required_field",
]);

const ERROR_MESSAGES: Record<string, string> = {
  timeout: "语音合成请求超时，请稍后重试",
  service: "语音合成服务暂时不可用，请稍后重试",
  upstream: "语音合成上游服务异常，请稍后重试",
  internal: "语音合成服务内部错误，请稍后重试",
  safety_guardrail_blocked: "内容被安全策略拦截，无法朗读",
  concurrency_limit_exceeded: "语音合成并发超限，请稍后再试",
  rate_limit_exceeded: "语音合成请求过于频繁，请稍后再试",
  voice_not_found: "音色不存在，请检查音色 ID",
  permission_error: "无权限访问语音合成服务，请检查 API Key",
  authentication_error: "API Key 无效，请检查设置",
  insufficient_credits: "语音合成余额不足，请前往控制台充值",
  unsupported_response_format: "不支持的音频格式，请使用 mp3 或 wav",
  invalid_field_value: "语音合成参数不合法，请检查模型或音色 ID",
  missing_required_field: "语音合成必填配置缺失",
};

export interface MosslandTtsEngineOptions {
  getApiKey: () => string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  defaultTimeoutMs?: number;
}

interface ParsedMosslandError {
  code?: string;
}

function parseSafeErrorCode(rawBody: string): ParsedMosslandError {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { error_code?: number | string; code?: string };
    };
    const rawCode = parsed?.error?.code ?? (parsed?.error?.error_code !== undefined ? String(parsed.error.error_code) : undefined);
    if (rawCode && SAFE_ERROR_CODES.has(rawCode)) {
      return { code: rawCode };
    }
    return {};
  } catch {
    return {};
  }
}

function mapHttpToTtsError(status: number, rawBody: string): TtsEngineError {
  const { code } = parseSafeErrorCode(rawBody);
  let ttsCode: TtsErrorCode = "tts_engine_error";

  if (code === "authentication_error" || code === "permission_error" || status === 401 || status === 403) {
    ttsCode = "tts_auth_failed";
  } else if (code === "rate_limit_exceeded" || code === "concurrency_limit_exceeded" || status === 429) {
    ttsCode = "tts_rate_limited";
  } else if (code === "unsupported_response_format") {
    ttsCode = "tts_format_mismatch";
  } else if (code === "timeout" || status === 408 || status === 504) {
    ttsCode = "tts_timeout";
  } else if (code === "missing_required_field" || code === "invalid_field_value" || code === "voice_not_found") {
    ttsCode = "tts_invalid_input";
  }

  const label = (code && ERROR_MESSAGES[code]) ?? `语音合成请求失败 (HTTP ${status})`;
  const suffix = code ? ` [${code}]` : "";
  return new TtsEngineError(ttsCode, `${label}${suffix}`, { httpStatus: status });
}

function expectedMimeType(format: TtsAudioFormat): string {
  return format === "wav" ? "audio/wav" : "audio/mpeg";
}

function isContentTypeCompatible(contentType: string | null, format: TtsAudioFormat): boolean {
  if (!contentType) return true;
  const normalized = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!normalized || normalized === "application/octet-stream") return true;
  if (format === "wav") {
    return normalized === "audio/wav" || normalized === "audio/x-wav" || normalized === "audio/wave";
  }
  return normalized === "audio/mpeg" || normalized === "audio/mp3";
}

function hasValidAudioHeader(buf: Buffer, format: TtsAudioFormat): boolean {
  if (format === "wav") {
    return (
      buf.length >= 44 &&
      buf.toString("ascii", 0, 4) === "RIFF" &&
      buf.toString("ascii", 8, 12) === "WAVE"
    );
  }
  if (buf.length < 4) return false;
  if (buf.toString("ascii", 0, 3) === "ID3") return true;
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
}

export class MosslandTtsEngine implements TtsEngine {
  readonly id = "mossland" as const;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly options: MosslandTtsEngineOptions) {
    this.baseUrl = (options.baseUrl ?? MOSSLAND_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? fetch;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? resolveTimeoutPolicy({ stage: "external-http" }).totalMs;
  }

  async synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult> {
    const apiKey = this.options.getApiKey().trim();
    const voiceId = request.voiceId.trim();
    const model = request.model.trim() || DEFAULT_MOSSLAND_TTS_MODEL;
    const text = request.text.trim();
    const format = request.format;

    if (!apiKey || !voiceId) {
      throw new TtsEngineError("tts_missing_config", "语音合成配置不完整，请先配置 API Key 和音色 ID");
    }
    if (!text) {
      throw new TtsEngineError("tts_invalid_input", "没有可朗读的文本内容");
    }
    if (format !== "mp3" && format !== "wav") {
      throw new TtsEngineError("tts_format_mismatch", "不支持的音频格式，仅支持 mp3 或 wav");
    }
    if (request.signal?.aborted) {
      throw new TtsEngineError("tts_cancelled", "语音合成已取消");
    }

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const expiry = new AbortController();
    const alarm = setTimeout(() => expiry.abort(), timeoutMs);
    const combined = request.signal ? AbortSignal.any([expiry.signal, request.signal]) : expiry.signal;

    try {
      if (combined.aborted) {
        throw createAbortError();
      }
      const response = await raceWithSignal(
        this.fetchFn(`${this.baseUrl}/v1/audio/speech`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            input: text,
            voice_id: voiceId,
            response_format: format,
          }),
          signal: combined,
        }),
        combined,
      );

      if (!response.ok) {
        const rawBody = await raceWithSignal(response.text(), combined).catch(() => "");
        throw mapHttpToTtsError(response.status, rawBody);
      }

      const contentType = response.headers.get("content-type");
      if (!isContentTypeCompatible(contentType, format)) {
        throw new TtsEngineError(
          "tts_format_mismatch",
          `语音合成返回了不匹配的音频格式 (${contentType ?? "unknown"})`,
        );
      }

      const arrayBuffer = await raceWithSignal(response.arrayBuffer(), combined);
      const audio = Buffer.from(arrayBuffer);

      if (!hasValidAudioHeader(audio, format)) {
        throw new TtsEngineError(
          "tts_format_mismatch",
          `语音合成返回的音频数据不符合 ${format.toUpperCase()} 格式`,
        );
      }

      return {
        audio,
        format,
        mimeType: expectedMimeType(format),
      };
    } catch (error) {
      if (error instanceof TtsEngineError) {
        throw error;
      }
      if (request.signal?.aborted) {
        throw new TtsEngineError("tts_cancelled", "语音合成已取消");
      }
      if (expiry.signal.aborted) {
        throw new TtsEngineError("tts_timeout", "语音合成请求超时");
      }
      throw new TtsEngineError("tts_network_error", "语音合成网络请求失败");
    } finally {
      clearTimeout(alarm);
    }
  }
}
