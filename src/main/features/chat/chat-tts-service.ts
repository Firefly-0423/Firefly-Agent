import { randomUUID } from "node:crypto";
import type { ChatMessage, ChatSession } from "../../../shared/chat-types";
import type {
  TtsAudioFormat,
  TtsEngineId,
  TtsErrorCode,
  TtsMinimaxRegion,
  TtsPlaybackEvent,
  TtsPlayMessageRequest,
  TtsPreviewRequest,
  TtsStopRequest,
  TtsSynthesizeResponse,
  TtsStopResponse,
} from "../../../shared/tts-types";
import { logger, LogTag } from "../../base/logging/logger";
import type { TtsSettings } from "../../platform/settings/tts-settings";
import type { TtsAudioCache, TtsCacheKeyInput } from "../../platform/speech/tts/tts-cache";
import { TtsEngineError, type TtsEngine } from "../../platform/speech/tts/tts-engine";
import { markdownToSpeechText, TTS_TEXT_CONVERTER_VERSION } from "./tts-text";

export const DEFAULT_TTS_PREVIEW_TEXT = "你好，我是流萤，很高兴见到你。";

interface ActiveSeat {
  ownerId: number;
  playbackId: string;
  generation: number;
  abort: AbortController;
  protectedDigest?: string;
}

export interface ChatTtsServiceDeps {
  getSettings: () => TtsSettings;
  getEngine: (engineId: TtsEngineId) => TtsEngine;
  /** The session as the user sees it, with formal replies projected from the transcript. */
  getSession: (sessionId: string) => ChatSession | null | Promise<ChatSession | null>;
  cache?: TtsAudioCache;
  notifyEvent?: (ownerId: number, event: TtsPlaybackEvent) => void;
  createPlaybackId?: () => string;
}

function isFormalAssistantMessage(message: ChatMessage): boolean {
  if (message.role !== "model") return false;
  if (message.sSettlement) {
    return message.sSettlement.state === "success";
  }
  if (message.runSnapshot) {
    return message.runSnapshot.status === "terminal" && message.runSnapshot.terminalStatus === "success";
  }
  return true;
}

function toErrorResult(
  code: TtsErrorCode,
  message: string,
  playbackId?: string,
  generation?: number,
): TtsSynthesizeResponse {
  return { ok: false, code, message, playbackId, generation };
}

export class ChatTtsService {
  private activeSeat: ActiveSeat | null = null;
  /** The newest request still looking up its session; an older one must not take the seat after it. */
  private pendingRequest: { ticket: number; ownerId: number } | null = null;
  private nextTicket = 0;
  private readonly createPlaybackId: () => string;

  constructor(private readonly deps: ChatTtsServiceDeps) {
    this.createPlaybackId = deps.createPlaybackId ?? (() => randomUUID());
  }

  getActivePlaybackId(): string | null {
    return this.activeSeat?.playbackId ?? null;
  }

