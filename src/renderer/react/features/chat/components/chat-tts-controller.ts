import type { ChatTtsApi, TtsPlaybackState } from "../../../../../shared/tts-types";
import { TtsAudioPlayer } from "../../../../shared/tts-audio-player";

export interface ChatTtsSnapshot {
  activeMessageId: string | null;
  state: TtsPlaybackState;
  errorMessage: string | null;
}

export class ChatTtsController {
  private readonly player = new TtsAudioPlayer();
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private activeMessageId: string | null = null;
  private activePlaybackId: string | undefined;
  private state: TtsPlaybackState = "idle";
  private errorMessage: string | null = null;
  private snapshot: ChatTtsSnapshot = { activeMessageId: null, state: "idle", errorMessage: null };
  private unsubscribeEvent: (() => void) | null = null;

  constructor(private readonly getApi: () => ChatTtsApi | undefined = () => window.chatTts) {}

  subscribe = (listener: () => void): (() => void) => {
    this.ensureEventSubscription();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ChatTtsSnapshot => this.snapshot;

  private ensureEventSubscription(): void {
    if (this.unsubscribeEvent) return;
    const api = this.getApi();
    if (!api?.onEvent) return;
    this.unsubscribeEvent = api.onEvent((event) => {
      if (event.type === "preempted" || event.type === "stopped") {
        if (!event.playbackId || event.playbackId === this.activePlaybackId) {
          this.resetLocally();
        }
      }
    });
  }

  private emit(): void {
    this.snapshot = {
      activeMessageId: this.activeMessageId,
      state: this.state,
      errorMessage: this.errorMessage,
    };
    this.listeners.forEach((listener) => listener());
  }

  private resetLocally(): void {
    this.generation += 1;
    this.activePlaybackId = undefined;
    this.activeMessageId = null;
    this.state = "idle";
    this.errorMessage = null;
    this.player.stop();
    this.emit();
  }

  async play(sessionId: string, messageId: string): Promise<void> {
    const api = this.getApi();
    if (!api) return;
    this.ensureEventSubscription();

    const previousPlaybackId = this.activePlaybackId;
    const nextGeneration = ++this.generation;
    this.activePlaybackId = undefined;
    this.activeMessageId = messageId;
    this.state = "synthesizing";
    this.errorMessage = null;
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
      if (!result.ok) {
        if (result.code === "tts_cancelled") {
          this.resetLocally();
          return;
        }
        this.state = "error";
        this.errorMessage = result.message;
        this.emit();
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

  stop(messageId?: string): void {
    if (messageId && this.activeMessageId !== messageId) return;
    const oldPlaybackId = this.activePlaybackId;
    this.resetLocally();
    if (oldPlaybackId) {
      void this.getApi()?.stop({ playbackId: oldPlaybackId });
    } else {
      void this.getApi()?.stop({});
    }
  }

  dispose(): void {
    this.resetLocally();
    this.unsubscribeEvent?.();
    this.unsubscribeEvent = null;
  }
}

export const sharedChatTtsController = new ChatTtsController();
