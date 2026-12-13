import type { ChatTtsApi, TtsPlaybackEvent, TtsPlaybackState } from "../../../../../shared/tts-types";
import { TtsAudioPlayer } from "../../../../shared/tts-audio-player";

export interface ChatTtsSnapshot {
  activeMessageId: string | null;
  /** True while an automatic read of the current run's answer owns the player. */
  autoReading: boolean;
  state: TtsPlaybackState;
  errorMessage: string | null;
  autoReadErrorSessionId?: string;
}

export class ChatTtsController {
  private readonly player = new TtsAudioPlayer();
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private activeMessageId: string | null = null;
  private activePlaybackId: string | undefined;
  private activeAutoRunId: string | null = null;
  private activeAutoSessionId: string | null = null;
  private autoReadErrorSessionId: string | undefined;
  /** The auto-read run whose queue just drained; Main may still be synthesizing its next segment. */
  private drainedAutoRunId: string | null = null;
  private drainedAutoPlaybackId: string | null = null;
  private manualPlaybackPending = false;
  private manualSegmentsReceived = false;
  private currentSessionId: string | null = null;
  private readonly cancelledRunIds = new Set<string>();
  private queuedSegments: Array<{
    runId: string;
    playbackId: string;
    mimeType: string;
    audioBytes: Uint8Array;
  }> = [];
  private state: TtsPlaybackState = "idle";
  private errorMessage: string | null = null;
  private snapshot: ChatTtsSnapshot = { activeMessageId: null, autoReading: false, state: "idle", errorMessage: null };
  private unsubscribeEvent: (() => void) | null = null;
  private dispatchEvent: ((event: TtsPlaybackEvent) => void) | null = null;
  /**
   * Stops sent to Main and not yet answered. Main may already have sent the stopped run's next
   * event, so events from runs not playing here wait until the reply names that run.
   */
  private stopsInFlight = 0;
  private heldAutoEvents: TtsPlaybackEvent[] = [];

  constructor(private readonly getApi: () => ChatTtsApi | undefined = () => window.chatTts) {}

