/** Standalone dictation only. No credentials, arbitrary IPC, playback or auto-send. */
export type DesktopAsrError = "unconfigured" | "forbidden" | "invalid_request" | "invalid_audio" | "busy" | "expired" | "cancelled" | "limit" | "timeout" | "service_error" | "native_unavailable" | "model_missing" | "unsupported_language";
export type DesktopAsrResult = { ok: true; text?: string } | { ok: false; code: DesktopAsrError };
export type DesktopAsrPackStatus = "bundled" | "missing-bundled" | "installed" | "not-installed";
export interface DesktopAsrLanguage { language: string; packId: string; bundled: boolean; bytes: number; }
export interface DesktopAsrLanguageApi {
  listAsrLanguages(): Promise<DesktopAsrLanguage[]>;
  getAsrLanguageStatus(language: string): Promise<DesktopAsrPackStatus>;
  installAsrLanguage(language: string): Promise<"bundled" | "installed">;
}
export interface DesktopAsrApi {
  start(recordingId: string): Promise<DesktopAsrResult>;
  frame(recordingId: string, pcm: Uint8Array): Promise<DesktopAsrResult>;
  stop(recordingId: string): Promise<DesktopAsrResult>;
  cancel(recordingId: string): Promise<DesktopAsrResult>;
}
