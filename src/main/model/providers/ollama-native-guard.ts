import { Agent } from "undici";
import { resolveOllamaNativeEndpoint } from "../../../shared/api-endpoint";
import { AgentRuntimeError } from "../errors/agent-runtime-error";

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
export async function assertLocalOllamaModel(baseUrl: string, model: string, signal: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch): Promise<void> {
  if (!model || model.length > 256 || /:cloud$|-cloud(?:$|:)/i.test(model) || /[\u0000-\u0020\u007f]/.test(model)) return deny();
  const target = new URL(resolveOllamaNativeEndpoint(baseUrl).url);
  target.pathname = "/api/show";
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(META_TIMEOUT_MS)]);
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
      || typeof info["general.architecture"] !== "string" || !(info["general.architecture"] as string).trim()
      || !Object.entries(info).some(([name, value]) => name.endsWith(".context_length") && typeof value === "number" && Number.isSafeInteger(value) && value > 0)) deny();
  } catch {
    signal.throwIfAborted();
    deny();
  }
}
