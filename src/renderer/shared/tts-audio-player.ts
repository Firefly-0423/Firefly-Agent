export interface TtsAudioPlayCallbacks {
  onEnded?: () => void;
  onError?: () => void;
}

export class TtsAudioPlayer {
  private audio: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;

  async playBytes(
    bytes: Uint8Array,
    mimeType: string,
    callbacks?: TtsAudioPlayCallbacks,
  ): Promise<boolean> {
    this.stop();

    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const element = new Audio(url);

    this.objectUrl = url;
    this.audio = element;

    element.addEventListener("ended", () => {
      if (this.audio !== element) return;
      this.cleanupElement();
      callbacks?.onEnded?.();
    });

    element.addEventListener("error", () => {
      if (this.audio !== element) return;
      this.cleanupElement();
      callbacks?.onError?.();
    });

    try {
      await element.play();
      return this.audio === element;
    } catch {
      if (this.audio === element) {
        this.cleanupElement();
        callbacks?.onError?.();
      }
      return false;
    }
  }

  pause(): boolean {
    if (!this.audio || this.audio.paused) return false;
    this.audio.pause();
    return true;
  }

  async resume(): Promise<boolean> {
    if (!this.audio || !this.audio.paused) return false;
    try {
      await this.audio.play();
      return true;
    } catch {
      return false;
    }
  }

  stop(): void {
    this.cleanupElement();
  }

  dispose(): void {
    this.stop();
  }

  private cleanupElement(): void {
    const element = this.audio;
    const url = this.objectUrl;
    this.audio = null;
    this.objectUrl = null;

    if (element) {
      try {
        element.pause();
      } catch {
        // ignore pause errors during cleanup
      }
      element.removeAttribute("src");
      try {
        element.load();
      } catch {
        // ignore load errors during cleanup
      }
    }
    if (url) {
      URL.revokeObjectURL(url);
    }
  }
}
