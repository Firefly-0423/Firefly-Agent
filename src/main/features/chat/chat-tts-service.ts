import { randomUUID } from "node:crypto";
import type { ChatMessage, ChatSession, ConversationMode } from "../../../shared/chat-types";
import type {
  TtsAudioFormat,
  TtsEngineId,
  TtsErrorCode,
  TtsMinimaxRegion,
  TtsPlaybackEvent,
  TtsPlayMessageRequest,
  TtsPreviewRequest,
  TtsReadGranularity,
  TtsStopRequest,
  TtsSynthesizeResponse,
  TtsStopResponse,
} from "../../../shared/tts-types";
import { logger, LogTag } from "../../base/logging/logger";
import type { TtsSettings } from "../../platform/settings/tts-settings";
import type { TtsAudioCache, TtsCacheKeyInput } from "../../platform/speech/tts/tts-cache";
import { TtsEngineError, type TtsEngine } from "../../platform/speech/tts/tts-engine";
import { TtsSegmenter, segmentMarkdownForSpeech } from "./tts-segmenter";
import { TTS_TEXT_CONVERTER_VERSION } from "./tts-text";

export const DEFAULT_TTS_PREVIEW_TEXT = "你好，我是流萤，很高兴见到你。";

interface ActiveSeat {
  ownerId: number;
  playbackId: string;
  generation: number;
  abort: AbortController;
  protectedDigests: string[];
}

interface ActiveAutoReadRun {
  ownerId: number;
  sessionId: string;
  runId: string;
  mode: ConversationMode;
  playbackId: string;
  abort: AbortController;
  segmenter: TtsSegmenter;
  pendingSegments: string[];
  processing: boolean;
  drainPromise: Promise<void> | null;
  nextSegmentIndex: number;
  emittedSegments: number;
  finished: boolean;
  failed: boolean;
  protectedDigests: string[];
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
  private activeAutoRead: ActiveAutoReadRun | null = null;
  /** Each window's latest auto-read run, named in stop replies so late segments can be dropped. */
  private readonly lastAutoRunIdByOwner = new Map<number, string>();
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

  getPendingSegmentCount(runId?: string): number {
    const run = this.activeAutoRead;
    if (!run || run.failed || run.abort.signal.aborted) return 0;
    if (runId !== undefined && run.runId !== runId) return 0;
    return run.pendingSegments.length;
  }

  startAutoReadRun(params: {
    ownerId: number;
    sessionId: string;
    runId: string;
    mode: ConversationMode;
  }): boolean {
    const settings = this.deps.getSettings();
    if (!settings.enabled || settings.modes[params.mode] !== "auto") {
      return false;
    }

    this.pendingRequest = null;
    this.preemptPreviousSeat(params.ownerId);
    this.lastAutoRunIdByOwner.set(params.ownerId, params.runId);

    const granularity = (settings as { granularity?: TtsReadGranularity }).granularity ?? "sentence";
    const playbackId = this.createPlaybackId();
    const abort = new AbortController();
    this.activeSeat = { ownerId: params.ownerId, playbackId, generation: 0, abort, protectedDigests: [] };
    this.activeAutoRead = {
      ownerId: params.ownerId,
      sessionId: params.sessionId,
      runId: params.runId,
      mode: params.mode,
      playbackId,
      abort,
      segmenter: new TtsSegmenter({ granularity }),
      pendingSegments: [],
      processing: false,
      drainPromise: null,
      nextSegmentIndex: 0,
      emittedSegments: 0,
      finished: false,
      failed: false,
      protectedDigests: [],
    };
    this.deps.notifyEvent?.(params.ownerId, {
      type: "started",
      playbackId,
      runId: params.runId,
      sessionId: params.sessionId,
    });
    return true;
  }

  pushAutoReadDelta(runId: string, delta: string): void {
    const run = this.activeAutoRead;
    if (!run || run.runId !== runId || run.abort.signal.aborted || run.failed || run.finished) {
      return;
    }
    const segments = run.segmenter.push(delta);
    if (segments.length === 0) return;
    run.pendingSegments.push(...segments);
    void this.ensureAutoReadDrain(run);
  }

