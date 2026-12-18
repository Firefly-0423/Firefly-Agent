/** The only diagnostic values MCP settings may receive across IPC. */
export const MCP_REMOTE_FAILURE_REASONS = [
  "remote-egress-denied",
  "remote-network-permission-denied",
  "remote-forbidden",
  "remote-failed",
] as const;

export const MCP_FAILURE_REASONS = [
  "command-not-found", "permission-denied", "timeout", "exited", "unreachable", "failed",
  ...MCP_REMOTE_FAILURE_REASONS,
] as const;

export type McpFailureReason = typeof MCP_FAILURE_REASONS[number];
