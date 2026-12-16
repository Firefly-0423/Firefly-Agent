import { Agent } from "undici";
import { resolveOllamaNativeEndpoint } from "../../../shared/api-endpoint";
import { AgentRuntimeError } from "../errors/agent-runtime-error";
import { contextFail } from "../context/context-contracts";

const META_TIMEOUT_MS = 2_500;
const MAX_METADATA_BYTES = 1024 * 1024;
let directDispatcher: Agent | undefined;

/** Does not inherit a whole-process proxy or DNS selection. Use only for pinned numeric loopback. */
export function getOllamaDirectDispatcher(): Agent {
  return directDispatcher ??= new Agent({ keepAliveTimeout: 20_000, keepAliveMaxTimeout: 20_000 });
}

function deny(): never {
  throw new AgentRuntimeError("E_MODEL_REQUEST_FAILED", "无法确认 Ollama 运行本地模型，未发送聊天内容");
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function readMetadata(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (!response.ok || !response.body || declared > MAX_METADATA_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return deny();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "", bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return JSON.parse(text + decoder.decode()) as unknown;
      bytes += part.value.byteLength;
      if (bytes > MAX_METADATA_BYTES) return deny();
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** The daemon may otherwise forward the entire prompt to Ollama Cloud, even on localhost. */
export async function assertLocalOllamaModel(baseUrl: string, model: string, signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch, requestedContext?: number): Promise<void> {
  if (!model || model.length > 256 || /:cloud$|-cloud(?:$|:)/i.test(model) || /[\u0000-\u0020\u007f]/.test(model)) return deny();
  const target = new URL(resolveOllamaNativeEndpoint(baseUrl).url);
  target.pathname = "/api/show";
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(META_TIMEOUT_MS)]);
  let trainingLimit: unknown;
  try {
    deadline.throwIfAborted();
    const response = await fetchImpl(new Request(target, {
      method: "POST", redirect: "error", credentials: "omit", signal: deadline,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }),
    }), { dispatcher: getOllamaDirectDispatcher() } as unknown as RequestInit);
    const metadata = record(await readMetadata(response));
    deadline.throwIfAborted();
    const info = record(metadata?.model_info);
    if (!metadata || !info || !Array.isArray(metadata.capabilities) || !metadata.capabilities.includes("completion")
      || [metadata.remote_host, metadata.remote_model].some(value => value !== undefined && value !== null && value !== "")
      || typeof info["general.architecture"] !== "string" || !(info["general.architecture"] as string).trim()) return deny();
    // GGUF KV uses the architecture prefix. Other *.context_length fields
    // (such as a text/vision submodel) cannot establish this runner's limit.
    trainingLimit = info[`${info["general.architecture"]}.context_length`];
    if (requestedContext === undefined && !Object.entries(info).some(([name, value]) => name.endsWith(".context_length")
      && typeof value === "number" && Number.isSafeInteger(value) && value > 0)) return deny();
  } catch {
    signal.throwIfAborted();
    return deny();
  }
  // Ollama can clamp these requests to its training length. Treat this as an
  // upper bound check only, never as proof of what the daemon allocated.
  if (requestedContext !== undefined) {
    if (typeof trainingLimit !== "number" || !Number.isSafeInteger(trainingLimit) || trainingLimit < 1)
      contextFail("MEMORY_CONTEXT_OLLAMA_WINDOW_UNVERIFIED");
    if (requestedContext > trainingLimit) contextFail("MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE");
  }
}