  async playMessage(ownerId: number, request: unknown): Promise<TtsSynthesizeResponse> {
    const req = (request && typeof request === "object" ? request : {}) as Partial<TtsPlayMessageRequest>;
    const sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
    const messageId = typeof req.messageId === "string" ? req.messageId.trim() : "";
    const generation = typeof req.generation === "number" && Number.isFinite(req.generation) ? req.generation : 0;

    if (!sessionId || !messageId) {
      return toErrorResult("tts_invalid_input", "缺少会话或消息标识", undefined, generation);
    }

    const settings = this.deps.getSettings();
    if (!settings.enabled) {
      return toErrorResult("tts_disabled", "语音合成总开关未开启", undefined, generation);
    }

    const ticket = ++this.nextTicket;
    this.pendingRequest = { ticket, ownerId };
    const session = await this.deps.getSession(sessionId);
    if (this.pendingRequest?.ticket !== ticket) {
      return toErrorResult("tts_cancelled", "语音合成已取消", undefined, generation);
    }
    if (!session) {
      this.pendingRequest = null;
      return toErrorResult("tts_message_not_found", "找不到对应的对话记录", undefined, generation);
    }

    if (settings.modes[session.mode] === "off") {
      this.pendingRequest = null;
      return toErrorResult("tts_mode_disabled", "当前模式未开启语音朗读", undefined, generation);
    }

    const message = session.messages.find((entry) => entry.id === messageId);
    if (!message || !isFormalAssistantMessage(message)) {
      this.pendingRequest = null;
      return toErrorResult("tts_message_not_found", "仅支持朗读已完成的正式助手回复", undefined, generation);
    }

    const speechText = markdownToSpeechText(message.content);
    if (!speechText) {
      this.pendingRequest = null;
      return toErrorResult("tts_invalid_input", "该消息没有可朗读的文本内容", undefined, generation);
    }

    const engineConfig = settings[settings.engine];
    const region: TtsMinimaxRegion | undefined = settings.engine === "minimax" ? settings.minimax.region : undefined;
    const keyInput: TtsCacheKeyInput = {
      sessionId,
      messageId,
      text: speechText,
      engineId: settings.engine,
      model: engineConfig.model,
      voiceId: engineConfig.voiceId,
      format: engineConfig.format,
      region: region ?? "",
      textConversionVersion: TTS_TEXT_CONVERTER_VERSION,
    };

    if (this.deps.cache) {
      try {
        const hit = await this.deps.cache.get(keyInput);
        if (this.pendingRequest?.ticket !== ticket) {
          return toErrorResult("tts_cancelled", "语音合成已取消", undefined, generation);
        }
        if (hit) {
          this.pendingRequest = null;
          this.preemptPreviousSeat(ownerId);
          const playbackId = this.createPlaybackId();
          const abort = new AbortController();
          const seat: ActiveSeat = { ownerId, playbackId, generation, abort, protectedDigest: hit.digest };
          this.activeSeat = seat;
          this.deps.cache.protect(hit.digest);
          logger.info(LogTag.Runtime, "tts.cache.hit", {
            playbackId,
            engine: settings.engine,
            format: hit.format,
            bytes: hit.audio.byteLength,
          });
          return {
            ok: true,
            playbackId,
            generation,
            format: hit.format,
            mimeType: hit.mimeType,
            audioBytes: new Uint8Array(hit.audio),
          };
        }
      } catch (error) {
        if (this.pendingRequest?.ticket !== ticket) {
          return toErrorResult("tts_cancelled", "语音合成已取消", undefined, generation);
        }
        logger.warn(LogTag.Runtime, "tts.cache.read_failed", {
          engine: settings.engine,
          error: error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : "unknown",
        });
      }
    }

    if (this.pendingRequest?.ticket !== ticket) {
      return toErrorResult("tts_cancelled", "语音合成已取消", undefined, generation);
    }
    this.pendingRequest = null;

    return this.synthesizeForSeat(
      ownerId,
      generation,
      {
        engineId: settings.engine,
        text: speechText,
        voiceId: engineConfig.voiceId,
        model: engineConfig.model,
        format: engineConfig.format,
        region,
      },
      keyInput,
    );
  }

  async preview(ownerId: number, request: unknown): Promise<TtsSynthesizeResponse> {
    const req = (request && typeof request === "object" ? request : {}) as Partial<TtsPreviewRequest>;
    const generation = typeof req.generation === "number" && Number.isFinite(req.generation) ? req.generation : 0;
    const settings = this.deps.getSettings();
    const engineId: TtsEngineId =
      req.engine === "minimax" || req.engine === "mossland" ? req.engine : settings.engine;
    const engineConfig = settings[engineId];

    const rawText = typeof req.text === "string" ? req.text.trim() : "";
    const text = rawText || DEFAULT_TTS_PREVIEW_TEXT;
    const voiceId = typeof req.voiceId === "string" && req.voiceId.trim() ? req.voiceId.trim() : engineConfig.voiceId;
    const model = typeof req.model === "string" && req.model.trim() ? req.model.trim() : engineConfig.model;
    const format: TtsAudioFormat = req.format === "mp3" || req.format === "wav" ? req.format : engineConfig.format;
    const region: TtsMinimaxRegion | undefined =
      engineId === "minimax"
        ? req.region === "global" || req.region === "cn"
          ? req.region
          : settings.minimax.region
        : undefined;

    this.pendingRequest = null;
    return this.synthesizeForSeat(ownerId, generation, { engineId, text, voiceId, model, format, region });
  }

  stop(ownerId: number, request?: unknown): TtsStopResponse {
    const req = (request && typeof request === "object" ? request : {}) as Partial<TtsStopRequest>;
    if (this.pendingRequest?.ownerId === ownerId) this.pendingRequest = null;
    const seat = this.activeSeat;
    if (!seat || seat.ownerId !== ownerId) {
      return { ok: true };
    }
    if (typeof req.playbackId === "string" && req.playbackId && req.playbackId !== seat.playbackId) {
      return { ok: true };
    }
    this.activeSeat = null;
    this.releaseSeatProtection(seat);
    seat.abort.abort();
    return { ok: true };
  }

