import WebSocket, { type RawData } from "ws";
import type { TtsErrorCode, TtsMinimaxModel, TtsMinimaxRegion } from "../../../../shared/tts-types";
import { resolveTimeoutPolicy } from "../../../base/runtime-policy";
import { TtsEngineError, type TtsEngine, type TtsSynthesisRequest, type TtsSynthesisResult } from "./tts-engine";

export const DEFAULT_MINIMAX_TTS_MODEL: TtsMinimaxModel = "speech-2.8-turbo";
export const DEFAULT_MINIMAX_TTS_REGION: TtsMinimaxRegion = "cn";
export const MINIMAX_TTS_WS_URLS: Readonly<Record<TtsMinimaxRegion, string>> = {
  cn: "wss://api.minimaxi.com/ws/v1/t2a_v2",
  global: "wss://api.minimax.io/ws/v1/t2a_v2",
};
export const MINIMAX_TTS_WS_URL = MINIMAX_TTS_WS_URLS[DEFAULT_MINIMAX_TTS_REGION];

export function resolveMinimaxWsUrl(region?: TtsMinimaxRegion | string): string {
  return region === "global" ? MINIMAX_TTS_WS_URLS.global : MINIMAX_TTS_WS_URLS.cn;
}

const ALLOWED_MINIMAX_MODELS: ReadonlySet<string> = new Set<TtsMinimaxModel>([
  "speech-2.8-turbo",
  "speech-2.8-hd",
]);

export interface MinimaxWebSocketLike {
  send(data: string): void;
  close(code?: number, data?: string): void;
  terminate?(): void;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: RawData, isBinary: boolean) => void): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeAllListeners?(): unknown;
}

export interface MinimaxTtsEngineOptions {
  getApiKey: () => string;
  wsUrl?: string;
  createWebSocket?: (url: string, headers: Record<string, string>) => MinimaxWebSocketLike;
  defaultTimeoutMs?: number;
}

interface MinimaxServerFrame {
  event?: unknown;
  is_final?: unknown;
  data?: {
    audio?: unknown;
    status?: unknown;
  };
  base_resp?: {
    status_code?: unknown;
    status_msg?: unknown;
  };
}

function mapStatusCodeToTtsError(statusCode: number | undefined): TtsEngineError {
  let code: TtsErrorCode = "tts_engine_error";
  let label = "MiniMax 语音合成失败";

  if (statusCode === 1004 || statusCode === 1001 || statusCode === 1027) {
    code = "tts_auth_failed";
    label = "MiniMax API Key 无效或无权限，请检查设置";
  } else if (statusCode === 1002 || statusCode === 1039 || statusCode === 2012) {
    code = "tts_rate_limited";
    label = "MiniMax 语音合成请求过于频繁或并发超限，请稍后再试";
  } else if (statusCode === 2013 || statusCode === 1000) {
    code = "tts_invalid_input";
    label = "MiniMax 语音合成参数不合法，请检查模型或音色 ID";
  } else if (statusCode === 1008) {
    code = "tts_engine_error";
    label = "MiniMax 账户余额不足，请前往控制台充值";
  }

  const suffix = statusCode !== undefined ? ` [${statusCode}]` : "";
  return new TtsEngineError(code, `${label}${suffix}`);
}

function hasValidMp3Header(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  if (buf.toString("ascii", 0, 3) === "ID3") return true;
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
}

function decodeHexAudioChunk(hex: string): Buffer | null {
  const cleaned = hex.trim();
  if (!cleaned) return Buffer.alloc(0);
  if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    return null;
  }
  return Buffer.from(cleaned, "hex");
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(String(data));
}

