import type { ChatMessage } from "../../model/providers/types";
import { createHash } from "node:crypto";
import { buildContextUsageSnapshot, contextUsageSignals } from "./context-usage";
import { buildStableSystemPrefix, stablePromptFingerprint, projectCacheRelevantRequest, type PromptLayers } from "../../model/prompt/prompt-layers";
import type { AgentLoopRun } from "./agent-loop";

export function emitContextUsage(run: AgentLoopRun, phase: "preRequest" | "terminal", view: ChatMessage[] = run.messages, runtimeContext?: string): void {
  const request = run.input;
  const persona = request.promptLayers?.stablePrefix ?? request.systemPrompt;
  const layers = request.usageParts ?? { personaContent: persona, toolLayerContent: "" };
  const signals = contextUsageSignals(request.memoryRun,phase);
  request.onEvent?.({ type: "context_usage", snapshot: { ...buildContextUsageSnapshot({
    phase, ...(request.runId ? { runId: request.runId } : {}), round: run.rounds,
    contextWindowTokens: signals.policy?.hardWindowTokens ?? run.config.contextWindowTokens, personaContent: layers.personaContent,
    toolLayerContent: layers.toolLayerContent, ...(layers.skillLayerContent ? { skillLayerContent: layers.skillLayerContent } : {}),
    toolSpecs: run.allToolSpecs, messages: view, runtimeContext, ...(run.measuredUsage ? { measured: run.measuredUsage } : {}),
  }), ...signals } });
}
function fingerprintCacheDiagnostic(value: unknown): string {
  const digest = createHash("sha256");
  digest.update(JSON.stringify(value));
  return digest.digest("hex");
}
export function emitCacheDiagnostic(run: AgentLoopRun, promptLayers: PromptLayers, view?: ChatMessage[]): void {
  if (!run.input.onCacheDiagnostic) return;
  const projection = projectCacheRelevantRequest({ stableSystem: buildStableSystemPrefix(promptLayers), tools: run.allToolSpecs, messages: view ?? run.messages });
  run.input.onCacheDiagnostic?.({ ...(run.input.runId ? { runId: run.input.runId } : {}),
    cacheEpoch: run.cache.cacheEpoch, round: run.rounds,
    stablePromptFingerprint: stablePromptFingerprint(promptLayers), toolSchemaFingerprint: fingerprintCacheDiagnostic(projection.tools),
    messagePrefixFingerprint: fingerprintCacheDiagnostic(projection.messages), messageCount: projection.messages.length,
  });
}
