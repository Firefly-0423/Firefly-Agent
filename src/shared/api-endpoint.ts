export type ApiTransport = "openai" | "anthropic" | "responses" | "google-genai";
export type AnthropicNativeOptions = { cacheSystemTtl?: "5m" | "1h"; contextEdit?: "clear_tool_uses" | "compact" };
export const GOOGLE_GENAI_DEFAULT_BASE = "https://generativelanguage.googleapis.com/v1beta";

export function normalizeGoogleGenAiModel(model: string): string {
  const name = model.replace(/^models\//, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new Error("GOOGLE_GENAI_INVALID_MODEL");
  return name;
}
/** Developer API only: fixed official origin, explicit version, never allowed to carry credentials in the URL. */
export function googleGenAiBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.origin !== "https://generativelanguage.googleapis.com" || url.username || url.password || url.search || url.hash
    || !["/", "/v1", "/v1beta"].includes(url.pathname.replace(/\/$/, "") || "/")) throw new Error("GOOGLE_GENAI_INVALID_ENDPOINT");
  return url.origin + (url.pathname.replace(/\/$/, "") || "/v1beta");
}
export function resolveGoogleGenAiEndpoint(baseUrl: string, model: string, stream: boolean): ResolvedApiEndpoint {
  const appendedSuffix = `/models/${normalizeGoogleGenAiModel(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
  return { url: googleGenAiBaseUrl(baseUrl) + appendedSuffix, appendedSuffix };
}

export interface ResolvedApiEndpoint {
  url: string;
  /** 为 null 时说明地址已写全，不再补路径。 */
  appendedSuffix: string | null;
}

// 以该后缀结尾即视为完整地址
const COMPLETE_TAIL: Record<Exclude<ApiTransport, "google-genai">, string> = {
  anthropic: "/messages",
  responses: "/responses",
  openai: "/chat/completions",
};

// 未写全时需要补上的后缀
const DEFAULT_TAIL: Record<Exclude<ApiTransport, "google-genai">, string> = {
  anthropic: "/v1/messages",
  responses: "/responses",
  openai: "/chat/completions",
};

/** 设置页与主进程共用：由 Base URL 算出真正发请求的地址。 */
export function resolveApiEndpoint(baseUrl: string, transport: ApiTransport): ResolvedApiEndpoint {
  if (transport === "google-genai") return resolveGoogleGenAiEndpoint(baseUrl, "MODEL", true);
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (base.endsWith(COMPLETE_TAIL[transport])) {
    return { url: base, appendedSuffix: null };
  }
  // Anthropic 的地址若已带 /v1，只需补 /messages
  const suffix = transport === "anthropic" && base.endsWith("/v1") ? "/messages" : DEFAULT_TAIL[transport];
  return { url: base + suffix, appendedSuffix: suffix };
}
