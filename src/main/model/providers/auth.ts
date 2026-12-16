import type { Transport, ProviderCapability } from "./types";
import { hostAuthenticationHeaders } from "../../platform/security/mcp-auth-proxy";
import { LOCAL_ENDPOINT_NO_AUTH } from "../../../shared/custom-endpoint-state";

export function authHeaderFor(cap: ProviderCapability, apiKey: string,
  transport: Transport = cap.transport): Record<string, string> {
  const trimmed = typeof apiKey === "string" ? apiKey.trim() : "";
  if (transport === "ollama-native" || !trimmed || trimmed === LOCAL_ENDPOINT_NO_AUTH) return {};
  if (transport === "google-genai") return hostAuthenticationHeaders("x-goog-api-key", trimmed);
  let style = cap.authStyle;
  if (transport === "anthropic") style = cap.anthropicAuthStyle ?? cap.authStyle;
  if (style === "bearer" || style === "x-api-key") return hostAuthenticationHeaders(style, trimmed);
  throw new Error(`[vendors/auth] Provider "${cap.displayName}" has invalid authStyle: ${JSON.stringify(style)} (expected "bearer" | "x-api-key")`);
}
