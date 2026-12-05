import type { Transport, ProviderCapability } from "./types";

const LOCAL_NO_AUTH_SENTINEL = "__FIREFLY_LOCAL_NO_AUTH__";

export function authHeaderFor(cap: ProviderCapability, apiKey: string,
  transport: Transport = cap.transport): Record<string, string> {
  const trimmed = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!trimmed || trimmed === LOCAL_NO_AUTH_SENTINEL) return {};
  let style = cap.authStyle;
  if (transport === "anthropic") style = cap.anthropicAuthStyle ?? cap.authStyle;
  if (style === "bearer") return { Authorization: "Bearer " + trimmed };
  if (style === "x-api-key") return { "x-api-key": trimmed };
  throw new Error(`[vendors/auth] Provider "${cap.displayName}" has invalid authStyle: ${JSON.stringify(style)} (expected "bearer" | "x-api-key")`);
}