  async finishAutoReadRun(runId: string): Promise<void> {
    const run = this.activeAutoRead;
    if (!run || run.runId !== runId || run.abort.signal.aborted || run.failed || run.finished) {
      return;
    }
    run.finished = true;
    const tail = run.segmenter.finish();
    if (tail.length > 0) {
      run.pendingSegments.push(...tail);
    }
    await this.ensureAutoReadDrain(run);
    // A run whose reply had no readable text (e.g. only images) still emits `started`,
    // so it must also end, or the renderer stays in a synthesizing state forever.
    if (
      this.activeAutoRead === run &&
      !run.failed &&
      !run.abort.signal.aborted &&
      run.pendingSegments.length === 0 &&
      run.emittedSegments === 0
    ) {
      this.clearAutoReadRun(run, "no-readable-content", true);
    }
  }

  abortAutoReadRun(runId: string): void {
    const run = this.activeAutoRead;
    if (!run || run.runId !== runId) return;
    this.clearAutoReadRun(run, "run-aborted", true);
  }

  private clearAutoReadRun(run: ActiveAutoReadRun, reason: string, notify: boolean): void {
    run.pendingSegments.length = 0;
    run.failed = true;
    this.releaseAutoReadProtections(run);
    if (this.activeAutoRead === run) {
      this.activeAutoRead = null;
    }
    if (this.activeSeat?.playbackId === run.playbackId) {
      this.releaseSeatProtection(this.activeSeat);
      this.activeSeat = null;
    }
    run.abort.abort();
    if (notify) {
      this.deps.notifyEvent?.(run.ownerId, {
        type: "stopped",
        playbackId: run.playbackId,
        runId: run.runId,
        reason,
      });
    }
  }

  private releaseAutoReadProtections(run: ActiveAutoReadRun): void {
    if (!this.deps.cache || run.protectedDigests.length === 0) {
      run.protectedDigests.length = 0;
      return;
    }
    for (const digest of run.protectedDigests) {
      try {
        this.deps.cache.unprotect(digest);
      } catch {
        // Ignore unprotect errors during teardown/preemption
      }
    }
    run.protectedDigests.length = 0;
  }

  private ensureAutoReadDrain(run: ActiveAutoReadRun): Promise<void> {
    if (run.drainPromise) return run.drainPromise;
    run.drainPromise = this.drainAutoReadQueue(run).finally(() => {
      run.drainPromise = null;
      if (
        !run.failed &&
        !run.abort.signal.aborted &&
        this.activeAutoRead === run &&
        run.pendingSegments.length > 0
      ) {
        void this.ensureAutoReadDrain(run);
      }
    });
    return run.drainPromise;
  }

