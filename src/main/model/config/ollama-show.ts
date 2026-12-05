import { parseContextWindowTokens } from "../../../shared/context-window";
import { isLoopbackBaseUrl } from "../../../shared/custom-endpoint-state";

const PROBE_TIMEOUT_MS = 3_000;

/**
 * Derive an Ollama API URL (`/api/show`, `/api/ps`) from a loopback base URL
 * (e.g. `http://127.0.0.1:11434/v1` -> `http://127.0.0.1:11434/api/show`).
 * Returns `undefined` for non-loopback or invalid URLs so cloud endpoints are never probed.
 */
function resolveOllamaApiUrl(baseUrl: string | undefined, route: "show" | "ps"): string | undefined {
  if (!isLoopbackBaseUrl(baseUrl)) return undefined;
  try {
    const parsed = new URL(baseUrl!.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return `${parsed.origin}/api/${route}`;
  } catch {
    return undefined;
  }
}

export function resolveOllamaShowUrl(baseUrl: string | undefined): string | undefined {
  return resolveOllamaApiUrl(baseUrl, "show");
}

/**
 * Context length a model was explicitly configured with: `num_ctx` in `/api/show` `parameters`.
 * `model_info.*.context_length` is deliberately ignored: it is the architecture limit from the model file,
 * while the server may allocate far less depending on its settings and memory.
 */
export function parseOllamaContextLength(body: unknown): number | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const parameters = (body as Record<string, unknown>).parameters;
  if (typeof parameters !== "string") return undefined;
  const match = /^\s*num_ctx\s+(\d+)\b/m.exec(parameters);
  return match ? parseContextWindowTokens(Number(match[1])) : undefined;
}

/** Context length the server actually allocated for a loaded model, from `/api/ps`. */
export function parseOllamaRunningContextLength(body: unknown, model: string): number | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const models = (body as Record<string, unknown>).models;
  if (!Array.isArray(models)) return undefined;
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.name !== model && record.model !== model) continue;
    return parseContextWindowTokens(record.context_length);
  }
  return undefined;
}

async function fetchJson(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, init);
  return response.ok ? response.json() : undefined;
}

/**
 * Probe a loopback Ollama endpoint for the context window a model really runs with:
 * an explicit `num_ctx` from `/api/show`, else the allocated `context_length` of the loaded model in `/api/ps`.
 * Never throws; returns `undefined` when neither is known, so callers keep the local default.
 */
export async function probeOllamaContextWindow(
  input: { baseUrl: string; model: string },
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<number | undefined> {
  const showUrl = resolveOllamaApiUrl(input.baseUrl, "show");
  const psUrl = resolveOllamaApiUrl(input.baseUrl, "ps");
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!showUrl || !psUrl || !model) return undefined;

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROBE_TIMEOUT_MS);
  try {
    const configured = parseOllamaContextLength(await fetchJson(showUrl, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ model, name: model }),
      signal: controller.signal,
    }, fetchImpl).catch(() => undefined));
    if (configured !== undefined) return configured;
    return parseOllamaRunningContextLength(await fetchJson(psUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    }, fetchImpl), model);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
