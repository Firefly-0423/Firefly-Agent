import { getAdapterForConfig } from "./index";
import type { ChatVendorAdapter, TestConnectionResult, VendorConfig } from "./types";
import { logger, LogTag } from "../../base/logging/logger";
import { isLoopbackBaseUrl } from "../../../shared/custom-endpoint-state";
import { probeOllamaContextWindow } from "../config/ollama-show";
type AdapterResolver = (config: VendorConfig) => ChatVendorAdapter;
/** Use the same config-aware adapter path as the Agent runtime. */
export async function testVendorConnection(
  config: VendorConfig,
  resolveAdapter: AdapterResolver = getAdapterForConfig,
  probeOptions?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<TestConnectionResult> {
  const adapter = resolveAdapter(config);
  const result = await adapter.testConnection(config);
  // Upstream text and user-provided config can contain credentials.
  logger.info(LogTag.Firefly, "test connection result:", { ok: result.ok === true, latency: Number.isFinite(result.latency) ? result.latency : undefined });
  if (result.ok && isLoopbackBaseUrl(config.baseUrl) && config.model.trim()) {
    const suggestedContextWindowTokens = await probeOllamaContextWindow(
      { baseUrl: config.baseUrl, model: config.model },
      probeOptions,
    );
    if (suggestedContextWindowTokens !== undefined) {
      return { ...result, suggestedContextWindowTokens };
    }
  }
  return result;
}