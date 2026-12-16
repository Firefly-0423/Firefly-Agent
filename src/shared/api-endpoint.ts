export type ApiTransport = "openai" | "anthropic" | "responses" | "google-genai" | "ollama-native";
export type OllamaNativeOptions = { numCtx?: number; keepAliveSeconds?: number };
export const OLLAMA_NATIVE_MIN_CONTEXT = 512;
export const OLLAMA_NATIVE_MAX_CONTEXT = 1_000_000;
export const OLLAMA_NATIVE_MAX_KEEP_ALIVE_SECONDS = 1_800;

export function normalizeOllamaNativeOptions(value: unknown): OllamaNativeOptions | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some(key => !["numCtx", "keepAliveSeconds"].includes(key))) throw new Error("OLLAMA_NATIVE_INVALID_OPTIONS");
  const {numCtx, keepAliveSeconds} = value as OllamaNativeOptions;
  const within = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max;
  if ((numCtx !== undefined && !within(numCtx, OLLAMA_NATIVE_MIN_CONTEXT, OLLAMA_NATIVE_MAX_CONTEXT)) ||
    (keepAliveSeconds !== undefined && !within(keepAliveSeconds, 0, OLLAMA_NATIVE_MAX_KEEP_ALIVE_SECONDS))) throw new Error("OLLAMA_NATIVE_INVALID_OPTIONS");
  return numCtx === undefined && keepAliveSeconds === undefined ? undefined :
    {...(numCtx !== undefined ? {numCtx} : {}), ...(keepAliveSeconds !== undefined ? {keepAliveSeconds} : {})};
}

/** Only the explicit local model lane, never arbitrary model/tool/plugin/web egress.
 * Pin localhost to a numeric loopback so the HTTP client need not trust local DNS. */
export function resolveOllamaNativeEndpoint(baseUrl: string): ResolvedApiEndpoint {
  let parsed: URL;
  try { parsed = new URL(baseUrl.trim()); } catch { throw new Error("OLLAMA_NATIVE_INVALID_ENDPOINT"); }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash ||
    !["localhost","127.0.0.1","[::1]"].includes(parsed.hostname)) throw new Error("OLLAMA_NATIVE_INVALID_ENDPOINT");
  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname && pathname !== "/api/chat") throw new Error("OLLAMA_NATIVE_INVALID_ENDPOINT");
  if (parsed.hostname === "localhost") parsed.hostname = "127.0.0.1";
  return { url: parsed.origin + "/api/chat", appendedSuffix: pathname ? null : "/api/chat" };
}
export type AnthropicNativeOptions = { cacheSystemTtl?: "5m" | "1h"; contextEdit?: "clear_tool_uses" | "compact" };
export const GOOGLE_GENAI_DEFAULT_BASE = "https://generativelanguage.googleapis.com/v1beta";

export function normalizeGoogleGenAiModel(model: string): string {
  const name = model.replace(/^models\//, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new Error("GOOGLE_GENAI_INVALID_MODEL");
  return name;
}
/** The native cache lane supports Gemini 2.5/3 generation models, not specialized variants or Gemini 4. */
export function supportsGoogleExplicitContextCache(model: string | undefined): boolean {
  if (typeof model !== "string") return false;
  const name = model.trim().replace(/^models\//, "");
  return /^gemini-(?:2\.5|3(?:\.\d+)?)-[a-z0-9-]+$/i.test(name) && name.length <= 128 &&
    !/(?:image|tts|audio|embedding|computer-use|live)/i.test(name);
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
const COMPLETE_TAIL: Record<Exclude<ApiTransport, "google-genai" | "ollama-native">, string> = {
  anthropic: "/messages",
  responses: "/responses",
  openai: "/chat/completions",
};

// 未写全时需要补上的后缀
const DEFAULT_TAIL: Record<Exclude<ApiTransport, "google-genai" | "ollama-native">, string> = {
  anthropic: "/v1/messages",
  responses: "/responses",
  openai: "/chat/completions",
};

/** 设置页与主进程共用：由 Base URL 算出真正发请求的地址。 */
export function resolveApiEndpoint(baseUrl: string, transport: ApiTransport): ResolvedApiEndpoint {
  if (transport === "google-genai") return resolveGoogleGenAiEndpoint(baseUrl, "MODEL", true);
  if (transport === "ollama-native") return resolveOllamaNativeEndpoint(baseUrl);
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (base.endsWith(COMPLETE_TAIL[transport])) {
    return { url: base, appendedSuffix: null };
  }
  // Anthropic 的地址若已带 /v1，只需补 /messages
  const suffix = transport === "anthropic" && base.endsWith("/v1") ? "/messages" : DEFAULT_TAIL[transport];
  return { url: base + suffix, appendedSuffix: suffix };
}
