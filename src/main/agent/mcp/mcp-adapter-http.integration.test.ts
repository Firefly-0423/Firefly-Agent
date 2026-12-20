// Real Streamable HTTP & SSE loopback tests with no SDK mocks: verifies explicit 127.0.0.1 MCP works,
// SSE long-lived streams stay open past keepAliveTimeout, and uncredentialed remote MCP blocks private/Fake-IP/302 with 0 probe packets.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

vi.mock("electron", () => ({ app: { getPath: () => process.cwd() } }));

import { connectMcpServer, disconnectMcpServer } from "./mcp-adapter";
import { classifyMcpFailure } from "./mcp-failure";
import { McpAuthProxy } from "../../platform/security/mcp-auth-proxy";
import { toolRegistry } from "../../tooling/registry/tool-registry";

let server: http.Server;
let url: string;

beforeAll(async () => {
  server = http.createServer(async (request, response) => {
    // Stateless mode: a fresh MCP server and transport per request, as the SDK recommends for simple servers.
    const mcp = new Server({ name: "echo", version: "1.0.0" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "echo", description: "Echo the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (call) => ({ content: [{ type: "text", text: `echo: ${String(call.params.arguments?.text)}` }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    await transport.handleRequest(request, response, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(async () => {
  await disconnectMcpServer("echo-http");
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("connects to an explicit 127.0.0.1 Streamable HTTP server, registers its tool and calls it", async () => {
  const toolIds = await connectMcpServer({ id: "echo-http", name: "Echo over HTTP", transport: "http", url });
  expect(toolIds).toHaveLength(1);
  const tool = toolRegistry.getById(toolIds[0])!;
  expect(tool).toBeDefined();
  const result = await tool.execute({ text: "流萤" }, { signal: new AbortController().signal } as never);
  expect(JSON.stringify(result)).toContain("echo: 流萤");
});

it("keeps a local 127.0.0.1 SSE stream open past keepAliveTimeout without dropping", async () => {
  const sseServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write("data: first\n\n");
    setTimeout(() => {
      res.write("data: second\n\n");
      res.end();
    }, 1200);
  });
  await new Promise<void>((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
  const sseUrl = new URL(`http://127.0.0.1:${(sseServer.address() as AddressInfo).port}/sse`);

  try {
    const fetcher = new McpAuthProxy().forEndpoint(sseUrl, undefined, { sameOriginForSse: true });
    const response = await fetcher(sseUrl);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("data: first");
    expect(body).toContain("data: second");
  } finally {
    await new Promise<void>((resolve) => sseServer.close(() => resolve()));
  }
});

it("blocks uncredentialed remote HTTP MCP on private/Fake-IP/302 with zero packets reaching probe server", async () => {
  for (const blockedUrl of ["http://10.0.0.1/mcp", "http://198.18.0.1/mcp", "http://169.254.169.254/mcp"]) {
    const err = await connectMcpServer({ id: "blocked-http", name: "Blocked", transport: "http", url: blockedUrl }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("MCP_EGRESS_DENIED");
    expect(classifyMcpFailure(err)).toBe("permission-denied");
  }

  let probePackets = 0;
  const probeServer = http.createServer((_req, res) => {
    probePackets += 1;
    res.writeHead(200).end("ok");
  });
  await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
  const probePort = (probeServer.address() as AddressInfo).port;

  const redirector = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${probePort}/mcp` }).end();
  });
  await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
  const redirectPort = (redirector.address() as AddressInfo).port;

  try {
    await expect(
      connectMcpServer({ id: "redirect-http", name: "Redirect", transport: "http", url: `http://127.0.0.1:${redirectPort}/mcp` }),
    ).rejects.toThrow();
    expect(probePackets).toBe(0);
  } finally {
    await disconnectMcpServer("redirect-http");
    await new Promise<void>((resolve) => redirector.close(() => resolve()));
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));
  }
});