  private async drainAutoReadQueue(run: ActiveAutoReadRun): Promise<void> {
    if (run.processing) return;
    run.processing = true;
    try {
      while (run.pendingSegments.length > 0) {
        if (run.abort.signal.aborted || run.failed || this.activeAutoRead !== run) {
          run.pendingSegments.length = 0;
          break;
        }

        const text = run.pendingSegments.shift()!;
        const settings = this.deps.getSettings();
        if (!settings.enabled || settings.modes[run.mode] !== "auto") {
          this.clearAutoReadRun(run, "mode-disabled", true);
          break;
        }

        const segmentIndex = run.nextSegmentIndex++;
        const engineId = settings.engine;
        const engineConfig = settings[engineId];
        const region: TtsMinimaxRegion | undefined = engineId === "minimax" ? settings.minimax.region : undefined;
        const keyInput: TtsCacheKeyInput = {
          sessionId: run.sessionId,
          messageId: run.runId,
          text,
          engineId,
          model: engineConfig.model,
          voiceId: engineConfig.voiceId,
          format: engineConfig.format,
          region: region ?? "",
          textConversionVersion: TTS_TEXT_CONVERTER_VERSION,
        };

        if (this.deps.cache) {
          try {
            const hit = await this.deps.cache.get(keyInput);
            if (run.abort.signal.aborted || run.failed || this.activeAutoRead !== run) {
              run.pendingSegments.length = 0;
              break;
            }
            if (hit) {
              this.deps.cache.protect(hit.digest);
              run.protectedDigests.push(hit.digest);
              run.emittedSegments += 1;
              this.deps.notifyEvent?.(run.ownerId, {
                type: "segment",
                playbackId: run.playbackId,
                runId: run.runId,
                sessionId: run.sessionId,
                segmentIndex,
                format: hit.format,
                mimeType: hit.mimeType,
                audioBytes: new Uint8Array(hit.audio),
              });
              continue;
            }
          } catch (error) {
            if (run.abort.signal.aborted || run.failed || this.activeAutoRead !== run) {
              run.pendingSegments.length = 0;
              break;
            }
            logger.warn(LogTag.Runtime, "tts.cache.read_failed", {
              engine: engineId,
              error: error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : "unknown",
            });
          }
        }

        const engine = this.deps.getEngine(engineId);
        const startedAt = Date.now();
        try {
          const result = await engine.synthesize({
            text,
            voiceId: engineConfig.voiceId,
            model: engineConfig.model,
            format: engineConfig.format,
            ...(region ? { region } : {}),
            signal: run.abort.signal,
          });

          if (run.abort.signal.aborted || run.failed || this.activeAutoRead !== run) {
            run.pendingSegments.length = 0;
            break;
          }

          if (this.deps.cache) {
            try {
              const putResult = await this.deps.cache.put(keyInput, result.audio, result.mimeType);
              if (putResult.published && !run.abort.signal.aborted && this.activeAutoRead === run) {
                this.deps.cache.protect(putResult.digest);
                run.protectedDigests.push(putResult.digest);
              }
            } catch (cacheError) {
              logger.warn(LogTag.Runtime, "tts.cache.write_failed", {
                playbackId: run.playbackId,
                engine: engine.id,
                error: cacheError instanceof Error ? ((cacheError as NodeJS.ErrnoException).code ?? cacheError.name) : "unknown",
              });
            }
            if (run.abort.signal.aborted || run.failed || this.activeAutoRead !== run) {
              run.pendingSegments.length = 0;
              break;
            }
          }

          logger.info(LogTag.Runtime, "tts.synthesize.ok", {
            playbackId: run.playbackId,
            engine: engine.id,
            format: result.format,
            bytes: result.audio.byteLength,
            durationMs: Date.now() - startedAt,
          });

          run.emittedSegments += 1;
          this.deps.notifyEvent?.(run.ownerId, {
            type: "segment",
            playbackId: run.playbackId,
            runId: run.runId,
            sessionId: run.sessionId,
            segmentIndex,
            format: result.format,
            mimeType: result.mimeType,
            audioBytes: new Uint8Array(result.audio),
          });
        } catch (error) {
          run.pendingSegments.length = 0;
          run.failed = true;
          this.releaseAutoReadProtections(run);
          if (this.activeAutoRead === run) {
            this.activeAutoRead = null;
          }
          if (this.activeSeat?.playbackId === run.playbackId) {
            this.releaseSeatProtection(this.activeSeat);
            this.activeSeat = null;
          }

          if (run.abort.signal.aborted) {
            break;
          }

          const code: TtsErrorCode = error instanceof TtsEngineError ? error.code : "tts_engine_error";
          const message = error instanceof TtsEngineError ? error.message : "语音合成失败，请稍后重试";
          logger.warn(LogTag.Runtime, "tts.synthesize.failed", {
            playbackId: run.playbackId,
            engine: engine.id,
            code,
            durationMs: Date.now() - startedAt,
          });
          this.deps.notifyEvent?.(run.ownerId, {
            type: "error",
            playbackId: run.playbackId,
            runId: run.runId,
            sessionId: run.sessionId,
            code,
            message,
          });
          break;
        }
      }
    } finally {
      run.processing = false;
    }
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

    const granularity: TtsReadGranularity =
      (settings as { granularity?: TtsReadGranularity }).granularity ?? "sentence";
    const segments = segmentMarkdownForSpeech(message.content, { granularity });
    if (segments.length === 0) {
      this.pendingRequest = null;
      return toErrorResult("tts_invalid_input", "该消息没有可朗读的文本内容", undefined, generation);
    }

    if (this.pendingRequest?.ticket !== ticket) {
      return toErrorResult("tts_cancelled", "语音合成已取消", undefined, generation);
    }
    this.pendingRequest = null;

    this.preemptPreviousSeat(ownerId);
    const playbackId = this.createPlaybackId();
    const abort = new AbortController();
    const seat: ActiveSeat = { ownerId, playbackId, generation, abort, protectedDigests: [] };
    this.activeSeat = seat;

    const engineId = settings.engine;
    const engineConfig = settings[engineId];
    const region: TtsMinimaxRegion | undefined = engineId === "minimax" ? settings.minimax.region : undefined;
    const engine = this.deps.getEngine(engineId);

    let firstSegment: { format: TtsAudioFormat; mimeType: string; audioBytes: Uint8Array } | null = null;

    for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
      if (abort.signal.aborted || this.activeSeat?.playbackId !== playbackId) {
        return toErrorResult("tts_cancelled", "语音合成已取消", playbackId, generation);
      }

      const segmentText = segments[segmentIndex]!;
      const keyInput: TtsCacheKeyInput = {
        sessionId,
        messageId,
        text: segmentText,
        engineId,
        model: engineConfig.model,
        voiceId: engineConfig.voiceId,
        format: engineConfig.format,
        region: region ?? "",
        textConversionVersion: TTS_TEXT_CONVERTER_VERSION,
      };

      if (this.deps.cache) {
        try {
          const hit = await this.deps.cache.get(keyInput);
          if (abort.signal.aborted || this.activeSeat?.playbackId !== playbackId) {
            return toErrorResult("tts_cancelled", "语音合成已取消", playbackId, generation);
          }
          if (hit) {
            this.deps.cache.protect(hit.digest);
            seat.protectedDigests.push(hit.digest);
            logger.info(LogTag.Runtime, "tts.cache.hit", {
              playbackId,
              engine: engineId,
              format: hit.format,
              bytes: hit.audio.byteLength,
            });
            const audioBytes = new Uint8Array(hit.audio);
            if (!firstSegment) {
              firstSegment = { format: hit.format, mimeType: hit.mimeType, audioBytes };
            }
            this.deps.notifyEvent?.(ownerId, {
              type: "segment",
              playbackId,
              runId: playbackId,
              sessionId,
              messageId,
              generation,
              segmentIndex,
              format: hit.format,
              mimeType: hit.mimeType,
              audioBytes,
            });
            continue;
          }
        } catch (error) {
          if (abort.signal.aborted || this.activeSeat?.playbackId !== playbackId) {
            return toErrorResult("tts_cancelled", "语音合成已取消", playbackId, generation);
          }
          logger.warn(LogTag.Runtime, "tts.cache.read_failed", {
            engine: engineId,
            error: error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : "unknown",
          });
        }
      }

      const startedAt = Date.now();
      try {
        const result = await engine.synthesize({
          text: segmentText,
          voiceId: engineConfig.voiceId,
          model: engineConfig.model,
          format: engineConfig.format,
          ...(region ? { region } : {}),
          signal: abort.signal,
        });

        if (abort.signal.aborted || this.activeSeat?.playbackId !== playbackId) {
          return toErrorResult("tts_cancelled", "语音合成已取消", playbackId, generation);
        }

        if (this.deps.cache) {
          try {
            const putResult = await this.deps.cache.put(keyInput, result.audio, result.mimeType);
            if (putResult.published && !abort.signal.aborted && this.activeSeat?.playbackId === playbackId) {
              this.deps.cache.protect(putResult.digest);
              seat.protectedDigests.push(putResult.digest);
            }
          } catch (cacheError) {
            logger.warn(LogTag.Runtime, "tts.cache.write_failed", {
              playbackId,
              engine: engine.id,
              error: cacheError instanceof Error ? ((cacheError as NodeJS.ErrnoException).code ?? cacheError.name) : "unknown",
            });
          }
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

        const audioBytes = new Uint8Array(result.audio);
        if (!firstSegment) {
          firstSegment = { format: result.format, mimeType: result.mimeType, audioBytes };
        }
        this.deps.notifyEvent?.(ownerId, {
          type: "segment",
          playbackId,
          runId: playbackId,
          sessionId,
          messageId,
          generation,
          segmentIndex,
          format: result.format,
          mimeType: result.mimeType,
          audioBytes,
        });
      } catch (error) {
        if (this.activeSeat?.playbackId === playbackId) {
          this.releaseSeatProtection(this.activeSeat);
          this.activeSeat = null;
        }

        if (abort.signal.aborted) {
          return toErrorResult("tts_cancelled", "语音合成已取消", playbackId, generation);
        }

        const code: TtsErrorCode = error instanceof TtsEngineError ? error.code : "tts_engine_error";
        const messageText = error instanceof TtsEngineError ? error.message : "语音合成失败，请稍后重试";

        logger.warn(LogTag.Runtime, "tts.synthesize.failed", {
          playbackId,
          engine: engine.id,
          code,
          durationMs: Date.now() - startedAt,
        });

        return toErrorResult(code, messageText, playbackId, generation);
      }
    }

    return {
      ok: true,
      playbackId,
      generation,
      format: firstSegment!.format,
      mimeType: firstSegment!.mimeType,
      audioBytes: firstSegment!.audioBytes,
    };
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
    if (seat?.ownerId === ownerId && typeof req.playbackId === "string" && req.playbackId && req.playbackId !== seat.playbackId) {
      return { ok: true };
    }
    const lastAutoRunId = this.lastAutoRunIdByOwner.get(ownerId);
    const reply: TtsStopResponse = lastAutoRunId ? { ok: true, stoppedRunId: lastAutoRunId } : { ok: true };
    if (!seat || seat.ownerId !== ownerId) {
      return reply;
    }
    if (this.activeAutoRead?.playbackId === seat.playbackId) {
      this.clearAutoReadRun(this.activeAutoRead, "stopped", false);
    } else {
      this.activeSeat = null;
      this.releaseSeatProtection(seat);
      seat.abort.abort();
    }
    return reply;
  }

