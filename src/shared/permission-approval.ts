export type ToolRiskLevel = "safe" | "fs-read" | "fs-write" | "shell" | "network" | "input-control";
export type ApprovalOrigin = { agentId?: string; agentName?: string; childRunId?: string; toolCallId?: string };
export type RejectAndStopRequest = {
  intent: "reject-and-stop";
  id: string;
  runId: string;
  sessionId: string;
  toolCallId: string;
};
export type RejectAndStopReceipt = { ok: true; summary: "write-file" } | { ok: false };
export type ApprovalRequest = ApprovalOrigin & {
  canRejectAndStop?: true;
  runId?: string;
  risk: ToolRiskLevel;
  risks?: ToolRiskLevel[];
  declaredBy?: string;
  approvalTarget?: string;
  args: Record<string, unknown>;
  toolDescription: string;
  toolName: string;
  toolId: string;
  id: string;
};
export type ApprovalSettleReason = "answered" | "cancelled" | "unavailable";
export type ApprovalSettledPayload = { reason: ApprovalSettleReason; runId?: string; id: string };
