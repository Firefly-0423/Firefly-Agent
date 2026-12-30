// 运行循环（agent loop）对上层的接口。loop 只依赖这里的类型；runtime / memory-runtime 实现它们，
// 并从原来的文件重新导出，调用方不用改。这样 loop 不需要引用比自己高的模块。
import type { SdkStreamRunInput } from "../../model/providers/sdk-stream/runtime";
import type { ChatResponse } from "../../model/providers/types";
import type { TranscriptSink } from "./transcript-sink";
import type { TaskSessionStatus } from "../../../shared/task-session";
import type { DelegationCapabilityId, DelegationIntent } from "./delegation-contract";
import type { TaskWriteEvidence, ModelExecutionEvent } from "../../../shared/agent-execution-evidence";

export type RunEvent = {
  contextUsage?: import("../../../shared/context-usage").ContextUsageSnapshot;
  taskPlan?: unknown;
  snapshot?: unknown;
  status?: string;
  content?: string;
  totalUsage?: unknown;
  stepName?: string;
  toolCallName?: string;
  toolCallId?: string;
  delta?: string;
  role?: string;
  messageId?: string;
  type: string;
};
export type RunModelSettings = {
  /** Satellite vision is admitted only when the Main model profile supports images. */
  multimodal?: boolean;
  harnessTier?: import("../../../shared/harness-tier").HarnessTier;
  meterRates?: import("../../../shared/harness-tier").TurnMeterRates;
  googleContextCaching?: boolean;
  ollamaNative?: import("../../../shared/api-endpoint").OllamaNativeOptions;
  ollamaRunCapacity?: import("../../model/config/ollama-show").RunContextCapacity;
  responsesNativeCompaction?: boolean;
  anthropicNative?: import("../../model/providers/types").AnthropicNativeOptions;
  profileId?: string;
  summarizerProfileId?: string;
  contextWindowTokens: number;
  profileTargetCompactTokens?: number;
  globalTargetCompactTokens?: number;
  reasoningLevels?: import("../../../shared/reasoning").ReasoningLevelsConfig;
  reasoning?: import("../../../shared/reasoning").ReasoningPreference;
  explicitTransport?: import("../../../shared/api-endpoint").ApiTransport;
  apiKey: string;
  model: string;
  baseUrl: string;
  provider: string;
};
export interface MainMemoryRun {
  call(input: SdkStreamRunInput & {validatePlanSend?:()=>void}): Promise<ChatResponse>;
  bindSink(sink: TranscriptSink): TranscriptSink;
  /** A Main-owned, successfully committed explicit forget receipt settles locally without any provider call. */
  settleExplicitForget?(): Promise<string | undefined>;
  getContextPolicy?(): import("../../../shared/context-policy").ContextPolicy | undefined;
  getAcceptedCompactionGeneration?(): number | undefined;
  getCompactionDiagnostics?(): import("../../../shared/context-policy").CompactionDiagnostics | undefined;
  getTurnMeter?(): import("../../../shared/harness-tier").TurnMeterSnapshot | undefined;
  getEvidenceTaint?():import("../governance/inbound-injection-probe").InboundProbeResult|undefined;
  getMemoryUse?(): import("../../../shared/context-usage").MemoryUseReceipt | undefined;
  getEvidenceUse?():import("../../../shared/context-usage").EvidenceDeliveryReceipt|undefined;
  close(): Promise<void>;
}
export interface DelegationCapability { id: DelegationCapabilityId; description: string; partners?: ReadonlyArray<{ id: string; label: string }> }
export interface DelegationRouting {
  readonly capabilities: readonly DelegationCapability[];
  /** Main-only opt-in for a normal, workspace-bound desktop task. */
  readonly localResearchBatch?: true;
  readonly researchConcurrency?: number;
  available(): boolean;
  observeTools(calls: readonly import("../../model/providers/types").ToolCall[]): void;
  userScopeChanged(): void;
}
export interface DelegationScope {
  groupId: string;
  toolCallId: string;
  /** Ordinal assigned only to an admitted, read-only Researcher branch by Main. */
  researchRoute?: number;
}
export interface AgentExecuteRequest { agentId: string; prompt: string; intent?: DelegationIntent }
export interface AgentExecuteResult { agentId: string; sessionId: string; status: TaskSessionStatus; text: string; writes?: TaskWriteEvidence[]; executionEvents?: ModelExecutionEvent[]; error?: { code: string; message: string } }
