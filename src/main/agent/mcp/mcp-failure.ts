import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpFailureReason } from "../../../shared/mcp-failure-reasons";
import { EgressPolicyDeniedError } from "../../platform/security/egress-policy-denied-error";

export { MCP_FAILURE_REASONS, type McpFailureReason } from "../../../shared/mcp-failure-reasons";

/** Constructed only after the SSE transport observes an actual HTTP 403 response to its own POST. */
export class ConfirmedMcpSseForbiddenError extends Error {
  constructor() { super("MCP_SSE_HTTP_FORBIDDEN"); }
}

function field(error: unknown, key: string): unknown {
  return error && typeof error === "object" ? (error as Record<string, unknown>)[key] : undefined;
}

/** SDK HTTP transports expose status through status/statusCode or SseError.code. */
export function isMcpOAuthChallenge(error: unknown): boolean {
  const status = [field(error, "status"), field(error, "statusCode"), field(error, "code")];
  if (status.some(value => value === 403 || value === "403")) return false;
  return status.some(value => value === 401 || value === "401") || field(error, "name") === "UnauthorizedError";
}

export function isMcpAuthFailure(error: unknown): boolean {
  return isMcpOAuthChallenge(error) || [field(error, "status"), field(error, "statusCode"), field(error, "code")]
    .some(value => value === 403 || value === "403");
}

function isNetworkPermissionFailure(error: unknown): boolean {
  const code = field(error, "code");
  const syscall = field(error, "syscall");
  // A vault or configuration file can also return EACCES/EPERM; a file error is not a network diagnosis.
  return (code === "EACCES" || code === "EPERM") && (syscall === "connect" || syscall === "getaddrinfo" || syscall === "getnameinfo");
}

function classifyRemoteFailure(error: unknown, transport: "http" | "sse"): McpFailureReason {
  if (error instanceof EgressPolicyDeniedError) return "remote-egress-denied";
  if (transport === "sse" && error instanceof ConfirmedMcpSseForbiddenError) return "remote-forbidden";
  const cause = field(error, "cause");
  if ([error, cause].some(isNetworkPermissionFailure)) return "remote-network-permission-denied";
  // Trust the SDK's HTTP-specific error, not an arbitrary JSON-RPC code or response text.
  if (field(error, "code") === 403 && (transport === "http" ? error instanceof StreamableHTTPError : error instanceof SseError)) {
    return "remote-forbidden";
  }
  const code = field(error, "code") ?? field(cause, "code");
  if (code === "ETIMEDOUT" || code === -32001 || code === "-32001"
    || (error instanceof Error && error.message === "MCP_OAUTH_CALLBACK_TIMEOUT")) return "timeout";
  if (typeof code === "string" && /^(ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/.test(code)) return "unreachable";
  return "remote-failed";
}

/** Map errors to fixed reasons; raw commands, addresses and response text stay in Main. */
export function classifyMcpFailure(error: unknown, transport?: "stdio" | "http" | "sse"): McpFailureReason {
  if (transport === "http" || transport === "sse") return classifyRemoteFailure(error, transport);
  if (isMcpAuthFailure(error)) return "permission-denied";
  if (error instanceof Error && /^MCP_(?:STDIO_CREDENTIAL_GRANT_REQUIRED|CREDENTIAL_MIGRATION_REQUIRED|AUTH_REQUIRES_HTTPS|AUTH_DESTINATION_DENIED|EGRESS_DENIED|OAUTH_STATE_MISMATCH|OAUTH_ISSUER_MISMATCH|OAUTH_ENDPOINT_DENIED|OAUTH_INTERACTIVE_REQUIRED)$/.test(error.message)) return "permission-denied";
  if (error instanceof Error && error.message === "MCP_OAUTH_CALLBACK_TIMEOUT") return "timeout";
  const code = String(field(error, "code") ?? field(field(error, "cause"), "code") ?? "");
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (code === "ENOENT" || /\bENOENT\b|is not recognized as an internal or external command|command not found/i.test(message)) return "command-not-found";
  if (code === "EACCES" || code === "EPERM" || /\bEACCES\b|\bEPERM\b|permission denied/i.test(message)) return "permission-denied";
  if (code === "ETIMEDOUT" || code === "-32001" || /timed? ?out/i.test(message)) return "timeout";
  if (/^(ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/.test(code)
    || /\b(ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b|fetch failed|SSE error/i.test(message)) return "unreachable";
  if (code === "-32000" || /connection closed/i.test(message)) return "exited";
  return "failed";
}
