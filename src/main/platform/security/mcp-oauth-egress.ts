import { isExplicitLoopbackHost, normalizeHost } from "./public-egress-policy";
import {
  createPinnedNoRedirectFetch,
  type HostFetch,
  type PinnedEgressDependencies,
} from "./public-egress-fetch";

export type McpOAuthRequestRole = "resource" | "discovery" | "registration" | "token";

export interface McpOAuthEndpointBindings {
  issuer?: string;
  authorizationServerUrl?: string;
  resourceMetadataUrl?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
}

export interface McpOAuthEgressOptions extends PinnedEgressDependencies {
  resourceEndpoint: URL;
  sameOriginForSse?: boolean;
  allowExplicitLoopback?: boolean;
  bindings?: McpOAuthEndpointBindings;
  getBindings?: () => McpOAuthEndpointBindings | undefined;
}

const TOKEN_ONLY_PARAMS = new Set([
  "grant_type",
  "refresh_token",
  "code_verifier",
  "client_secret",
]);

const FORBIDDEN_TOKEN_PARAMS = new Set(["access_token"]);

function parseUrlSafe(raw: string | undefined): URL | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function sameOriginAndPath(a: URL, b: URL): boolean {
  return a.origin === b.origin && a.pathname === b.pathname;
}

function isWellKnownDiscoveryPath(pathname: string): "prm" | "as" | undefined {
  if (
    pathname === "/.well-known/oauth-protected-resource"
    || pathname.startsWith("/.well-known/oauth-protected-resource/")
  ) {
    return "prm";
  }
  if (
    pathname === "/.well-known/oauth-authorization-server"
    || pathname.startsWith("/.well-known/oauth-authorization-server/")
    || pathname === "/.well-known/openid-configuration"
    || pathname.startsWith("/.well-known/openid-configuration/")
    || pathname.endsWith("/.well-known/openid-configuration")
  ) {
    return "as";
  }
  return undefined;
}

function collectParamKeys(url: URL, init?: RequestInit): Set<string> {
  const keys = new Set<string>();
  for (const key of url.searchParams.keys()) {
    keys.add(key);
  }
  const body = init?.body;
  if (body instanceof URLSearchParams) {
    for (const key of body.keys()) keys.add(key);
  } else if (typeof body === "string" && body.length > 0) {
    const trimmed = body.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const key of Object.keys(parsed)) keys.add(key);
        }
      } catch {
        // Not valid JSON; check URLSearchParams fallback below if needed
      }
    } else if (trimmed.includes("=")) {
      for (const key of new URLSearchParams(trimmed).keys()) keys.add(key);
    }
  }
  return keys;
}

