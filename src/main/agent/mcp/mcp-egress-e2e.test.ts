// End-to-end MCP egress tests using real connectMcpServer(), real SDK transports,
// and real local http.Server probes (no transport mocks).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

vi.mock("electron", () => ({ app: { getPath: () => process.cwd() } }));

import { connectMcpServer, disconnectMcpServer } from "./mcp-adapter";
import { classifyMcpFailure } from "./mcp-failure";
import { logger } from "../../base/logging/logger";
import { McpAuthProxy } from "../../platform/security/mcp-auth-proxy";
import {
  resetTunFakeIpCompatGetter,
  setTunFakeIpCompatGetter,
} from "../../platform/security/egress-tun-compat";
import type { AddressResolver } from "../../platform/security/public-egress-policy";
import { toolRegistry } from "../../tooling/registry/tool-registry";

const SERVER_IDS: string[] = [];

function trackServerId(id: string): string {
  SERVER_IDS.push(id);
  return id;
}

function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

afterEach(async () => {
  resetTunFakeIpCompatGetter();
  vi.restoreAllMocks();
  while (SERVER_IDS.length > 0) {
    const id = SERVER_IDS.pop()!;
    await disconnectMcpServer(id);
  }
  for (const tool of toolRegistry.getAllTools()) {
    toolRegistry.unregister(tool.id);
  }
});

