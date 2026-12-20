import { AsyncLocalStorage } from "node:async_hooks";
import { SSEClientTransport, type SSEClientTransportOptions } from "@modelcontextprotocol/sdk/client/sse.js";
import type { HostFetch } from "../../platform/security/public-egress-fetch";
import { classifyMcpFailure, ConfirmedMcpSseForbiddenError } from "./mcp-failure";

type Scope =
  | { kind: "open"; rejectIfKnown: (error: unknown) => void }
  | { kind: "send"; observedPost: boolean; forbidden: boolean };

type Options = Omit<SSEClientTransportOptions, "fetch" | "eventSourceInit"> & { fetch: HostFetch };

/** Keeps trusted diagnostics without changing any fetch response or the SDK's OAuth handling. */
export class McpSseClientTransport extends SSEClientTransport {
  private readonly diagnosticScope: AsyncLocalStorage<Scope>;

  constructor(endpoint: URL, { fetch, ...options }: Options) {
    const scope = new AsyncLocalStorage<Scope>();
    const eventFetch: HostFetch = async (input, init) => {
      const opening = scope.getStore();
      try {
        return await fetch(input, init);
      } catch (error) {
        // EventSource replaces the fetch error with an event containing only text and an optional status.
        if (opening?.kind === "open") opening.rejectIfKnown(error);
        throw error;
      }
    };
    const requestFetch: HostFetch = async (input, init) => {
      const request = scope.getStore();
      const observed = init?.method === "POST" && request?.kind === "send" && !request.observedPost ? request : undefined;
      if (observed) observed.observedPost = true;
      const response = await fetch(input, init);
      if (observed && response.status === 403) observed.forbidden = true;
      return response;
    };
    super(endpoint, { ...options, fetch: requestFetch, eventSourceInit: { fetch: eventFetch } });
    this.diagnosticScope = scope;
  }

  override async start(): Promise<void> {
    let reject: (error: unknown) => void = () => {};
    const knownFailure = new Promise<never>((_, fail) => { reject = fail; });
    const opening: Scope = {
      kind: "open",
      rejectIfKnown: error => {
        const reason = classifyMcpFailure(error, "sse");
        if (reason === "remote-egress-denied" || reason === "remote-network-permission-denied") reject(error);
      },
    };
    try {
      await this.diagnosticScope.run(opening, () => Promise.race([super.start(), knownFailure]));
    } finally {
      // A background reconnect may outlive this start, but cannot report into any later invocation.
      opening.rejectIfKnown = () => {};
    }
  }

  override async send(...args: Parameters<SSEClientTransport["send"]>): Promise<void> {
    const request: Scope = { kind: "send", observedPost: false, forbidden: false };
    await this.diagnosticScope.run(request, async () => {
      try {
        await super.send(...args);
      } catch (error) {
        // The SDK turns the POST's non-OK response into a plain Error. Do not inspect or retain its body.
        if (request.forbidden) throw new ConfirmedMcpSseForbiddenError();
        throw error;
      }
    });
  }
}
