export type CustomEndpointMode = "cloud" | "local";
export const CUSTOM_ENDPOINT_PROVIDERS = { cloud: "自定义端点（云端）", local: "自定义端点（本地）" } as const;
export type CustomEndpointPresentation = {
  baseUrlPlaceholder: string; apiKeyOptional: boolean; displayName: string;
};
export type CustomEndpointConfigInput = { apiKey: string; model: string; baseUrl: string };

const endpointViews: Record<CustomEndpointMode, CustomEndpointPresentation> = {
  cloud: { displayName: "自定义云端", apiKeyOptional: false, baseUrlPlaceholder: "https://your-provider.example/v1" },
  local: { displayName: "本地模型", apiKeyOptional: true, baseUrlPlaceholder: "http://127.0.0.1:11434/v1" },
};
export function getCustomEndpointProvider(mode: CustomEndpointMode): string {
  return CUSTOM_ENDPOINT_PROVIDERS[mode];
}
export function getCustomEndpointMode(provider: string): CustomEndpointMode | null {
  switch (provider) {
    case CUSTOM_ENDPOINT_PROVIDERS.cloud: return "cloud";
    case CUSTOM_ENDPOINT_PROVIDERS.local: return "local";
    default: return null;
  }
}
export function getCustomEndpointPresentation(mode: CustomEndpointMode): CustomEndpointPresentation {
  return endpointViews[mode];
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(baseUrl.trim()).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isLocalModelEndpoint(config: { provider?: string; baseUrl?: string }): boolean {
  if (typeof config.provider === "string" && getCustomEndpointMode(config.provider) === "local") return true;
  return isLoopbackBaseUrl(config.baseUrl);
}

/** Non-secret marker for a local profile deliberately configured without authentication. */
export const LOCAL_ENDPOINT_NO_AUTH = "__FIREFLY_LOCAL_NO_AUTH__";
