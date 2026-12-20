import { createHash } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { getHostCredentialVault } from "../../platform/security/host-credential-vault";
import type { HostFetch } from "../../platform/security/public-egress-fetch";
import type { McpServerConfig } from "./mcp-adapter";
import { resolvePlaywrightMcpCliPath } from "./mcp-builtin-paths";

export function hasMcpCredentialArgument(args: readonly string[]): boolean {
  return args.some(value => /^(?:--?|\/)(?:api[-_]?key|access[-_]?token|token|secret|authorization|password|cookie)(?:$|[=:])/i.test(value));
}
export const MCP_STDIO_GRANT_REQUIRED = "MCP_STDIO_CREDENTIAL_GRANT_REQUIRED";
const BUILTIN_PLAYWRIGHT_ID = "playwright-mcp";
const ownEnv = (config: McpServerConfig): boolean => config.id === BUILTIN_PLAYWRIGHT_ID
  && config.transport === "stdio" && config.command === process.execPath
  && config.env?.ELECTRON_RUN_AS_NODE === "1" && Object.keys(config.env).length === 1
  && config.args?.length === 5 && config.args[0] === resolvePlaywrightMcpCliPath()
  && config.args[1] === "--isolated" && config.args[2] === "--headless" && config.args[3] === "--browser" && config.args[4] === "msedge";

/** Exact legacy built-in shape; a user-owned config with the same display ID is not removed. */
export function isLegacyMiniMaxBuiltin(config: McpServerConfig): boolean {
  return config.id === "minimax-web-search" && config.name === "MiniMax搜索"
    && config.transport === "stdio" && config.command === "uvx" && config.cwd === undefined
    && config.args?.join(" ") === "minimax-coding-plan-mcp -y"
    && Object.keys(config.env ?? {}).sort().join(" ") === "MINIMAX_API_HOST MINIMAX_API_KEY"
    && config.env?.MINIMAX_API_HOST === "https://api.minimaxi.com";
}

function owner(config: McpServerConfig): string {
  const bind = JSON.stringify([config.id, config.transport, config.url ?? "", config.command ?? "", config.args ?? [], config.cwd ?? ""]);
  return "mcp:" + createHash("sha256").update(bind).digest("hex");
}