function requiresHttps(target: URL, allowExplicitLoopback: boolean): boolean {
  if (target.protocol === "https:") return false;
  if (allowExplicitLoopback && isExplicitLoopbackHost(normalizeHost(target.hostname))) {
    return false;
  }
  return true;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Main-only OAuth 2.1 egress fetch wrapper.
 * Enforces strict role-based destination binding, credential isolation,
 * redirect="error", and pinned DNS resolution via createPinnedNoRedirectFetch.
 */
export function createMcpOAuthEgressFetch(options: McpOAuthEgressOptions): HostFetch {
  const resourceEndpoint = new URL(options.resourceEndpoint);
  const allowExplicitLoopback = Boolean(options.allowExplicitLoopback);
  const sameOriginForSse = Boolean(options.sameOriginForSse);

  const discoveredAsOrigins = new Set<string>();
  let discoveredBindings: McpOAuthEndpointBindings = {};

  const pinnedFetch = createPinnedNoRedirectFetch(
    {
      allowExplicitLoopback,
      deniedErrorCode: "MCP_OAUTH_ENDPOINT_DENIED",
      resolve: options.resolve,
      send: options.send,
    },
  );

  const resolveEffectiveBindings = (): McpOAuthEndpointBindings => {
    const dynamic = options.getBindings?.();
    return {
      ...discoveredBindings,
      ...options.bindings,
      ...dynamic,
    };
  };

  const classifyTarget = (target: URL, bindings: McpOAuthEndpointBindings): McpOAuthRequestRole => {
    const boundToken = parseUrlSafe(bindings.tokenEndpoint);
    if (boundToken && sameOriginAndPath(target, boundToken)) {
      return "token";
    }

    const boundRegistration = parseUrlSafe(bindings.registrationEndpoint);
    if (boundRegistration && sameOriginAndPath(target, boundRegistration)) {
      return "registration";
    }

    const boundResourceMeta = parseUrlSafe(bindings.resourceMetadataUrl);
    if (boundResourceMeta && sameOriginAndPath(target, boundResourceMeta)) {
      return "discovery";
    }

    const wellKnownKind = isWellKnownDiscoveryPath(target.pathname);
    if (wellKnownKind === "prm" && target.origin === resourceEndpoint.origin) {
      return "discovery";
    }
    if (wellKnownKind === "as") {
      const allowedAsOrigins = new Set<string>([
        resourceEndpoint.origin,
        ...discoveredAsOrigins,
      ]);
      const boundAs = parseUrlSafe(bindings.authorizationServerUrl);
      if (boundAs) allowedAsOrigins.add(boundAs.origin);
      const boundIssuer = parseUrlSafe(bindings.issuer);
      if (boundIssuer) allowedAsOrigins.add(boundIssuer.origin);
      if (allowedAsOrigins.has(target.origin)) {
        return "discovery";
      }
    }

    if (
      target.origin === resourceEndpoint.origin
      && (sameOriginForSse || target.pathname === resourceEndpoint.pathname)
    ) {
      return "resource";
    }

    throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
  };

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let target: URL;
    try {
      target = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    } catch {
      throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
    }

    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password || target.hash) {
      throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
    }

    const bindings = resolveEffectiveBindings();
    const role = classifyTarget(target, bindings);

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const authHeader = headers.get("authorization");
    const paramKeys = collectParamKeys(target, init);

    const hasTokenOnlyParams = [...TOKEN_ONLY_PARAMS].some((key) => paramKeys.has(key));
    const hasForbiddenTokenParams = [...FORBIDDEN_TOKEN_PARAMS].some((key) => paramKeys.has(key));

    if (role !== "token" && hasTokenOnlyParams) {
      throw new Error("MCP_AUTH_DESTINATION_DENIED");
    }

    switch (role) {
      case "resource": {
        if (authHeader !== null) {
          if (!/^Bearer\s+\S+$/i.test(authHeader.trim())) {
            throw new Error("MCP_AUTH_DESTINATION_DENIED");
          }
          if (requiresHttps(target, allowExplicitLoopback)) {
            throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
          }
        }
        break;
      }
      case "discovery": {
        if (authHeader !== null || hasForbiddenTokenParams) {
          throw new Error("MCP_AUTH_DESTINATION_DENIED");
        }
        break;
      }
      case "registration": {
        if (authHeader !== null || hasForbiddenTokenParams) {
          throw new Error("MCP_AUTH_DESTINATION_DENIED");
        }
        if (requiresHttps(target, allowExplicitLoopback)) {
          throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
        }
        break;
      }
      case "token": {
        if (requiresHttps(target, allowExplicitLoopback)) {
          throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
        }
        if (hasForbiddenTokenParams) {
          throw new Error("MCP_AUTH_DESTINATION_DENIED");
        }
        if (authHeader !== null && !/^Basic\s+\S+$/i.test(authHeader.trim())) {
          throw new Error("MCP_AUTH_DESTINATION_DENIED");
        }
        break;
      }
    }

    const response = await pinnedFetch(input, { ...init, redirect: "error" });

    // Record discovered AS origins and endpoints from successful discovery responses
    // when not already locked by caller bindings.
    if (role === "discovery" && response.ok) {
      try {
        const cloned = response.clone();
        const data: unknown = await cloned.json();
        if (isJsonRecord(data)) {
          if (Array.isArray(data.authorization_servers)) {
            for (const entry of data.authorization_servers) {
              if (typeof entry === "string") {
                const asUrl = parseUrlSafe(entry);
                if (asUrl) discoveredAsOrigins.add(asUrl.origin);
              }
            }
          }
          if (typeof data.token_endpoint === "string" && !bindings.tokenEndpoint) {
            const tokenUrl = parseUrlSafe(data.token_endpoint);
            if (tokenUrl) {
              discoveredBindings = {
                ...discoveredBindings,
                tokenEndpoint: tokenUrl.href,
              };
            }
          }
          if (typeof data.registration_endpoint === "string" && !bindings.registrationEndpoint) {
            const regUrl = parseUrlSafe(data.registration_endpoint);
            if (regUrl) {
              discoveredBindings = {
                ...discoveredBindings,
                registrationEndpoint: regUrl.href,
              };
            }
          }
          if (typeof data.authorization_endpoint === "string" && !bindings.authorizationEndpoint) {
            const authUrl = parseUrlSafe(data.authorization_endpoint);
            if (authUrl) {
              discoveredBindings = {
                ...discoveredBindings,
                authorizationEndpoint: authUrl.href,
              };
            }
          }
          if (typeof data.issuer === "string" && !bindings.issuer) {
            discoveredBindings = {
              ...discoveredBindings,
              issuer: data.issuer,
            };
          }
        }
      } catch {
        // Ignore non-JSON discovery responses; SDK will handle parsing errors.
      }
    }

    return response;
  };
}
