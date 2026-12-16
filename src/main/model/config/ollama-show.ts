import { getOllamaDirectDispatcher } from "../providers/ollama-native-guard";
import { normalizeOllamaNativeOptions, OLLAMA_NATIVE_MIN_CONTEXT, resolveOllamaNativeEndpoint, type ApiTransport, type OllamaNativeOptions } from "../../../shared/api-endpoint";
import { DEFAULT_CONTEXT_WINDOW_TOKENS, MAX_CONTEXT_WINDOW_TOKENS } from "../../../shared/context-window";
import { isLocalModelEndpoint, isLoopbackBaseUrl } from "../../../shared/custom-endpoint-state";

const PROBE_TIMEOUT_MS = 3_000;
type OllamaProbeInput = { baseUrl: string; model: string; explicitTransport?: ApiTransport };
type RunContextModel = OllamaProbeInput & { provider: string; contextWindowTokens?: number; ollamaNative?: OllamaNativeOptions };
export type RunContextCapacity = {
  tokens: number;
  source: "ollama-configured" | "ollama-running" | "legacy-policy";
};

// Issued and consumed only in Main. UI numbers, cloned values, and capacity for
// another model cannot stand in for a successful local allocation probe.
const nativeCapacities = new WeakMap<RunContextCapacity, string>();
function nativeCapacityIdentity(model: OllamaProbeInput & { ollamaNative?: OllamaNativeOptions }): string {
  return JSON.stringify([resolveOllamaNativeEndpoint(model.baseUrl).url, model.model, normalizeOllamaNativeOptions(model.ollamaNative)?.numCtx]);
}
export function readNativeOllamaCapacity(proof: RunContextCapacity | undefined,
  model: OllamaProbeInput & { ollamaNative?: OllamaNativeOptions }): number | undefined {
  if (!proof || model.explicitTransport !== "ollama-native") return undefined;
  try { return nativeCapacities.get(proof) === nativeCapacityIdentity(model) ? proof.tokens : undefined; }
  catch { return undefined; }
}

function parsePositiveContextSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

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
  return match ? parsePositiveContextSize(Number(match[1])) : undefined;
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
    const allocated = parsePositiveContextSize(record.context_length);
    if (allocated !== undefined) return allocated;
  }
  return undefined;
}

async function fetchJson(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, { ...init, redirect: "error" });
  return response.ok ? response.json() : undefined;
}

/**
 * Prefer the allocated window of the matching loaded model. For a cold model,
 * use explicitly configured num_ctx, not the architecture limit. Unknown stays undefined.
 */
export async function probeOllamaContextWindow(
  input: OllamaProbeInput,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<number | undefined> {
  const showUrl = resolveOllamaApiUrl(input.baseUrl, "show");
  const native = input.explicitTransport === "ollama-native";
  let psUrl: string | undefined;
  try {
    psUrl = native ? new URL("/api/ps", resolveOllamaNativeEndpoint(input.baseUrl).url).href : resolveOllamaApiUrl(input.baseUrl, "ps");
  } catch { return undefined; }
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!showUrl || !psUrl || !model) return undefined;

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROBE_TIMEOUT_MS);
  try {
    const allocated = parseOllamaRunningContextLength(await fetchJson(psUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
      ...(native ? { credentials: "omit", dispatcher: getOllamaDirectDispatcher() } as unknown as RequestInit : {}),
    }, fetchImpl).catch(() => undefined), model);
    if (allocated !== undefined || input.explicitTransport === "ollama-native") return allocated;
    return parseOllamaContextLength(await fetchJson(showUrl, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ model, name: model }),
      signal: controller.signal,
    }, fetchImpl).catch(() => undefined));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve the budget before a run, without persisting a transient Ollama allocation. */
export async function resolveRunContextCapacity(model: RunContextModel, probe = probeOllamaContextWindow): Promise<RunContextCapacity> {
  const configured = parsePositiveContextSize(model.contextWindowTokens);
  if (model.explicitTransport === "ollama-native") {
    const identity = nativeCapacityIdentity(model);
    const requested = normalizeOllamaNativeOptions(model.ollamaNative)?.numCtx;
    const available = requested ?? parsePositiveContextSize(await probe(model));
    if (identity !== nativeCapacityIdentity(model)) throw new Error("OLLAMA_NATIVE_CAPACITY_PROFILE_CHANGED");
    const effective = Math.min(available ?? 0, configured ?? Infinity, MAX_CONTEXT_WINDOW_TOKENS);
    if (effective < OLLAMA_NATIVE_MIN_CONTEXT) throw new Error("原生 Ollama 的运行上下文容量未知或过小，请配置 num_ctx 或先加载该模型");
    const capacity: RunContextCapacity = Object.freeze({ tokens: effective,
      source: requested !== undefined ? "ollama-configured" : "ollama-running" });
    nativeCapacities.set(capacity, identity);
    return capacity;
  }
  if (!isLocalModelEndpoint(model)) return { tokens: model.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS, source: "legacy-policy" };
  const available = await probe(model);
  if (available === undefined && configured === undefined) {
    throw new Error("本地模型上下文容量未知。请先加载模型，或在模型设置里填写上下文上限。");
  }
  return { tokens: Math.min(available ?? Infinity, configured ?? Infinity, MAX_CONTEXT_WINDOW_TOKENS), source: "legacy-policy" };
}

export async function resolveRunContextWindow(model: RunContextModel, probe = probeOllamaContextWindow): Promise<number> {
  return (await resolveRunContextCapacity(model, probe)).tokens;
}