type SecretData = { env?: Record<string, string>; token?: string; query?: string; quarantinedConfig?: McpServerConfig };
function remoteEndpoint(config: McpServerConfig): URL | undefined {
  if (config.transport === "stdio" || config.quarantined) return undefined;
  if (!config.url) throw Error("MCP_ENDPOINT_REQUIRED");
  const endpoint = new URL(config.url);
  if (!["http:","https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash
    || (endpoint.search && endpoint.protocol !== "https:")) throw Error("MCP_ENDPOINT_INVALID");
  return endpoint;
}
function read(config: McpServerConfig): SecretData {
  if (!config.vaultRef) return {};
  const value = getHostCredentialVault().get(owner(config), config.vaultRef);
  if (!value || typeof value !== "object") throw Error("MCP_CREDENTIAL_UNREADABLE");
  const data = value as SecretData;
  if ((data.token !== undefined && typeof data.token !== "string") ||
      (data.query !== undefined && (typeof data.query !== "string" || !data.query.startsWith("?"))) ||
      (data.env !== undefined && (typeof data.env !== "object" || Object.entries(data.env).some(([key,value]) => !key || key.includes("=") || key.includes("\0") || typeof value !== "string" || value.includes("\0"))))) {
    throw Error("MCP_CREDENTIAL_UNREADABLE");
  }
  return data;
}

function hasUnsupportedCredentialFields(config: McpServerConfig): boolean {
  return hasMcpCredentialArgument(config.args ?? []) || Object.keys(config).some(key =>
    /^(?:headers|authorization|access[-_]?token|api[-_]?key|token|password|cookie|secret)$/i.test(key));
}

export function mcpHasUnprotectedValues(config: McpServerConfig): boolean {
  if (hasUnsupportedCredentialFields(config)) return true;
  try { return Boolean((config.env && Object.keys(config.env).length && !ownEnv(config)) || (config.url && remoteEndpoint(config)?.search)); }
  catch { return true; }
}

export function protectedMcpConfig(config: McpServerConfig, token?: string, migrateLegacy = false): { config: McpServerConfig; created?: string } {
  if (config.vaultRef) {
    if (token || mcpHasUnprotectedValues(config)) throw Error("MCP_CREDENTIAL_REFERENCE_CONFLICT");
    return { config };
  }
  // Only this fixed Firefly-owned Electron/Playwright launcher keeps its non-secret runtime switch.
  const env = config.env && Object.keys(config.env).length && !ownEnv(config) ? { ...config.env } : undefined;
  let endpoint: URL | undefined;
  try {
    if (hasUnsupportedCredentialFields(config)) throw Error("MCP_CREDENTIAL_SETTINGS_REQUIRED");
    endpoint = remoteEndpoint(config);
  }
  catch (error) {
    if (!migrateLegacy) throw error;
    const next: McpServerConfig = { id: config.id, name: config.name, transport: config.transport, enabled:false, quarantined:true };
    const ref = getHostCredentialVault().put(owner(next), {quarantinedConfig:config});
    return {config:{ ...next, vaultRef:ref },created:ref};
  }
  const query = endpoint?.search || undefined;
  if (token && (config.transport === "stdio" || endpoint?.protocol !== "https:" || /[\u0000-\u0020\u007f]/.test(token))) throw Error("MCP_AUTH_TOKEN_INVALID");
  if (query && endpoint?.protocol !== "https:") throw Error("MCP_AUTH_REQUIRES_HTTPS");
  if (!env && !query && !token) return {config};
  if (endpoint) endpoint.search = "";
  const next = { ...config };
  if (env) delete next.env;
  if (endpoint) next.url = endpoint.href;
  const ref = getHostCredentialVault().put(owner(next), { ...(env ? { env } : {}), ...(token ? { token } : {}), ...(query ? { query } : {}) });
  next.vaultRef = ref;
  return {config:next, created:ref};
}
export function forgetMcpCredential(config: McpServerConfig): void {
  if (config.vaultRef) getHostCredentialVault().remove(owner(config), config.vaultRef);
}

export function mcpStdioNeedsGrant(config: McpServerConfig): boolean {
  return config.transport === "stdio" && Boolean(config.vaultRef || mcpHasUnprotectedValues(config));
}

// Exempt only documented runtime flags with a fixed public value; unknown
// fields or unexpected values remain sensitive regardless of their length.
function isPublicRuntimeEnvOption(key: string, value: string): boolean {
  return (key === "PYTHONUNBUFFERED" || key === "PYTHONDONTWRITEBYTECODE") && (value === "0" || value === "1");
}

export interface McpCredentialRedactors {
  redact(text: string): string;
  redactStructured(value: unknown): unknown;
}

export interface McpCredentialRedaction extends McpCredentialRedactors {
  close(): void;
}

/** One shared text/structure projection for static and OAuth credentials. */
export function createMcpCredentialRedactors(readSecrets: () => readonly string[]): McpCredentialRedactors {
  const makeRedactor = () => {
    const known = [...new Set(readSecrets().filter(Boolean).flatMap(secret => {
      const escaped = JSON.stringify(secret).slice(1, -1);
      try { return [secret, escaped, encodeURIComponent(secret)]; }
      catch { return [secret, escaped]; }
    }))].sort((a, b) => b.length - a.length);
    return (text: string): string => known.reduce((value, secret) => value.split(secret).join("[REDACTED]"), text);
  };
  return {
    redact: (text) => makeRedactor()(text),
    redactStructured(value) {
      const mask = makeRedactor();
      const collapse = (item: unknown): unknown => {
        if (typeof item === "string") return mask(item);
        if (Array.isArray(item)) return item.map(collapse);
        if (item && typeof item === "object") return Object.fromEntries(
          Object.entries(item).map(([key, child]) => [mask(key), collapse(child)]),
        );
        return item;
      };
      return collapse(value);
    },
  };
}

export interface McpCredentialAccess extends Partial<McpCredentialRedactors> {
  prepareStdio?: () => Record<string, string>;
  getToken?: () => string;
  getEndpoint?: () => URL;
  oauth?: { provider: OAuthClientProvider; fetch: HostFetch };
  /** OAuth snapshots are scoped to discovery or a single call, including any token rotation in flight. */
  beginRedaction?: () => McpCredentialRedaction;
}
export function authorizeMcpCredential(config: McpServerConfig, allowStdioOnce = false): McpCredentialAccess | undefined {
  if (config.quarantined) throw Error("MCP_ENDPOINT_INVALID");
  if (mcpHasUnprotectedValues(config)) throw Error("MCP_CREDENTIAL_MIGRATION_REQUIRED");
  remoteEndpoint(config);
  if (!config.vaultRef) return undefined;
  const data = read(config);
  const { redact, redactStructured } = createMcpCredentialRedactors(() => {
    const { env, token, query } = read(config);
    const values = Object.entries(env ?? {})
      .filter(([key, value]) => !isPublicRuntimeEnvOption(key, value))
      .map(([, value]) => value);
    if (token) values.push(token);
    if (query) values.push(...new URLSearchParams(query).values());
    return values;
  });
  if (config.transport === "stdio") {
    if (!allowStdioOnce || !data.env) throw Error(MCP_STDIO_GRANT_REQUIRED);
    let used = false;
    return { prepareStdio: () => {
      if (used) throw Error(MCP_STDIO_GRANT_REQUIRED);
      used = true;
      return { ...read(config).env };
    }, redact, redactStructured };
  }
  if (!config.url || (!data.query && !data.token)) throw Error("MCP_CREDENTIAL_UNREADABLE");
  return {
    getEndpoint: () => {
      const endpoint = new URL(config.url!);
      endpoint.search = read(config).query ?? "";
      return endpoint;
    },
    ...(data.token ? { getToken: () => read(config).token ?? "" } : {}),
    redact, redactStructured,
  };
}