  cancelOwner(ownerId: number): void {
    if (this.pendingRequest?.ownerId === ownerId) this.pendingRequest = null;
    const seat = this.activeSeat;
    if (!seat || seat.ownerId !== ownerId) return;
    this.activeSeat = null;
    this.releaseSeatProtection(seat);
    seat.abort.abort();
    this.deps.notifyEvent?.(ownerId, {
      type: "stopped",
      playbackId: seat.playbackId,
      reason: "owner-cancelled",
    });
  }

  cancelAll(): void {
    this.pendingRequest = null;
    const seat = this.activeSeat;
    if (!seat) return;
    this.activeSeat = null;
    this.releaseSeatProtection(seat);
    seat.abort.abort();
    this.deps.notifyEvent?.(seat.ownerId, {
      type: "stopped",
      playbackId: seat.playbackId,
      reason: "cancelled",
    });
  }

  private releaseSeatProtection(seat: ActiveSeat | null): void {
    if (seat?.protectedDigest && this.deps.cache) {
      try {
        this.deps.cache.unprotect(seat.protectedDigest);
      } catch {
        // Ignore unprotect errors during teardown/preemption
      }
      seat.protectedDigest = undefined;
    }
  }

  private preemptPreviousSeat(nextOwnerId: number): void {
    const previous = this.activeSeat;
    if (!previous) return;
    this.activeSeat = null;
    this.releaseSeatProtection(previous);
    previous.abort.abort();
    if (previous.ownerId !== nextOwnerId) {
      this.deps.notifyEvent?.(previous.ownerId, {
        type: "preempted",
        playbackId: previous.playbackId,
        reason: "preempted",
      });
    }
  }

  private async synthesizeForSeat(
    ownerId: number,
    generation: number,
    params: { engineId: TtsEngineId; text: string; voiceId: string; model: string; format: TtsAudioFormat; region?: TtsMinimaxRegion },
    cacheKeyInput?: TtsCacheKeyInput,
  ): Promise<TtsSynthesizeResponse> {
    this.preemptPreviousSeat(ownerId);

    const playbackId = this.createPlaybackId();
    const abort = new AbortController();
    const seat: ActiveSeat = { ownerId, playbackId, generation, abort };
    this.activeSeat = seat;

    const engine = this.deps.getEngine(params.engineId);
    const startedAt = Date.now();

    try {
      const result = await engine.synthesize({
        text: params.text,
        voiceId: params.voiceId,
        model: params.model,
        format: params.format,
        ...(params.region ? { region: params.region } : {}),
        signal: abort.signal,
      });

      if (abort.signal.aborted || this.activeSeat?.playbackId !== playbackId) {
        return toErrorResult("tts_cancelled", "语音合成已取消", playbackId, generation);
      }

      if (cacheKeyInput && this.deps.cache) {
        try {
          const putResult = await this.deps.cache.put(cacheKeyInput, result.audio, result.mimeType);
          if (putResult.published && !abort.signal.aborted && this.activeSeat?.playbackId === playbackId) {
            this.activeSeat.protectedDigest = putResult.digest;
            this.deps.cache.protect(putResult.digest);
          }
        } catch (cacheError) {
          logger.warn(LogTag.Runtime, "tts.cache.write_failed", {
            playbackId,
            engine: engine.id,
            error: cacheError instanceof Error ? ((cacheError as NodeJS.ErrnoException).code ?? cacheError.name) : "unknown",
          });
        }
        // Checked after both outcomes of the write: a request superseded while the
        // write was pending must not play, whether the write succeeded or failed.
        if (abort.signal.aborted || this.activeSeat?.playbackId !== playbackId) {
          return toErrorResult("tts_cancelled", "语音合成已取消", playbackId, generation);
        }
      }

      logger.info(LogTag.Runtime, "tts.synthesize.ok", {
        playbackId,
        engine: engine.id,
        format: result.format,
        bytes: result.audio.byteLength,
        durationMs: Date.now() - startedAt,
      });

      return {
        ok: true,
        playbackId,
        generation,
        format: result.format,
        mimeType: result.mimeType,
        audioBytes: new Uint8Array(result.audio),
      };
    } catch (error) {
      if (this.activeSeat?.playbackId === playbackId) {
        this.releaseSeatProtection(this.activeSeat);
        this.activeSeat = null;
      }

      const code: TtsErrorCode = error instanceof TtsEngineError ? error.code : "tts_engine_error";
      const message = error instanceof TtsEngineError ? error.message : "语音合成失败，请稍后重试";

      logger.warn(LogTag.Runtime, "tts.synthesize.failed", {
        playbackId,
        engine: engine.id,
        code,
        durationMs: Date.now() - startedAt,
      });

      return toErrorResult(code, message, playbackId, generation);
    }
  }
}
