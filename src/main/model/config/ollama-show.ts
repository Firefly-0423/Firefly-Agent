import { parseContextWindowTokens } from "../../../shared/context-window";
import { isLoopbackBaseUrl } from "../../../shared/custom-endpoint-state";

const PROBE_TIMEOUT_MS = 3_000;

/**
 * Derive Ollama `/api/show` URL from a loopback base URL (e.g. `http://127.0.0.1:11434/v1` -> `http://127.0.0.1:11434/api/show`).
 * Returns `undefined` for non-loopback or invalid URLs so cloud endpoints are never probed.
 */
export function resolveOllamaShowUrl(baseUrl: string | undefined): string | undefined {
  if (!isLoopbackBaseUrl(baseUrl)) return undefined;
  try {
    const parsed = new URL(baseUrl!.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return `${parsed.origin}/api/show`;
  } catch {
    return undefined;
  }
}

/**
 * Parse context length from Ollama `/api/show` response body.
 * Prefers explicit `parameters` `num_ctx` over `model_info.*.context_length`.
 */
export function parseOllamaContextLength(body: unknown): number | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;

  if (typeof record.parameters === "string") {
    const match = /^\s*num_ctx\s+(\d+)\b/m.exec(record.parameters);
    if (match) {
      const parsed = parseContextWindowTokens(Number(match[1]));
      if (parsed !== undefined) return parsed;
    }
  }

  const modelInfo = record.model_info;
  if (modelInfo && typeof modelInfo === "object" && !Array.isArray(modelInfo)) {
    for (const [key, value] of Object.entries(modelInfo as Record<string, unknown>)) {
      if (key === "context_length" || key.endsWith(".context_length")) {
        const parsed = parseContextWindowTokens(value);
        if (parsed !== undefined) return parsed;
      }
    }
  }

  return undefined;
}

/**
 * Probe Ollama `/api/show` on a loopback endpoint for a model's context window.
 * Never throws; returns `undefined` on any error or non-loopback endpoint.
 */
export async function probeOllamaContextWindow(
  input: { baseUrl: string; model: string },
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<number | undefined> {
  const url = resolveOllamaShowUrl(input.baseUrl);
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!url || !model) return undefined;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROBE_TIMEOUT_MS);
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ model, name: model }),
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return parseOllamaContextLength(body);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
