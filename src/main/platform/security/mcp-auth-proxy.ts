type HostFetch = typeof fetch;

/** Kept in Main; callers supply only the credential of the already selected provider. */
export function hostAuthenticationHeaders(style: "bearer" | "x-api-key" | "x-goog-api-key", token: string): Record<string, string> {
  if (!token) return {};
  return style === "bearer" ? { Authorization: "Bearer " + token } : { [style]: token };
}

/** Main-only fetch wrapper. Only approved HTTPS destinations can receive a credential. */
export class McpAuthProxy {
  constructor(private readonly send: HostFetch = globalThis.fetch.bind(globalThis)) {}

  forEndpoint(endpoint: URL, readToken?: () => string, options: { sameOriginForSse?: boolean } = {}): HostFetch {
    const approved = new URL(endpoint);
    return async (input, init) => {
      const target = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (!["http:", "https:"].includes(target.protocol) || target.origin !== approved.origin
        || (!options.sameOriginForSse && target.pathname !== approved.pathname)
        || target.username || target.password || target.hash) {
        throw Error("MCP_AUTH_DESTINATION_DENIED");
      }
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (readToken) {
        if (target.protocol !== "https:") throw Error("MCP_AUTH_REQUIRES_HTTPS");
        const token = readToken();
        if (!token || /[\u0000-\u0020\u007f]/.test(token)) throw Error("MCP_AUTH_TOKEN_INVALID");
        for (const [name,value] of Object.entries(hostAuthenticationHeaders("bearer", token))) headers.set(name,value);
      }
      return this.send(input, { ...init, headers, redirect: "error" });
    };
  }
}
