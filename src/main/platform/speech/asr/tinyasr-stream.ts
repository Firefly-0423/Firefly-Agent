import type { DesktopAsrError } from "../../../../shared/desktop-asr";
import type { AsrStreamSession } from "./asr-dispatcher";

export class TinyAsrFailure extends Error {
  constructor(readonly code: Extract<DesktopAsrError, "model_missing" | "native_unavailable" | "unsupported_language" | "service_error" | "invalid_audio" | "cancelled" | "limit">) { super(code); }
}
export interface LocalRecognition {
  check(language: string, signal?: AbortSignal): Promise<void>;
  recognize(language: string, pcm: Buffer, signal: AbortSignal): Promise<string>;
}
// Shared mic/WeChat provider: copy input, never persist it, never route errors to a cloud provider.
export class TinyAsrStream implements AsrStreamSession {
  private readonly controller = new AbortController();
  private frames: Buffer[] = [];
  private bytes = 0;
  private state: "new" | "starting" | "ready" | "finished" = "new";
  constructor(private readonly language: string, private readonly final: (text: string) => void, private readonly local: LocalRecognition) {}
  async start(): Promise<void> {
    if (this.state !== "new") throw new TinyAsrFailure("service_error");
    this.state = "starting";
    await this.local.check(this.language, this.controller.signal);
    if (this.controller.signal.aborted) throw new TinyAsrFailure("cancelled");
    this.state = "ready";
  }
  sendAudio(frame: Buffer): void {
    if (this.state !== "ready" || frame.byteLength % 2) throw new TinyAsrFailure("invalid_audio");
    if (this.bytes + frame.length > 3_840_000) { this.cancel(); throw new TinyAsrFailure("limit"); }
    if (frame.length) { this.frames.push(Buffer.from(frame)); this.bytes += frame.length; }
  }
  async stop(): Promise<string> {
    if (this.state !== "ready") throw new TinyAsrFailure("cancelled");
    this.state = "finished";
    const audio = Buffer.concat(this.frames, this.bytes);
    this.clear();
    try {
      if (!audio.length) return "";
      const text = await this.local.recognize(this.language, audio, this.controller.signal);
      if (this.controller.signal.aborted) throw new TinyAsrFailure("cancelled");
      if (text) this.final(text);
      return text;
    } finally { audio.fill(0); }
  }
  cancel(): void { this.controller.abort(); this.state = "finished"; this.clear(); }
  private clear(): void { for (const frame of this.frames) frame.fill(0); this.frames = []; this.bytes = 0; }
}
