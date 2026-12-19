import { EgressPolicyDeniedError } from "./egress-policy-denied-error";
import type { DohResolver } from "./egress-tun-compat";
import { isExplicitLoopbackHost, type AddressResolver } from "./public-egress-policy";
import { createPinnedNoRedirectFetch, type HostFetch } from "./public-egress-fetch";

/** Kept in Main; callers supply only the credential of the already selected provider. */
export function hostAuthenticationHeaders(style: "bearer" | "x-api-key" | "x-goog-api-key", token: string): Record<string, string> {
  if (!token) return {};
  return style === "bearer" ? { Authorization: "Bearer " + token } : { [style]: token };
}

/** Main-only fetch wrapper. Only approved HTTPS destinations can receive a credential, and all HTTP(S) egress is pinned and non-redirecting. */
export class McpAuthProxy {
  constructor(
    private readonly send?: HostFetch,
    private readonly resolve?: AddressResolver,
    private readonly resolveVerified?: DohResolver,
  ) {}

  forEndpoint(endpoint: URL, readToken?: () => string, options: { sameOriginForSse?: boolean } = {}): HostFetch {
    const approved = new URL(endpoint);
    const allowExplicitLoopback = isExplicitLoopbackHost(approved.hostname);
    const actualSend = this.send ?? globalThis.fetch.bind(globalThis);
    const sendWithAuth: HostFetch = async (input, init) => {
      if (!readToken) {
        return actualSend(input, { ...init, redirect: "error" });
      }
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const token = readToken();
      if (!token || /[\u0000-\u0020\u007f]/.test(token)) throw Error("MCP_AUTH_TOKEN_INVALID");
      for (const [name, value] of Object.entries(hostAuthenticationHeaders("bearer", token))) headers.set(name, value);
      return actualSend(input, { ...init, headers, redirect: "error" });
    };
    const pinnedFetch = createPinnedNoRedirectFetch(
      { allowExplicitLoopback, deniedErrorCode: "MCP_EGRESS_DENIED" },
      { send: sendWithAuth, resolve: this.resolve, resolveVerified: this.resolveVerified },
    );

    return async (input, init) => {
      const target = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (!["http:", "https:"].includes(target.protocol) || target.origin !== approved.origin
        || (!options.sameOriginForSse && target.pathname !== approved.pathname)
        || target.username || target.password || target.hash) {
        throw new EgressPolicyDeniedError("MCP_AUTH_DESTINATION_DENIED", "endpoint-policy");
      }
      if (readToken && target.protocol !== "https:") {
        throw new EgressPolicyDeniedError("MCP_AUTH_REQUIRES_HTTPS", "https-required");
      }
      return pinnedFetch(input, init);
    };
  }
}