  setActiveSessionId(sessionId: string | null): void {
    if (this.currentSessionId === sessionId) return;
    this.currentSessionId = sessionId;
    this.stop();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.ensureEventSubscription();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ChatTtsSnapshot => this.snapshot;

  ensureSubscribed(): void {
    this.ensureEventSubscription();
  }

  private ensureEventSubscription(): void {
    if (this.unsubscribeEvent) return;
    const api = this.getApi();
    if (!api?.onEvent) return;
    const handle = (event: TtsPlaybackEvent): void => {
      if (event.type === "preempted" || event.type === "stopped") {
        if (event.runId) {
          this.cancelledRunIds.add(event.runId);
        }
        if (
          (!event.playbackId || event.playbackId === this.activePlaybackId) &&
          (!event.runId || event.runId === this.activeAutoRunId)
        ) {
          this.resetLocally();
        }
        return;
      }

      if (event.type === "started") {
        if (this.currentSessionId !== null && event.sessionId !== this.currentSessionId) {
          return;
        }
        if (this.cancelledRunIds.has(event.runId)) {
          return;
        }
        if (this.stopsInFlight > 0 && event.runId !== this.activeAutoRunId) {
          this.heldAutoEvents.push(event);
          return;
        }
        if (!this.activateAutoReadRun(event)) {
          return;
        }
        this.state = "synthesizing";
        this.errorMessage = null;
        this.emit();
        return;
      }

      if (event.type === "error") {
        if (
          this.currentSessionId !== null &&
          event.sessionId !== this.currentSessionId
        ) {
          return;
        }
        if (!event.runId || !event.playbackId || this.cancelledRunIds.has(event.runId)) {
          return;
        }
        if (this.stopsInFlight > 0 && event.runId !== this.activeAutoRunId) {
          this.heldAutoEvents.push(event);
          return;
        }
        const matchesActive =
          event.runId === this.activeAutoRunId && event.playbackId === this.activePlaybackId;
        const matchesDrained =
          event.runId === this.drainedAutoRunId && event.playbackId === this.drainedAutoPlaybackId;
        if (matchesActive || matchesDrained) {
          this.autoReadErrorSessionId = event.sessionId ?? this.activeAutoSessionId ?? this.currentSessionId ?? undefined;
          this.cancelledRunIds.add(event.runId);
          this.queuedSegments = [];
          this.activeAutoRunId = null;
          this.activeAutoSessionId = null;
          this.drainedAutoRunId = null;
          this.drainedAutoPlaybackId = null;
          this.activePlaybackId = undefined;
          this.player.stop();
          this.state = "error";
          this.errorMessage = event.message;
          this.emit();
        }
        return;
      }

      if (event.type === "segment") {
        if (this.currentSessionId !== null && event.sessionId !== this.currentSessionId) {
          return;
        }
        if (this.cancelledRunIds.has(event.runId)) {
          return;
        }
        // Only manual replay tags segments with a messageId; one that no longer matches the
        // message or generation being played was stopped or superseded and must never fall
        // through to the auto-read path.
        if (event.messageId !== undefined) {
          const current =
            event.messageId === this.activeMessageId &&
            (event.generation === undefined || event.generation === this.generation);
          if (!current) {
            this.cancelledRunIds.add(event.runId);
            return;
          }

          this.manualSegmentsReceived = true;
          this.activePlaybackId = event.playbackId;
          this.queuedSegments.push({
            runId: event.runId,
            playbackId: event.playbackId,
            mimeType: event.mimeType,
            audioBytes: event.audioBytes,
          });
          if (this.state !== "playing" && this.state !== "paused") {
            void this.playNextQueuedSegment();
          }
          return;
        }
        if (this.stopsInFlight > 0 && event.runId !== this.activeAutoRunId) {
          this.heldAutoEvents.push(event);
          return;
        }
        if (!this.activateAutoReadRun(event)) {
          return;
        }
        this.queuedSegments.push({
          runId: event.runId,
          playbackId: event.playbackId,
          mimeType: event.mimeType,
          audioBytes: event.audioBytes,
        });
        if (this.state !== "playing" && this.state !== "paused") {
          void this.playNextQueuedSegment();
        }
      }
    };
    this.dispatchEvent = handle;
    this.unsubscribeEvent = api.onEvent(handle);
  }

  private activateAutoReadRun(event: { playbackId: string; runId: string; sessionId?: string }): boolean {
    if (this.activeAutoRunId && this.activeAutoRunId !== event.runId) {
      this.cancelledRunIds.add(this.activeAutoRunId);
      this.queuedSegments = [];
      this.replacePlayer();
    }
    if (this.drainedAutoRunId && this.drainedAutoRunId !== event.runId) {
      this.cancelledRunIds.add(this.drainedAutoRunId);
    }
    this.drainedAutoRunId = null;
    this.drainedAutoPlaybackId = null;

    if (this.activeMessageId !== null && this.state === "synthesizing" && !this.manualSegmentsReceived) {
      // A manual request is still on its way to Main, so the user's click wins over auto-read.
      this.cancelledRunIds.add(event.runId);
      return false;
    }
    if (this.activeMessageId !== null) {
      if (this.activePlaybackId) this.cancelledRunIds.add(this.activePlaybackId);
      for (const queued of this.queuedSegments) this.cancelledRunIds.add(queued.runId);
      this.queuedSegments = [];
      this.activeMessageId = null;
      this.manualPlaybackPending = false;
      this.manualSegmentsReceived = false;
      this.replacePlayer();
    }

    this.activeAutoRunId = event.runId;
    this.activeAutoSessionId = event.sessionId ?? this.currentSessionId;
    this.activePlaybackId = event.playbackId;
    this.autoReadErrorSessionId = undefined;
    return true;
  }

  private sendStop(request: { playbackId?: string }): void {
    const api = this.getApi();
    if (!api) return;
    this.stopsInFlight += 1;
    const settle = (stoppedRunId?: string): void => {
      if (stoppedRunId) this.cancelledRunIds.add(stoppedRunId);
      this.stopsInFlight = Math.max(0, this.stopsInFlight - 1);
      if (this.stopsInFlight > 0) return;
      const held = this.heldAutoEvents;
      this.heldAutoEvents = [];
      for (const event of held) this.dispatchEvent?.(event);
    };
    void Promise.resolve(api.stop(request)).then(
      (reply) => settle(reply?.stoppedRunId),
      () => settle(),
    );
  }

  /** Stops what is playing and forgets its state, so the next queued segment starts instead of waiting behind it. */
  private replacePlayer(): void {
    this.player.stop();
    this.generation += 1;
    this.state = "idle";
  }

  private async playNextQueuedSegment(): Promise<void> {
    const next = this.queuedSegments.shift();
    if (!next) {
      if (this.activeAutoRunId) {
        // An empty queue may only be the gap before the next segment, so remember the run:
        // a stop in this gap must still cancel its late segments.
        this.drainedAutoRunId = this.activeAutoRunId;
        this.drainedAutoPlaybackId = this.activePlaybackId ?? null;
        this.activeAutoRunId = null;
        this.activePlaybackId = undefined;
        this.state = "idle";
        this.errorMessage = null;
        this.emit();
      } else if (this.activeMessageId) {
        if (this.manualPlaybackPending) {
          this.state = "synthesizing";
          this.emit();
        } else {
          this.resetLocally();
        }
      }
      return;
    }

    if (this.cancelledRunIds.has(next.runId)) {
      this.queuedSegments = [];
      return;
    }

    const expectedGeneration = this.generation;
    if (!this.activeMessageId) {
      this.activeAutoRunId = next.runId;
    }
    this.drainedAutoRunId = null;
    this.drainedAutoPlaybackId = null;
    this.activePlaybackId = next.playbackId;
    this.state = "playing";
    this.errorMessage = null;
    this.emit();

    const started = await this.player.playBytes(next.audioBytes, next.mimeType, {
      onEnded: () => {
        if (expectedGeneration !== this.generation || this.cancelledRunIds.has(next.runId)) return;
        void this.playNextQueuedSegment();
      },
      onError: () => {
        if (expectedGeneration !== this.generation) return;
        this.queuedSegments = [];
        if (!this.activeMessageId) {
          this.autoReadErrorSessionId = this.activeAutoSessionId ?? this.currentSessionId ?? undefined;
        }
        this.activeAutoRunId = null;
        this.activePlaybackId = undefined;
        this.manualPlaybackPending = false;
        this.state = "error";
        this.errorMessage = "音频播放失败";
        this.emit();
      },
    });
    if (!started && expectedGeneration === this.generation && !this.cancelledRunIds.has(next.runId)) {
      this.queuedSegments = [];
      if (!this.activeMessageId) {
        this.autoReadErrorSessionId = this.activeAutoSessionId ?? this.currentSessionId ?? undefined;
      }
      this.activeAutoRunId = null;
      this.activePlaybackId = undefined;
      this.manualPlaybackPending = false;
      this.state = "error";
      this.errorMessage = "音频播放失败";
      this.emit();
    }
  }

  private emit(): void {
    this.snapshot = {
      activeMessageId: this.activeMessageId,
      autoReading: this.activeAutoRunId !== null,
      state: this.state,
      errorMessage: this.errorMessage,
      ...(this.autoReadErrorSessionId ? { autoReadErrorSessionId: this.autoReadErrorSessionId } : {}),
    };
    this.listeners.forEach((listener) => listener());
  }

  private resetLocally(): void {
    this.generation += 1;
    if (this.activeAutoRunId) {
      this.cancelledRunIds.add(this.activeAutoRunId);
    }
    if (this.drainedAutoRunId) {
      this.cancelledRunIds.add(this.drainedAutoRunId);
    }
    this.activeAutoRunId = null;
    this.activeAutoSessionId = null;
    this.drainedAutoRunId = null;
    this.drainedAutoPlaybackId = null;
    this.queuedSegments = [];
    this.activePlaybackId = undefined;
    this.activeMessageId = null;
    this.manualPlaybackPending = false;
    this.manualSegmentsReceived = false;
    this.state = "idle";
    this.errorMessage = null;
    this.autoReadErrorSessionId = undefined;
    this.player.stop();
    this.emit();
  }

  async play(sessionId: string, messageId: string): Promise<void> {
    const api = this.getApi();
    if (!api) return;
    this.ensureEventSubscription();

    const previousPlaybackId = this.activePlaybackId;
    const nextGeneration = ++this.generation;
    if (this.activeAutoRunId) {
      this.cancelledRunIds.add(this.activeAutoRunId);
      this.activeAutoRunId = null;
    }
    this.activeAutoSessionId = null;
    if (this.drainedAutoRunId) {
      this.cancelledRunIds.add(this.drainedAutoRunId);
      this.drainedAutoRunId = null;
      this.drainedAutoPlaybackId = null;
    }
    this.queuedSegments = [];
    this.activePlaybackId = undefined;
    this.activeMessageId = messageId;
    this.manualPlaybackPending = true;
    this.manualSegmentsReceived = false;
    this.state = "synthesizing";
    this.errorMessage = null;
    this.autoReadErrorSessionId = undefined;
    this.player.stop();
    this.emit();

    if (previousPlaybackId) {
      void api.stop({ playbackId: previousPlaybackId });
    }

    try {
      const result = await api.play({ sessionId, messageId, generation: nextGeneration });
      if (nextGeneration !== this.generation || this.activeMessageId !== messageId) {
        return;
      }
      this.manualPlaybackPending = false;
      if (!result.ok) {
        if (result.code === "tts_cancelled") {
          this.resetLocally();
          return;
        }
        this.queuedSegments = [];
        this.player.stop();
        this.activePlaybackId = undefined;
        this.state = "error";
        this.errorMessage = result.message;
        this.emit();
        return;
      }

      if (this.manualSegmentsReceived) {
        if (this.state === "synthesizing" && this.queuedSegments.length === 0) {
          this.resetLocally();
        }
        return;
      }

      this.activePlaybackId = result.playbackId;
      this.state = "playing";
      this.errorMessage = null;
      this.emit();

      const started = await this.player.playBytes(result.audioBytes, result.mimeType, {
        onEnded: () => {
          if (nextGeneration !== this.generation) return;
          this.resetLocally();
        },
        onError: () => {
          if (nextGeneration !== this.generation) return;
          this.activePlaybackId = undefined;
          this.state = "error";
          this.errorMessage = "音频播放失败";
          this.emit();
        },
      });
      if (!started && nextGeneration === this.generation) {
        this.activePlaybackId = undefined;
        this.state = "error";
        this.errorMessage = "音频播放失败";
        this.emit();
      }
    } catch {
      if (nextGeneration !== this.generation || this.activeMessageId !== messageId) {
        return;
      }
      this.state = "error";
      this.errorMessage = "语音合成失败";
      this.emit();
    }
  }

  pause(): void {
    if (this.state !== "playing") return;
    if (this.player.pause()) {
      this.state = "paused";
      this.emit();
    }
  }

  async resume(): Promise<void> {
    if (this.state !== "paused") return;
    if (await this.player.resume()) {
      this.state = "playing";
      this.emit();
    }
  }

  cancelRun(runId: string): void {
    this.cancelledRunIds.add(runId);
    if (this.activeAutoRunId === runId || this.drainedAutoRunId === runId) {
      this.stop();
    } else {
      this.queuedSegments = this.queuedSegments.filter((seg) => seg.runId !== runId);
    }
  }

  stop(messageId?: string): void {
    if (messageId && this.activeMessageId !== messageId) return;
    this.resetLocally();
    this.sendStop({});
  }

  dispose(): void {
    this.resetLocally();
    this.unsubscribeEvent?.();
    this.unsubscribeEvent = null;
    this.dispatchEvent = null;
    this.heldAutoEvents = [];
  }
}

export const sharedChatTtsController = new ChatTtsController();
