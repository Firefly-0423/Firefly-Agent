// Real installed MCP SDK and EventSource with DNS and every fetch substituted: no network I/O.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectMcpServer, disconnectMcpServer } from "./mcp-adapter";
import { classifyMcpFailure } from "./mcp-failure";
import { LogTag, logger } from "../../base/logging/logger";
import { McpSseClientTransport } from "./mcp-sse-client-transport";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";

const network = vi.hoisted(() => ({ resolve: vi.fn(), fetch: vi.fn() }));
vi.mock("node:dns/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:dns/promises")>(),
  lookup: network.resolve,
}));
vi.mock("electron", () => ({ app: { getPath: () => { throw new Error("real userData forbidden"); } } }));

const server = { id: "sse-diagnostics", name: "Synthetic SSE", transport: "sse", url: "https://mcp.example.com/sse" } as const;
const connectionError = () => connectMcpServer(server).then(
  () => { throw new Error("expected synthetic connection failure"); },
  error => error,
);

function serverStream() {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("event: endpoint\ndata: /messages\n\n"));
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", network.fetch);
  network.resolve.mockResolvedValue([{ address: "1.1.1.1", family: 4 }]);
});
afterEach(async () => {
  await disconnectMcpServer(server.id);
  vi.unstubAllGlobals();
});

describe("MCP SSE failure classification through the installed SDK", () => {
  it("preserves an outbound policy rejection at the stream open and makes no send", async () => {
    network.resolve.mockResolvedValue([]);
    expect(classifyMcpFailure(await connectionError(), "sse")).toBe("remote-egress-denied");
    expect(network.fetch).not.toHaveBeenCalled();
  });

  it("preserves an operating-system network denial at the stream open", async () => {
    network.fetch.mockRejectedValueOnce(new TypeError("synthetic fetch error", {
      cause: Object.assign(new Error("synthetic network detail"), { code: "EACCES", syscall: "connect" }),
    }));
    expect(classifyMcpFailure(await connectionError(), "sse")).toBe("remote-network-permission-denied");
    expect(network.fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves a confirmed HTTP 403 on the session POST after the stream is open", async () => {
    network.fetch.mockResolvedValueOnce(serverStream()).mockResolvedValueOnce(new Response("synthetic-private-body", { status: 403 }));
    expect(classifyMcpFailure(await connectionError(), "sse")).toBe("remote-forbidden");
    expect(network.fetch).toHaveBeenCalledTimes(2);
    expect(network.fetch.mock.calls[1][1].method).toBe("POST");
  });

  it("does not change the existing 401 authentication challenge", async () => {
    network.fetch.mockResolvedValueOnce(new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }));
    const error = await connectionError();
    expect(error).toMatchObject({ code: 401 });
    expect(network.fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps simultaneous session POST diagnostics separate", async () => {
    type Json = { id: number };
    const transport = new McpSseClientTransport(new URL(server.url), {
      fetch: async (_input, init) => {
        if (init?.method !== "POST") return serverStream();
        const message = JSON.parse(String(init.body)) as Json;
        return new Response(null, { status: message.id === 1 ? 403 : 500 });
      },
    });
    try {
      await transport.start();
      const results = await Promise.allSettled([1, 2].map(id => transport.send({ jsonrpc: "2.0", id, method: "ping" })));
      expect(results.map(result => result.status === "rejected" ? classifyMcpFailure(result.reason, "sse") : result.status))
        .toEqual(["remote-forbidden", "remote-failed"]);
    } finally {
      await transport.close();
    }
  });

  it("continues to apply the provider's normal headers on the guarded stream and POST", async () => {
    const requests: RequestInit[] = [];
    const provider = {
      tokens: async () => ({ token_type: "Bearer", access_token: "synthetic-sse-only" }),
    } as OAuthClientProvider;
    const transport = new McpSseClientTransport(new URL(server.url), {
      authProvider: provider, redirectPolicy: "follow",
      fetch: async (_input, init) => {
        if (init) requests.push(init);
        return init?.method === "POST" ? new Response(null, { status: 202 }) : serverStream();
      },
    });
    try {
      await transport.start();
      await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
      expect(requests.map(init => new Headers(init.headers).get("authorization")))
        .toEqual(["Bearer synthetic-sse-only", "Bearer synthetic-sse-only"]);
    } finally {
      await transport.close();
    }
  });

  it("writes only the fixed denial category in the Main log for the real HTTP adapter", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    network.resolve.mockResolvedValueOnce([{ address: "198.18.0.7", family: 4 }]);
    try {
      const error = await connectMcpServer({ ...server, transport: "http", url: "https://mcp.example.com/mcp" }).catch(value => value);
      expect(classifyMcpFailure(error, "http")).toBe("remote-egress-denied");
      expect(warn).toHaveBeenCalledWith(LogTag.MCP, "远程 MCP 握手失败:", "remote-egress-denied", "egress-stage=dns-fake-ip");
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/198\.18\.|mcp\.example/);
      expect(network.fetch).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("does not inherit an earlier connection's classification", async () => {
    network.resolve.mockResolvedValueOnce([]);
    expect(classifyMcpFailure(await connectionError(), "sse")).toBe("remote-egress-denied");
    network.fetch.mockRejectedValueOnce(new Error("MCP_EGRESS_DENIED"));
    expect(classifyMcpFailure(await connectionError(), "sse")).toBe("remote-failed");
  });
});
