import { createHash, randomBytes } from "node:crypto";
import {
  auth,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  getHostCredentialVault,
  type HostCredentialVault,
} from "../../platform/security/host-credential-vault";
import {
  createMcpOAuthEgressFetch,
  type McpOAuthEndpointBindings,
} from "../../platform/security/mcp-oauth-egress";
import type { HostFetch, PinnedEgressDependencies } from "../../platform/security/public-egress-fetch";
import { isExplicitLoopbackHost, normalizeHost } from "../../platform/security/public-egress-policy";
import type { McpServerConfig } from "./mcp-adapter";
import { createMcpCredentialRedactors, type McpCredentialRedaction } from "./mcp-credentials";
import { startLoopbackOAuthCallbackServer } from "./mcp-oauth-callback";

const LOOPBACK_REDIRECT_IDENTITY = "http://127.0.0.1/oauth/callback";

interface McpOAuthVaultPayload {
  tokens?: OAuthTokens;
  clientInformation?: OAuthClientInformationMixed;
  discoveryState?: OAuthDiscoveryState;
}

export interface McpOAuthProviderOptions {
  config: McpServerConfig;
  vault?: HostCredentialVault;
  vaultRef?: string;
  onVaultRefChange?: (ref: string | undefined) => boolean | void;
  redirectUrl?: string | URL;
  /** An already authorized grant; do not open a browser or a callback listener. */
  restoreOnly?: boolean;
  state?: string;
  allowExplicitLoopback?: boolean;
  openAuthorizationUrl?: (url: URL) => void | Promise<void>;
  clientName?: string;
}

export interface AuthorizeMcpOAuthOptions extends PinnedEgressDependencies {
  config: McpServerConfig;
  openAuthorizationUrl: (url: URL) => void | Promise<void>;
  vault?: HostCredentialVault;
  vaultRef?: string;
  onVaultRefChange?: (ref: string | undefined) => boolean | void;
  allowExplicitLoopback?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  scope?: string;
  clientName?: string;
}

export interface AuthorizeMcpOAuthResult {
  provider: McpOAuthClientProvider;
  fetch: HostFetch;
  vaultRef: string | undefined;
}