export class MinimaxTtsEngine implements TtsEngine {
  readonly id = "minimax" as const;
  private readonly wsUrl?: string;
  private readonly createWebSocket: (url: string, headers: Record<string, string>) => MinimaxWebSocketLike;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly options: MinimaxTtsEngineOptions) {
    this.wsUrl = options.wsUrl;
    this.createWebSocket =
      options.createWebSocket ??
      ((url, headers) => new WebSocket(url, { headers }));
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? resolveTimeoutPolicy({ stage: "external-http" }).totalMs;
  }

  async synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult> {
    const apiKey = this.options.getApiKey().trim();
    const voiceId = request.voiceId.trim();
    const model = request.model.trim() || DEFAULT_MINIMAX_TTS_MODEL;
    const text = request.text.trim();
    const format = request.format;

    if (!apiKey || !voiceId) {
      throw new TtsEngineError("tts_missing_config", "语音合成配置不完整，请先配置 API Key 和音色 ID");
    }
    if (!text) {
      throw new TtsEngineError("tts_invalid_input", "没有可朗读的文本内容");
    }
    if (format !== "mp3") {
      throw new TtsEngineError("tts_format_mismatch", "MiniMax 仅支持 MP3 音频格式");
    }
    if (!ALLOWED_MINIMAX_MODELS.has(model)) {
      throw new TtsEngineError("tts_invalid_input", "不支持的 MiniMax 模型，请选择 speech-2.8-turbo 或 speech-2.8-hd");
    }
    if (request.signal?.aborted) {
      throw new TtsEngineError("tts_cancelled", "语音合成已取消");
    }

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const expiry = new AbortController();
    const combined = request.signal ? AbortSignal.any([expiry.signal, request.signal]) : expiry.signal;

    return new Promise<TtsSynthesisResult>((resolve, reject) => {
      let settled = false;
      let taskStartSent = false;
      let taskContinueSent = false;
      const chunks: Buffer[] = [];

      const wsUrl = this.wsUrl ?? resolveMinimaxWsUrl(request.region);
      const ws = this.createWebSocket(wsUrl, {
        Authorization: `Bearer ${apiKey}`,
      });

      const alarm = setTimeout(() => {
        expiry.abort();
      }, timeoutMs);

      const cleanup = (): void => {
        clearTimeout(alarm);
        combined.removeEventListener("abort", onAbort);
        ws.removeAllListeners?.();
        // ws reports terminating a socket that never finished its handshake as an "error" on the next tick;
        // without a listener that would surface as an uncaught exception in main.
        ws.on("error", () => {});
      };

      const closeSocket = (terminate: boolean): void => {
        try {
          if (terminate && ws.terminate) {
            ws.terminate();
          } else {
            ws.close(1000);
          }
        } catch {
          // Ignore close errors during teardown.
        }
      };

      const fail = (err: TtsEngineError, terminate = true): void => {
        if (settled) return;
        settled = true;
        cleanup();
        closeSocket(terminate);
        reject(err);
      };

      const finishSuccess = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        closeSocket(false);

        const audio = Buffer.concat(chunks);
        if (!hasValidMp3Header(audio)) {
          reject(new TtsEngineError("tts_format_mismatch", "MiniMax 语音合成返回的音频数据不符合 MP3 格式"));
          return;
        }
        resolve({
          audio,
          format: "mp3",
          mimeType: "audio/mpeg",
        });
      };

      const sendTaskStart = (): void => {
        if (taskStartSent || settled) return;
        taskStartSent = true;
        ws.send(
          JSON.stringify({
            event: "task_start",
            model,
            voice_setting: {
              voice_id: voiceId,
              speed: 1.0,
              vol: 1.0,
              pitch: 0,
            },
            audio_setting: {
              sample_rate: 32000,
              bitrate: 128000,
              format: "mp3",
              channel: 1,
            },
          }),
        );
      };

      const sendTaskTextAndFinish = (): void => {
        if (taskContinueSent || settled) return;
        taskContinueSent = true;
        ws.send(
          JSON.stringify({
            event: "task_continue",
            text,
          }),
        );
        ws.send(
          JSON.stringify({
            event: "task_finish",
          }),
        );
      };

      const onAbort = (): void => {
        if (request.signal?.aborted) {
          fail(new TtsEngineError("tts_cancelled", "语音合成已取消"), true);
        } else {
          fail(new TtsEngineError("tts_timeout", "MiniMax 语音合成请求超时"), true);
        }
      };

      combined.addEventListener("abort", onAbort, { once: true });

      ws.on("open", () => {
        // MiniMax t2a_v2 emits `connected_success` after WS open; wait for it before task_start.
      });

      ws.on("message", (data, isBinary) => {
        if (settled) return;

        if (isBinary) {
          const buf = rawDataToBuffer(data);
          if (buf.length > 0) {
            chunks.push(buf);
          }
          return;
        }

        let frame: MinimaxServerFrame;
        try {
          frame = JSON.parse(rawDataToBuffer(data).toString("utf8")) as MinimaxServerFrame;
        } catch {
          fail(new TtsEngineError("tts_engine_error", "MiniMax 返回了无法解析的响应帧"));
          return;
        }

        const statusCode =
          typeof frame.base_resp?.status_code === "number" ? frame.base_resp.status_code : undefined;
        if (frame.event === "task_failed" || (statusCode !== undefined && statusCode !== 0)) {
          fail(mapStatusCodeToTtsError(statusCode));
          return;
        }

        if (frame.event === "connected_success") {
          sendTaskStart();
          return;
        }

        if (frame.event === "task_started") {
          sendTaskTextAndFinish();
          return;
        }

        if (typeof frame.data?.audio === "string" && frame.data.audio.length > 0) {
          const decoded = decodeHexAudioChunk(frame.data.audio);
          if (!decoded) {
            fail(new TtsEngineError("tts_format_mismatch", "MiniMax 返回了无效的十六进制音频数据"));
            return;
          }
          if (decoded.length > 0) {
            chunks.push(decoded);
          }
        }

        if (frame.event === "task_finished") {
          finishSuccess();
        }
      });

      ws.on("close", () => {
        if (settled) return;
        if (request.signal?.aborted) {
          fail(new TtsEngineError("tts_cancelled", "语音合成已取消"), false);
          return;
        }
        if (expiry.signal.aborted) {
          fail(new TtsEngineError("tts_timeout", "MiniMax 语音合成请求超时"), false);
          return;
        }
        fail(new TtsEngineError("tts_network_error", "MiniMax 语音合成连接意外中断"), false);
      });

      ws.on("error", () => {
        if (settled) return;
        fail(new TtsEngineError("tts_network_error", "MiniMax 语音合成网络请求失败"), true);
      });
    });
  }
}