  cancelOwner(ownerId: number): void {
    this.lastAutoRunIdByOwner.delete(ownerId);
    if (this.pendingRequest?.ownerId === ownerId) this.pendingRequest = null;
    const seat = this.activeSeat;
    if (!seat || seat.ownerId !== ownerId) return;
    if (this.activeAutoRead?.playbackId === seat.playbackId) {
      this.clearAutoReadRun(this.activeAutoRead, "owner-cancelled", true);
      return;
    }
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
    if (this.activeAutoRead?.playbackId === seat.playbackId) {
      this.clearAutoReadRun(this.activeAutoRead, "cancelled", true);
      return;
    }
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
    if (!seat || !this.deps.cache || seat.protectedDigests.length === 0) {
      if (seat) seat.protectedDigests.length = 0;
      return;
    }
    for (const digest of seat.protectedDigests) {
      try {
        this.deps.cache.unprotect(digest);
      } catch {
        // Ignore unprotect errors during teardown/preemption
      }
    }
    seat.protectedDigests.length = 0;
  }

  private preemptPreviousSeat(nextOwnerId: number): void {
    const previous = this.activeSeat;
    if (!previous) return;
    if (this.activeAutoRead?.playbackId === previous.playbackId) {
      const autoRun = this.activeAutoRead;
      autoRun.pendingSegments.length = 0;
      autoRun.failed = true;
      this.releaseAutoReadProtections(autoRun);
      this.activeAutoRead = null;
    }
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
    const seat: ActiveSeat = { ownerId, playbackId, generation, abort, protectedDigests: [] };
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
            this.activeSeat.protectedDigests.push(putResult.digest);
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