export function oauthVaultOwner(config: McpServerConfig): string {
  const bind = JSON.stringify([
    config.id,
    config.transport,
    config.url ?? "",
    config.command ?? "",
    config.args ?? [],
    config.cwd ?? "",
  ]);
  return "mcp-oauth:" + createHash("sha256").update(bind).digest("hex");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeRemoveVaultRef(vault: HostCredentialVault, owner: string, ref: string | undefined): void {
  if (!ref) return;
  try {
    vault.remove(owner, ref);
  } catch {
    // Ignore already-removed or missing entries during rotation/cleanup.
  }
}

export class McpOAuthClientProvider implements OAuthClientProvider {
  private readonly owner: string;
  private readonly vault: HostCredentialVault;
  private readonly preservedVaultRef: string | undefined;
  private currentVaultRef: string | undefined;
  private readonly onVaultRefChange?: (ref: string | undefined) => boolean | void;
  private readonly allowExplicitLoopback: boolean;
  private openAuthorizationUrlCallback?: (url: URL) => void | Promise<void>;
  private readonly clientName: string;
  private currentRedirectUrl: string | URL | undefined;
  private currentState: string;
  // PKCE codeVerifier stays exclusively in Main memory.
  private currentCodeVerifier: string | undefined;
  private readonly activeRedactions = new Set<Set<string>>();

  constructor(options: McpOAuthProviderOptions) {
    this.owner = oauthVaultOwner(options.config);
    this.vault = options.vault ?? getHostCredentialVault();
    this.preservedVaultRef = options.vaultRef;
    this.currentVaultRef = options.vaultRef;
    this.onVaultRefChange = options.onVaultRefChange;
    this.allowExplicitLoopback = Boolean(options.allowExplicitLoopback);
    this.openAuthorizationUrlCallback = options.restoreOnly ? undefined : options.openAuthorizationUrl;
    this.clientName = options.clientName ?? "Firefly";
    // SDK 1.32.2 interprets a missing redirectUrl as a different, noninteractive grant
    // and skips refresh. Refresh itself sends no redirect_uri. Only interactive authorization binds a port.
    this.currentRedirectUrl = options.restoreOnly ? LOOPBACK_REDIRECT_IDENTITY : options.redirectUrl;
    this.currentState = options.state ?? randomBytes(32).toString("base64url");
  }

  getVaultRef(): string | undefined {
    return this.currentVaultRef;
  }

  setRedirectUrl(redirectUrl: string | URL | undefined): void {
    this.currentRedirectUrl = redirectUrl;
  }

  get redirectUrl(): string | URL | undefined {
    return this.currentRedirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    const redirectUri = this.currentRedirectUrl
      ? String(this.currentRedirectUrl)
      : LOOPBACK_REDIRECT_IDENTITY;
    return {
      client_name: this.clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
    };
  }

  state(): string {
    return this.currentState;
  }

  private credentialValues(payload: McpOAuthVaultPayload): string[] {
    const token: Record<string, unknown> = isPlainRecord(payload.tokens) ? payload.tokens : {};
    const client: Record<string, unknown> = isPlainRecord(payload.clientInformation) ? payload.clientInformation : {};
    return [token.access_token, token.refresh_token, token.id_token, client.client_secret]
      .filter((value): value is string => typeof value === "string" && value !== "");
  }

  private noteCredentialValues(payload: McpOAuthVaultPayload): void {
    if (this.activeRedactions.size === 0) return;
    const values = this.credentialValues(payload);
    for (const active of this.activeRedactions) for (const value of values) active.add(value);
  }

  beginCredentialRedaction(): McpCredentialRedaction {
    const active = new Set(this.credentialValues(this.readVaultPayload()));
    this.activeRedactions.add(active);
    return {
      ...createMcpCredentialRedactors(() => [...active]),
      close: () => {
        this.activeRedactions.delete(active);
        active.clear();
      },
    };
  }

  private readVaultPayload(): McpOAuthVaultPayload {
    if (!this.currentVaultRef) return {};
    const raw = this.vault.get(this.owner, this.currentVaultRef);
    if (!isPlainRecord(raw)) {
      throw new Error("MCP_CREDENTIAL_UNREADABLE");
    }
    const payload = raw as McpOAuthVaultPayload;
    this.noteCredentialValues(payload);
    return payload;
  }

  private writeVaultPayload(next: McpOAuthVaultPayload): void {
    const previousRef = this.currentVaultRef;
    const isEmpty = !next.tokens && !next.clientInformation && !next.discoveryState;
    if (isEmpty) {
      this.currentVaultRef = undefined;
      if (this.onVaultRefChange) {
        const persistedByCaller = this.onVaultRefChange(undefined);
        if (persistedByCaller === false && previousRef && previousRef !== this.preservedVaultRef) {
          safeRemoveVaultRef(this.vault, this.owner, previousRef);
        }
        return;
      }
      safeRemoveVaultRef(this.vault, this.owner, previousRef);
      return;
    }
    const nextRef = this.vault.put(this.owner, next);
    this.currentVaultRef = nextRef;
    this.noteCredentialValues(next);
    if (this.onVaultRefChange) {
      const persistedByCaller = this.onVaultRefChange(nextRef);
      if (persistedByCaller === false && previousRef && previousRef !== this.preservedVaultRef) {
        safeRemoveVaultRef(this.vault, this.owner, previousRef);
      }
      return;
    }
    safeRemoveVaultRef(this.vault, this.owner, previousRef);
  }

  getEndpointBindings(): McpOAuthEndpointBindings | undefined {
    const discovery = this.discoveryState();
    if (!discovery) return undefined;
    const issuer = typeof discovery.authorizationServerUrl === "string"
      ? discovery.authorizationServerUrl
      : undefined;
    return {
      issuer,
      authorizationServerUrl: issuer,
      resourceMetadataUrl: discovery.resourceMetadataUrl,
      authorizationEndpoint: discovery.authorizationServerMetadata?.authorization_endpoint,
      tokenEndpoint: discovery.authorizationServerMetadata?.token_endpoint,
      registrationEndpoint: discovery.authorizationServerMetadata?.registration_endpoint,
    };
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.readVaultPayload().clientInformation;
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
    const payload = this.readVaultPayload();
    const boundIssuer = payload.discoveryState?.authorizationServerUrl
      ?? (typeof payload.clientInformation?.issuer === "string" ? payload.clientInformation.issuer : undefined);
    const stamped: OAuthClientInformationMixed = boundIssuer
      ? { ...clientInformation, issuer: boundIssuer }
      : { ...clientInformation };
    this.writeVaultPayload({
      ...payload,
      clientInformation: stamped,
    });
  }

  tokens(): OAuthTokens | undefined {
    return this.readVaultPayload().tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    const payload = this.readVaultPayload();
    const boundIssuer = payload.discoveryState?.authorizationServerUrl
      ?? (typeof payload.tokens?.issuer === "string" ? payload.tokens.issuer : undefined);
    // Bound issuer must never be overwritten by an untrusted token response field.
    const stamped: OAuthTokens = boundIssuer
      ? { ...tokens, issuer: boundIssuer }
      : { ...tokens };
    this.writeVaultPayload({
      ...payload,
      tokens: stamped,
    });
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.readVaultPayload().discoveryState;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    const payload = this.readVaultPayload();
    this.writeVaultPayload({
      ...payload,
      discoveryState: state,
    });
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.currentCodeVerifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.currentCodeVerifier) {
      throw new Error("MCP_OAUTH_VERIFIER_MISSING");
    }
    return this.currentCodeVerifier;
  }

  finishInteractiveAuthorization(): void {
    this.openAuthorizationUrlCallback = undefined;
    this.currentCodeVerifier = undefined;
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.openAuthorizationUrlCallback) {
      throw new Error("MCP_OAUTH_INTERACTIVE_REQUIRED");
    }
    if (!["http:", "https:"].includes(authorizationUrl.protocol)
      || authorizationUrl.username
      || authorizationUrl.password
      || authorizationUrl.hash) {
      throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
    }

    const host = normalizeHost(authorizationUrl.hostname);
    const isLoopback = this.allowExplicitLoopback && isExplicitLoopbackHost(host);
    if (!isLoopback && authorizationUrl.protocol !== "https:") {
      throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
    }

    const discovery = this.discoveryState();
    const boundAuthEndpoint = discovery?.authorizationServerMetadata?.authorization_endpoint;
    if (!boundAuthEndpoint) {
      throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
    }

    let expectedUrl: URL;
    try {
      expectedUrl = new URL(boundAuthEndpoint);
    } catch {
      throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
    }

    if (
      authorizationUrl.origin !== expectedUrl.origin
      || authorizationUrl.pathname !== expectedUrl.pathname
    ) {
      throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
    }

    if (authorizationUrl.searchParams.get("code_challenge_method") !== "S256") {
      throw new Error("MCP_OAUTH_ENDPOINT_DENIED");
    }
    if (authorizationUrl.searchParams.get("state") !== this.currentState) {
      throw new Error("MCP_OAUTH_STATE_MISMATCH");
    }

    await this.openAuthorizationUrlCallback(authorizationUrl);
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "verifier" || scope === "all") {
      this.currentCodeVerifier = undefined;
    }
    if (scope === "verifier") return;

    const payload = this.readVaultPayload();
    if (scope === "all") {
      this.writeVaultPayload({});
      return;
    }
    this.writeVaultPayload({
      tokens: scope === "tokens" ? undefined : payload.tokens,
      clientInformation: scope === "client" ? undefined : payload.clientInformation,
      discoveryState: scope === "discovery" ? undefined : payload.discoveryState,
    });
  }
}

