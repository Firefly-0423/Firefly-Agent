import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
const remote = vi.hoisted(() => ({ connect: vi.fn(), listTools: vi.fn(), callTool: vi.fn(), close: vi.fn() }));
vi.mock("electron", () => ({ app: { getPath: () => process.cwd() } }));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({ Client: vi.fn(function () { return remote; }) }));
vi.mock("@modelcontextprotocol/sdk/client/sse.js", () => ({ SSEClientTransport: vi.fn(function () { return { close: vi.fn(), onerror: null }; }) }));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({ StdioClientTransport: vi.fn(function () { return { close: vi.fn(), onerror: null }; }) }));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({ StreamableHTTPClientTransport: vi.fn(function () { return { close: vi.fn(), onerror: null }; }) }));
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { connectMcpServer, disconnectMcpServer } from "./mcp-adapter";
import { toolRegistry } from "../../tooling/registry/tool-registry";

beforeEach(() => {
  vi.clearAllMocks();
  remote.connect.mockResolvedValue(undefined);
  remote.close.mockResolvedValue(undefined);
  remote.listTools.mockResolvedValue({ tools: [] });
  toolRegistry.getAllTools().forEach(({ id }) => toolRegistry.unregister(id));
});
afterEach(async () => {
  for (const id of ["agenda-stdio", "agenda-sse", "agenda-http", "agenda-error", "agenda-cred-http", "agenda-cred-sse", "agenda-private-http", "agenda-fakeip-sse"]) {
    await disconnectMcpServer(id);
  }
});

describe("MCP transport configuration and remote failures", () => {
  it("constructs only the SSE transport with egress-guarded fetch for an uncredentialed URL-based connection", async () => {
    await connectMcpServer({ id: "agenda-sse", name: "Calendar events", transport: "sse", url: "https://calendar.invalid/events" });
    expect(SSEClientTransport).toHaveBeenCalledWith(
      new URL("https://calendar.invalid/events"),
      { fetch: expect.any(Function), eventSourceInit: { fetch: expect.any(Function) } },
    );
    expect(StdioClientTransport).not.toHaveBeenCalled();
  });

  it("constructs only the stdio transport for a command-based connection", async () => {
    await connectMcpServer({ id: "agenda-stdio", name: "Calendar process", transport: "stdio", command: "node", args: ["agenda-server.mjs"] });
    expect(StdioClientTransport).toHaveBeenCalledWith({ command: "node", args: ["agenda-server.mjs"], env: undefined, cwd: undefined });
    expect(SSEClientTransport).not.toHaveBeenCalled();
  });

  it("constructs only the Streamable HTTP transport with egress-guarded fetch for an uncredentialed http connection", async () => {
    await connectMcpServer({ id: "agenda-http", name: "Calendar over HTTP", transport: "http", url: "https://calendar.invalid/mcp" });
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
      new URL("https://calendar.invalid/mcp"),
      { fetch: expect.any(Function) },
    );
    expect(SSEClientTransport).not.toHaveBeenCalled();
    expect(StdioClientTransport).not.toHaveBeenCalled();
  });

  it("passes egress-guarded fetch for both credentialed HTTP and credentialed SSE connections", async () => {
    await connectMcpServer(
      { id: "agenda-cred-http", name: "Credentialed HTTP", transport: "http", url: "https://calendar.invalid/mcp" },
      undefined,
      { getToken: () => "synthetic-token" },
    );
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
      new URL("https://calendar.invalid/mcp"),
      { fetch: expect.any(Function) },
    );

    await connectMcpServer(
      { id: "agenda-cred-sse", name: "Credentialed SSE", transport: "sse", url: "https://calendar.invalid/events" },
      undefined,
      { getToken: () => "synthetic-token" },
    );
    expect(SSEClientTransport).toHaveBeenCalledWith(
      new URL("https://calendar.invalid/events"),
      { fetch: expect.any(Function), eventSourceInit: { fetch: expect.any(Function) } },
    );
  });

  it("enforces egress policy on uncredentialed HTTP and SSE transport fetch wrappers", async () => {
    await connectMcpServer({ id: "agenda-private-http", name: "Private HTTP", transport: "http", url: "http://10.0.0.1/mcp" });
    const httpOpts = vi.mocked(StreamableHTTPClientTransport).mock.calls.at(-1)?.[1] as { fetch: typeof fetch };
    await expect(httpOpts.fetch("http://10.0.0.1/mcp")).rejects.toThrow("MCP_EGRESS_DENIED");

    await connectMcpServer({ id: "agenda-fakeip-sse", name: "Fake-IP SSE", transport: "sse", url: "http://198.18.0.1/events" });
    const sseOpts = vi.mocked(SSEClientTransport).mock.calls.at(-1)?.[1] as { fetch: typeof fetch; eventSourceInit: { fetch: typeof fetch } };
    await expect(sseOpts.fetch("http://198.18.0.1/messages")).rejects.toThrow("MCP_EGRESS_DENIED");
    await expect(sseOpts.eventSourceInit.fetch("http://198.18.0.1/events")).rejects.toThrow("MCP_EGRESS_DENIED");
  });

  it("rejects http configuration without a URL", async () => {
    await expect(connectMcpServer({ id: "agenda-invalid", name: "Missing endpoint", transport: "http" })).rejects.toThrow(/MCP_ENDPOINT_REQUIRED/);
  });

  it("rejects SSE configuration without a URL", async () => {
    await expect(connectMcpServer({ id: "agenda-invalid", name: "Missing calendar endpoint", transport: "sse" })).rejects.toThrow(/MCP_ENDPOINT_REQUIRED/);
  });

  it("rejects a registered tool execution when the MCP result marks an error", async () => {
    remote.listTools.mockResolvedValue({ tools: [{ name: "lookup", description: "Find an appointment", inputSchema: { type: "object", properties: { day: { type: "string" } } } }] });
    remote.callTool.mockResolvedValue({ isError: true, content: [{ type: "text", text: "Calendar unavailable" }] });
    await connectMcpServer({ id: "agenda-error", name: "Unavailable calendar", transport: "stdio", command: "node", args: ["calendar.mjs"] });
    const lookup = toolRegistry.getById("agenda-error-lookup");
    expect(lookup).toBeDefined();
    await expect(lookup!.execute({ day: "Tuesday" })).rejects.toThrow("E_MCP_TOOL_FAILED");
    expect(remote.callTool).toHaveBeenCalledWith({ name: "lookup", arguments: { day: "Tuesday" } });
  });
});
