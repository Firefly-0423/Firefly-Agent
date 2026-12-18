import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { McpAuthProxy } from "../../platform/security/mcp-auth-proxy";
import { classifyMcpFailure, MCP_FAILURE_REASONS } from "./mcp-failure";

const coded = (code: string, message = "") => Object.assign(new Error(message), { code });

describe("MCP connection failure reasons", () => {
  it.each([
    ["a missing program", coded("ENOENT", "spawn npx ENOENT"), "command-not-found"],
    ["a missing program reported only in text", new Error("'foo' is not recognized as an internal or external command"), "command-not-found"],
    ["a program that cannot be run", coded("EACCES", "spawn ./server EACCES"), "permission-denied"],
    ["a request timeout", Object.assign(new Error("Request timed out"), { code: -32001 }), "timeout"],
    ["a network timeout", coded("ETIMEDOUT"), "timeout"],
    ["a refused connection", coded("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:1"), "unreachable"],
    ["an unknown host nested in the cause", Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }), "unreachable"],
    ["a server that exits at once", Object.assign(new Error("MCP error -32000: Connection closed"), { code: -32000 }), "exited"],
    ["anything else", new Error("something odd"), "failed"],
    ["a thrown string", "boom", "failed"],
    ["HTTP unauthorized", Object.assign(new Error("private diagnostic"), { status: 401 }), "permission-denied"],
    ["HTTP forbidden", Object.assign(new Error("private diagnostic"), { statusCode: 403 }), "permission-denied"],
    ["SSE unauthorized", Object.assign(new Error("private diagnostic"), { code: 401 }), "permission-denied"],
    ["SDK unauthorized", Object.assign(new Error("private diagnostic"), { name: "UnauthorizedError" }), "permission-denied"],
    ["MCP egress denied", new Error("MCP_EGRESS_DENIED"), "permission-denied"],
    ["MCP auth destination denied", new Error("MCP_AUTH_DESTINATION_DENIED"), "permission-denied"],
    ["null", null, "failed"],
  ] as const)("%s", (_label, error, expected) => expect(classifyMcpFailure(error)).toBe(expected));

  it("distinguishes an actual outgoing policy refusal from an arbitrary error message", async () => {
    const endpoint = new URL("https://mcp.example.com/mcp");
    const proxy = new McpAuthProxy(async () => { throw new Error("send should not run"); }, async () => []);
    const error = await proxy.forEndpoint(endpoint)(endpoint).catch(value => value);
    expect(classifyMcpFailure(error, "http")).toBe("remote-egress-denied");
    expect(classifyMcpFailure(new Error("MCP_EGRESS_DENIED"), "http")).toBe("remote-failed");
  });

  it("classifies a system socket denial and not a file permission error as network permission", () => {
    const cause = Object.assign(new Error("synthetic detail"), { code: "EACCES", syscall: "connect" });
    expect(classifyMcpFailure(new Error("fetch failed", { cause }), "http")).toBe("remote-network-permission-denied");
    expect(classifyMcpFailure(Object.assign(new Error("synthetic detail"), { code: "EPERM", syscall: "open" }), "http")).toBe("remote-failed");
  });

  it("identifies a confirmed HTTP 403 and not a generic or JSON-RPC error as remote forbidden", () => {
    expect(classifyMcpFailure(new StreamableHTTPError(403, "synthetic private response"), "http")).toBe("remote-forbidden");
    const event = Object.assign(new Event("error"), { code: 403, message: "synthetic private response" });
    expect(classifyMcpFailure(new SseError(403, event.message, event), "sse")).toBe("remote-forbidden");
    expect(classifyMcpFailure(Object.assign(new Error("synthetic private response"), { code: 403 }), "http")).toBe("remote-failed");
    expect(classifyMcpFailure(new Error("server message mentions HTTP 403"), "http")).toBe("remote-failed");
  });

  it.each([
    [403, "remote-forbidden"],
    [undefined, "remote-egress-denied"],
  ])("keeps the safe diagnosis across the installed HTTP SDK handshake (%s)", async (status, reason) => {
    const endpoint = new URL("https://mcp.example.com/mcp");
    const proxy = new McpAuthProxy(async () => new Response("synthetic private response", { status }), async () =>
      status === undefined ? [] : [{ address: "1.1.1.1", family: 4 }]);
    const client = new Client({ name: "local-test-fixture", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(endpoint, { fetch: proxy.forEndpoint(endpoint) });
    try {
      const failure = await client.connect(transport).catch(error => error);
      expect(classifyMcpFailure(failure, "http")).toBe(reason);
    } finally {
      await client.close();
    }
  });

  it("only ever returns a fixed reason, never the error text", () => {
    const reason = classifyMcpFailure(new Error("TOKEN=synthetic-private-value --api-key sk-live-1"));
    expect(MCP_FAILURE_REASONS).toContain(reason);
    expect(reason).not.toContain("synthetic");
  });
});