const DEFAULT_OAUTH_FLOW_TIMEOUT_MS = 120_000;

export async function authorizeMcpOAuth(
  options: AuthorizeMcpOAuthOptions,
): Promise<AuthorizeMcpOAuthResult> {
  if (options.config.transport === "stdio" || !options.config.url) {
    throw new Error("MCP_ENDPOINT_REQUIRED");
  }
  if (options.signal?.aborted) {
    throw new Error("MCP_OAUTH_CANCELLED");
  }

  const vault = options.vault ?? getHostCredentialVault();
  const resourceEndpoint = new URL(options.config.url);
  const allowExplicitLoopback = Boolean(options.allowExplicitLoopback);
  const state = randomBytes(32).toString("base64url");
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_FLOW_TIMEOUT_MS;
  const flowAbort = new AbortController();
  const abortReason = (): Error =>
    flowAbort.signal.reason instanceof Error
      ? flowAbort.signal.reason
      : new Error("MCP_OAUTH_CANCELLED");

  const onExternalAbort = () => {
    flowAbort.abort(new Error("MCP_OAUTH_CANCELLED"));
  };
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const deadlineTimer = setTimeout(() => {
    flowAbort.abort(new Error("MCP_OAUTH_CALLBACK_TIMEOUT"));
  }, timeoutMs);

  let onFlowAbortReject: (() => void) | undefined;
  const flowAborted = new Promise<never>((_resolve, reject) => {
    onFlowAbortReject = () => reject(abortReason());
    if (flowAbort.signal.aborted) {
      onFlowAbortReject();
    } else {
      flowAbort.signal.addEventListener("abort", onFlowAbortReject, { once: true });
    }
  });
  void flowAborted.catch(() => undefined);

  const raceWithAbort = <T>(promise: Promise<T>): Promise<T> =>
    Promise.race([promise, flowAborted]);

  let callback: Awaited<ReturnType<typeof startLoopbackOAuthCallbackServer>> | undefined;
  let provider: McpOAuthClientProvider | undefined;
  try {
    callback = await startLoopbackOAuthCallbackServer({
      expectedState: state,
      timeoutMs,
      signal: flowAbort.signal,
    });
    // Handle early callback timeout/cancellation immediately so it never becomes an unhandled rejection during discovery.
    void callback.waitForCode.catch(() => undefined);

    provider = new McpOAuthClientProvider({
      config: options.config,
      vault,
      vaultRef: options.vaultRef,
      onVaultRefChange: options.onVaultRefChange,
      redirectUrl: callback.redirectUri,
      state,
      allowExplicitLoopback,
      openAuthorizationUrl: options.openAuthorizationUrl,
      clientName: options.clientName,
    });

    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint,
      sameOriginForSse: options.config.transport === "sse",
      allowExplicitLoopback,
      getBindings: () => provider!.getEndpointBindings(),
      resolve: options.resolve,
      send: options.send,
    });

    const interactiveFetch: HostFetch = (input, init) => {
      if (flowAbort.signal.aborted) return Promise.reject(abortReason());
      const existingSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const combinedSignal = existingSignal
        ? AbortSignal.any([existingSignal, flowAbort.signal])
        : flowAbort.signal;
      return fetchFn(input, { ...init, signal: combinedSignal });
    };

    const initial = await raceWithAbort(auth(provider, {
      serverUrl: resourceEndpoint,
      scope: options.scope,
      fetchFn: interactiveFetch,
    }));

    if (initial === "AUTHORIZED") {
      await callback.close();
      return {
        provider,
        fetch: fetchFn,
        vaultRef: provider.getVaultRef(),
      };
    }

    const code = await raceWithAbort(callback.waitForCode);
    const completed = await raceWithAbort(auth(provider, {
      serverUrl: resourceEndpoint,
      authorizationCode: code,
      scope: options.scope,
      fetchFn: interactiveFetch,
    }));

    if (completed !== "AUTHORIZED") {
      throw new Error("MCP_OAUTH_AUTHORIZATION_DENIED");
    }

    return {
      provider,
      fetch: fetchFn,
      vaultRef: provider.getVaultRef(),
    };
  } catch (error) {
    if (callback) await callback.close();
    const tempRef = provider?.getVaultRef();
    if (tempRef && tempRef !== options.vaultRef) {
      safeRemoveVaultRef(vault, oauthVaultOwner(options.config), tempRef);
    }
    if (flowAbort.signal.aborted) {
      throw abortReason();
    }
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
    if (onFlowAbortReject) flowAbort.signal.removeEventListener("abort", onFlowAbortReject);
    options.signal?.removeEventListener("abort", onExternalAbort);
    // Background refresh can fail, but only a new settings authorization may open a browser.
    provider?.finishInteractiveAuthorization();
  }
}

export function forgetMcpOAuthCredential(
  config: McpServerConfig,
  vaultRef?: string,
  vault?: HostCredentialVault,
): void {
  const ref = vaultRef ?? config.vaultRef;
  if (!ref) return;
  (vault ?? getHostCredentialVault()).remove(oauthVaultOwner(config), ref);
}
