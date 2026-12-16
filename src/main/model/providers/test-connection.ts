import { getAdapterForConfig } from "./index";
import type { ChatVendorAdapter, TestConnectionResult, VendorConfig } from "./types";
import { logger, LogTag } from "../../base/logging/logger";
import { isOllamaContextLimitCode } from "../../../shared/run-failure";
import { ContextError } from "../context/context-contracts";
import { isLoopbackBaseUrl } from "../../../shared/custom-endpoint-state";
import { probeOllamaContextWindow } from "../config/ollama-show";
import { dispatchPreparedModelCall, prepareModelCall } from "./prepared-model-call";
import { resolveConnectionTestTimeoutMs } from "./connection-test-timeout";
type AdapterResolver = (config: VendorConfig) => ChatVendorAdapter;
/** Use the same config-aware adapter path as the Agent runtime. */
export async function testVendorConnection(
  config: VendorConfig,
  resolveAdapter: AdapterResolver = getAdapterForConfig,
  probeOptions?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<TestConnectionResult> {
  const adapter = resolveAdapter(config);
  const started=Date.now();
  let result:TestConnectionResult;
  if(adapter.transport==="ollama-native"){
    try{
      const prepared=prepareModelCall(adapter,{model:config.model,stream:false,maxTokens:16,
        messages:[{role:"user",content:"Reply with OK."}]},config,{
        providerId:adapter.id,model:config.model,transport:adapter.transport,framingVersion:"ollama-settings-test-v1",
      },{persistDiagnostics:false});
      const reply=await dispatchPreparedModelCall({prepared,config,timeoutMs:resolveConnectionTestTimeoutMs(config),allowRetries:false});
      result={ok:reply.finishReason==="stop",latency:Date.now()-started};
    }catch(error){result={ok:false,latency:Date.now()-started,error: error instanceof ContextError && isOllamaContextLimitCode(error.code) ? error.code : "OLLAMA_CONNECTION_FAILED"};}
    // Deliberately do not load another model or turn a /api/show architecture number into a budget.
    return result;
  }
  result = await adapter.testConnection(config);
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