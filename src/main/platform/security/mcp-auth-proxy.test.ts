import { describe, expect, it, vi } from "vitest";
import { McpAuthProxy } from "./mcp-auth-proxy";

const fixture = "public-synthetic-fixture";
const endpoint = new URL("https://example.invalid/mcp");
describe("McpAuthProxy", () => {
  it("supplies the approved credential only inside its Main-owned fetch and preserves unrelated protocol headers", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const fetcher = new McpAuthProxy(send).forEndpoint(endpoint, () => fixture);
    await fetcher(endpoint, { headers: {"mcp-session-id":"fixture-session"} });
    const [, options] = send.mock.calls[0] as unknown as [unknown, RequestInit];
    expect(options.redirect).toBe("error");
    expect(new Headers(options.headers).get("authorization")).toBe("Bearer " + fixture);
    expect(new Headers(options.headers).get("mcp-session-id")).toBe("fixture-session");
  });
  it("rejects destinations not approved for that credential and makes no request", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const fetcher = new McpAuthProxy(send).forEndpoint(endpoint, () => fixture);
    await expect(fetcher(new URL("https://other.invalid/mcp"))).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");
    await expect(fetcher(new URL("https://example.invalid/other"))).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");
    expect(send).not.toHaveBeenCalled();
  });
  it("requires HTTPS for a reusable token without blocking local no-key MCP", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const local = new URL("http://127.0.0.1:7777/mcp");
    await expect(new McpAuthProxy(send).forEndpoint(local, () => fixture)(local)).rejects.toThrow("MCP_AUTH_REQUIRES_HTTPS");
    await expect(new McpAuthProxy(send).forEndpoint(local)(local)).resolves.toBeInstanceOf(Response);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
