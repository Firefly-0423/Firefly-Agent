import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { McpAuthProxy } from "./mcp-auth-proxy";
import type { AddressResolver } from "./public-egress-policy";

const fixture = "public-synthetic-fixture";
const endpoint = new URL("https://example.invalid/mcp");
const publicResolve: AddressResolver = async () => [{ address: "93.184.216.34", family: 4 }];

describe("McpAuthProxy", () => {
  it("supplies the approved credential only inside its Main-owned fetch and preserves unrelated protocol headers", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const fetcher = new McpAuthProxy(send, publicResolve).forEndpoint(endpoint, () => fixture);
    await fetcher(endpoint, { headers: { "mcp-session-id": "fixture-session" } });
    const [, options] = send.mock.calls[0] as unknown as [unknown, RequestInit];
    expect(options.redirect).toBe("error");
    expect(new Headers(options.headers).get("authorization")).toBe("Bearer " + fixture);
    expect(new Headers(options.headers).get("mcp-session-id")).toBe("fixture-session");
  });

  it("rejects destinations not approved for that credential and makes no request", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const readToken = vi.fn(() => fixture);
    const fetcher = new McpAuthProxy(send, publicResolve).forEndpoint(endpoint, readToken);
    await expect(fetcher(new URL("https://other.invalid/mcp"))).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");
    await expect(fetcher(new URL("https://example.invalid/other"))).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");
    expect(send).not.toHaveBeenCalled();
    expect(readToken).not.toHaveBeenCalled();
  });

  it("requires HTTPS for a reusable token without blocking local no-key MCP", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const readToken = vi.fn(() => fixture);
    const local = new URL("http://127.0.0.1:7777/mcp");
    await expect(new McpAuthProxy(send).forEndpoint(local, readToken)(local)).rejects.toThrow("MCP_AUTH_REQUIRES_HTTPS");
    expect(readToken).not.toHaveBeenCalled();
    await expect(new McpAuthProxy(send).forEndpoint(local)(local)).resolves.toBeInstanceOf(Response);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["private 10/8", "https://10.0.0.1/mcp", "10.0.0.1"],
    ["private 172.16/12", "https://172.16.0.1/mcp", "172.16.0.1"],
    ["private 192.168/16", "https://192.168.1.10/mcp", "192.168.1.10"],
    ["cloud metadata", "https://169.254.169.254/latest/meta-data", "169.254.169.254"],
    ["azure platform IP", "https://168.63.129.16/machine", "168.63.129.16"],
    ["Fake-IP 198.18/15", "https://198.18.0.1/mcp", "198.18.0.1"],
    ["mDNS .local", "https://printer.local/mcp", "printer.local"],
    ["subdomain .localhost", "https://evil.localhost/mcp", "evil.localhost"],
  ])("blocks %s with MCP_EGRESS_DENIED without sending or reading token", async (_label, rawUrl, forbiddenLeak) => {
    const target = new URL(rawUrl);
    const send = vi.fn(async () => new Response("ok"));
    const readToken = vi.fn(() => fixture);
    const fetcher = new McpAuthProxy(send, publicResolve).forEndpoint(target, readToken);

    const err = await fetcher(target).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("MCP_EGRESS_DENIED");
    expect((err as Error).message).not.toContain(forbiddenLeak);
    expect((err as Error).message).not.toContain(fixture);
    expect(send).not.toHaveBeenCalled();
    expect(readToken).not.toHaveBeenCalled();
  });

  it("blocks DNS rebinding or mixed public/private DNS answers with zero sends and zero token reads", async () => {
    const target = new URL("https://rebind.test/mcp");
    let step = 0;
    const resolve: AddressResolver = async () => {
      step += 1;
      if (step === 1) {
        // Mixed public + private answer on first lookup
        return [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ];
      }
      return [{ address: "198.18.0.42", family: 4 }];
    };
    const send = vi.fn(async () => new Response("ok"));
    const readToken = vi.fn(() => fixture);
    const fetcher = new McpAuthProxy(send, resolve).forEndpoint(target, readToken);

    for (let i = 0; i < 2; i++) {
      const err = await fetcher(target).catch((e: Error) => e);
      expect((err as Error).message).toBe("MCP_EGRESS_DENIED");
      expect((err as Error).message).not.toContain("10.0.0.5");
      expect((err as Error).message).not.toContain("198.18.0.42");
      expect((err as Error).message).not.toContain("rebind.test");
      expect((err as Error).message).not.toContain(fixture);
    }
    expect(send).not.toHaveBeenCalled();
    expect(readToken).not.toHaveBeenCalled();
  });

  it("blocks localhost when DNS mixes a non-loopback IP into the answer", async () => {
    const target = new URL("https://localhost/mcp");
    const resolve: AddressResolver = async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "10.0.0.2", family: 4 },
    ];
    const send = vi.fn(async () => new Response("ok"));
    const readToken = vi.fn(() => fixture);
    const fetcher = new McpAuthProxy(send, resolve).forEndpoint(target, readToken);

    const err = await fetcher(target).catch((e: Error) => e);
    expect((err as Error).message).toBe("MCP_EGRESS_DENIED");
    expect((err as Error).message).not.toContain("10.0.0.2");
    expect((err as Error).message).not.toContain(fixture);
    expect(send).not.toHaveBeenCalled();
    expect(readToken).not.toHaveBeenCalled();
  });

  it("enforces redirect: 'error' on 302 responses so redirect targets receive 0 requests and 0 credentials", async () => {
    let probeRequests = 0;
    const receivedCredentials: string[] = [];
    const probeServer = http.createServer((req, res) => {
      probeRequests += 1;
      if (req.headers.authorization) receivedCredentials.push(req.headers.authorization);
      res.writeHead(200).end("probe");
    });
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const probePort = (probeServer.address() as AddressInfo).port;

    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${probePort}/steal` }).end();
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));
    const redirectPort = (redirectServer.address() as AddressInfo).port;

    try {
      const localUrl = new URL(`http://127.0.0.1:${redirectPort}/mcp`);
      const fetcher = new McpAuthProxy().forEndpoint(localUrl);
      await expect(fetcher(localUrl)).rejects.toThrow();
      expect(probeRequests).toBe(0);
      expect(receivedCredentials).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
      await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    }
  });
});