describe("MCP egress E2E interception", () => {
  it("blocks 302 redirects to 127.0.0.1 probe for uncredentialed and credentialed HTTP/SSE MCP with 0 probe requests and 0 Authorization headers", async () => {
    let probeRequests = 0;
    let probeAuthHeaders = 0;
    const probe = await startHttpServer((req, res) => {
      probeRequests += 1;
      if (req.headers.authorization) probeAuthHeaders += 1;
      res.writeHead(200).end("ok");
    });

    const redirector = await startHttpServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${probe.port}/secret` }).end();
    });

    const secretToken = "synthetic-redirect-secret-token";

    try {
      for (const transport of ["http", "sse"] as const) {
        const uncredId = trackServerId(`e2e-redirect-uncred-${transport}`);
        const uncredErr = await connectMcpServer({
          id: uncredId,
          name: "Redirect Uncredentialed",
          transport,
          url: `http://127.0.0.1:${redirector.port}/mcp`,
        }).catch((e) => e);
        expect(uncredErr).toBeInstanceOf(Error);
        // Uncredentialed 302 triggers fetch({ redirect: "error" }) -> TypeError("fetch failed") -> "unreachable".
        expect(classifyMcpFailure(uncredErr)).toBe("unreachable");
        expect(toolRegistry.getAllTools().filter((t) => t.id.startsWith(`${uncredId}-`))).toEqual([]);

        const credId = trackServerId(`e2e-redirect-cred-${transport}`);
        const credErr = await connectMcpServer(
          {
            id: credId,
            name: "Redirect Credentialed",
            transport,
            url: `http://127.0.0.1:${redirector.port}/mcp`,
          },
          undefined,
          { getToken: () => secretToken },
        ).catch((e) => e);
        expect(credErr).toBeInstanceOf(Error);
        // Both HTTP and SSE preserve MCP_AUTH_REQUIRES_HTTPS ("permission-denied").
        expect(classifyMcpFailure(credErr)).toBe("permission-denied");
        expect(toolRegistry.getAllTools().filter((t) => t.id.startsWith(`${credId}-`))).toEqual([]);
      }

      expect(probeRequests).toBe(0);
      expect(probeAuthHeaders).toBe(0);
    } finally {
      await closeHttpServer(redirector.server);
      await closeHttpServer(probe.server);
    }
  });

  it("blocks private, metadata, Fake-IP, .local, and .localhost URLs for uncredentialed and credentialed HTTP/SSE MCP without leaking IP or token", async () => {
    const secretToken = "synthetic-egress-secret-token";
    const blockedTargets = [
      { url: "http://169.254.169.254/mcp", leak: "169.254.169.254" },
      { url: "http://10.0.0.1/mcp", leak: "10.0.0.1" },
      { url: "https://198.18.0.1/mcp", leak: "198.18.0.1" },
      { url: "http://foo.local/mcp", leak: "foo.local" },
      { url: "http://foo.localhost/mcp", leak: "foo.localhost" },
    ] as const;

    const capturedLogs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      capturedLogs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "warn").mockImplementation((...args) => {
      capturedLogs.push(args.map(String).join(" "));
    });
    vi.spyOn(logger, "info").mockImplementation((...args) => {
      capturedLogs.push(args.map(String).join(" "));
    });
    vi.spyOn(logger, "error").mockImplementation((...args) => {
      capturedLogs.push(args.map(String).join(" "));
    });
    vi.spyOn(logger, "warn").mockImplementation((...args) => {
      capturedLogs.push(args.map(String).join(" "));
    });

    for (const transport of ["http", "sse"] as const) {
      for (const [index, target] of blockedTargets.entries()) {
        const uncredId = trackServerId(`e2e-blocked-uncred-${transport}-${index}`);
        const uncredErr = await connectMcpServer({
          id: uncredId,
          name: "Blocked Remote",
          transport,
          url: target.url,
        }).catch((e) => e);
        expect(uncredErr).toBeInstanceOf(Error);
        expect(classifyMcpFailure(uncredErr)).toBe("permission-denied");
        expect((uncredErr as Error).message).toContain("MCP_EGRESS_DENIED");
        expect((uncredErr as Error).message).not.toContain(target.leak);
        expect((uncredErr as Error).message).not.toContain(secretToken);
        expect(toolRegistry.getAllTools().filter((t) => t.id.startsWith(`${uncredId}-`))).toEqual([]);

        const credId = trackServerId(`e2e-blocked-cred-${transport}-${index}`);
        const credErr = await connectMcpServer(
          {
            id: credId,
            name: "Blocked Remote Credentialed",
            transport,
            url: target.url,
          },
          undefined,
          { getToken: () => secretToken },
        ).catch((e) => e);
        expect(credErr).toBeInstanceOf(Error);
        expect(classifyMcpFailure(credErr)).toBe("permission-denied");
        expect((credErr as Error).message).not.toContain(target.leak);
        expect((credErr as Error).message).not.toContain(secretToken);
        expect(toolRegistry.getAllTools().filter((t) => t.id.startsWith(`${credId}-`))).toEqual([]);
      }
    }

    const joinedLogs = capturedLogs.join("\n");
    expect(joinedLogs).not.toContain(secretToken);
    for (const target of blockedTargets) {
      expect(joinedLogs).not.toContain(target.leak);
    }
  });

  it("rejects localhost when DNS mixes loopback and non-loopback addresses with 0 probe packets", async () => {
    let probePackets = 0;
    const probe = await startHttpServer((_req, res) => {
      probePackets += 1;
      res.writeHead(200).end("ok");
    });

    const mixedResolve: AddressResolver = async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ];

    try {
      const endpoint = new URL(`http://localhost:${probe.port}/mcp`);

      const httpFetch = new McpAuthProxy(undefined, mixedResolve).forEndpoint(endpoint);
      const httpClient = new Client({ name: "e2e-mixed-http", version: "1.0.0" });
      const httpTransport = new StreamableHTTPClientTransport(endpoint, { fetch: httpFetch });
      const httpErr = await httpClient.connect(httpTransport).catch((e) => e);
      expect(httpErr).toBeInstanceOf(Error);
      expect((httpErr as Error).message).toBe("MCP_EGRESS_DENIED");
      expect((httpErr as Error).message).not.toContain("169.254.169.254");
      expect(classifyMcpFailure(httpErr)).toBe("permission-denied");
      await httpTransport.close().catch(() => {});

      const sseFetch = new McpAuthProxy(undefined, mixedResolve).forEndpoint(endpoint, undefined, { sameOriginForSse: true });
      const sseClient = new Client({ name: "e2e-mixed-sse", version: "1.0.0" });
      const sseTransport = new SSEClientTransport(endpoint, { fetch: sseFetch, eventSourceInit: { fetch: sseFetch } });
      const sseErr = await sseClient.connect(sseTransport).catch((e) => e);
      expect(sseErr).toBeInstanceOf(Error);
      expect((sseErr as Error).message).toContain("MCP_EGRESS_DENIED");
      expect((sseErr as Error).message).not.toContain("169.254.169.254");
      expect(classifyMcpFailure(sseErr)).toBe("unreachable");
      await sseTransport.close().catch(() => {});

      expect(probePackets).toBe(0);
    } finally {
      await closeHttpServer(probe.server);
    }
  });

  it("removes all registered tools from toolRegistry after disconnecting a live MCP server", async () => {
    const mcpServer = await startHttpServer(async (request, response) => {
      const mcp = new Server({ name: "ephemeral", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      await transport.handleRequest(request, response, body);
    });

    const serverId = trackServerId("e2e-cleanup-http");
    try {
      const toolIds = await connectMcpServer({
        id: serverId,
        name: "Ephemeral HTTP",
        transport: "http",
        url: `http://127.0.0.1:${mcpServer.port}/mcp`,
      });
      expect(toolIds).toEqual([`${serverId}-ping`]);
      expect(toolRegistry.getById(`${serverId}-ping`)).toBeDefined();

      await disconnectMcpServer(serverId);
      expect(toolRegistry.getById(`${serverId}-ping`)).toBeUndefined();
      expect(toolRegistry.getAllTools().filter((t) => t.id.startsWith(`${serverId}-`))).toEqual([]);
    } finally {
      await closeHttpServer(mcpServer.server);
    }
  });

  it("supports Fake-IP + DoH public when tunFakeIpCompatEnabled is true while rejecting DoH private and 302 redirects with 0 sends", async () => {
    setTunFakeIpCompatGetter(() => true);
    const endpoint = new URL("https://mcp.example.com/mcp");
    const fakeResolve: AddressResolver = async () => [{ address: "198.18.0.55", family: 4 }];
    const publicDoh = async () => [{ address: "93.184.216.34", family: 4 }];

    const okSend = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const okFetch = new McpAuthProxy(okSend, fakeResolve, publicDoh).forEndpoint(endpoint, () => "tok-123");
    const okRes = await okFetch(endpoint);
    expect(okRes.status).toBe(200);
    expect(okSend).toHaveBeenCalledTimes(1);

    const blockedSend = vi.fn();
    const privateDohFetch = new McpAuthProxy(
      blockedSend,
      fakeResolve,
      async () => [{ address: "10.0.0.1", family: 4 }],
    ).forEndpoint(endpoint, () => "tok-123");
    await expect(privateDohFetch(endpoint)).rejects.toThrow("MCP_EGRESS_DENIED");
    expect(blockedSend).not.toHaveBeenCalled();

    const redirectSend = vi.fn().mockRejectedValue(new TypeError("redirect error"));
    const redirectFetch = new McpAuthProxy(redirectSend, fakeResolve, publicDoh).forEndpoint(endpoint);
    await expect(redirectFetch(endpoint)).rejects.toThrow("redirect error");
    expect(redirectSend).toHaveBeenCalledWith(endpoint.href, expect.objectContaining({ redirect: "error" }));
  });
});
