import { describe, expect, it, vi } from "vitest";
import { createMcpOAuthEgressFetch } from "./mcp-oauth-egress";
import type { AddressResolver } from "./public-egress-policy";

const publicResolve: AddressResolver = async () => [{ address: "93.184.216.34", family: 4 }];
const resourceEndpoint = new URL("https://mcp.example.test/mcp");
const issuer = "https://auth.example.test";
const tokenEndpoint = `${issuer}/token`;
const registrationEndpoint = `${issuer}/register`;

describe("createMcpOAuthEgressFetch", () => {
  it("allows Authorization: Bearer only to the bound resource endpoint and enforces exact path for HTTP", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint,
      resolve: publicResolve,
      send,
      bindings: { issuer, tokenEndpoint, registrationEndpoint },
    });

    await fetchFn(resourceEndpoint, {
      method: "POST",
      headers: { Authorization: "Bearer synthetic-access-token" },
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [, init] = send.mock.calls[0] as unknown as [unknown, RequestInit];
    expect(init.redirect).toBe("error");

    await expect(
      fetchFn("https://mcp.example.test/other", {
        headers: { Authorization: "Bearer synthetic-access-token" },
      }),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("allows same-origin paths for SSE resource endpoints", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const sseEndpoint = new URL("https://mcp.example.test/sse");
    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint: sseEndpoint,
      sameOriginForSse: true,
      resolve: publicResolve,
      send,
    });

    await fetchFn("https://mcp.example.test/messages?sessionId=123", {
      method: "POST",
      headers: { Authorization: "Bearer synthetic-access-token" },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("blocks Authorization header and token parameters on discovery and registration endpoints", async () => {
    const send = vi.fn(async () => new Response("ok"));
    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint,
      resolve: publicResolve,
      send,
      bindings: {
        issuer,
        authorizationServerUrl: issuer,
        tokenEndpoint,
        registrationEndpoint,
      },
    });

    await fetchFn("https://mcp.example.test/.well-known/oauth-protected-resource/mcp");
    await fetchFn("https://auth.example.test/.well-known/oauth-authorization-server");
    await fetchFn(registrationEndpoint, { method: "POST", body: "{}" });
    expect(send).toHaveBeenCalledTimes(3);

    await expect(
      fetchFn("https://auth.example.test/.well-known/oauth-authorization-server", {
        headers: { Authorization: "Bearer synthetic-access-token" },
      }),
    ).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");

    await expect(
      fetchFn(registrationEndpoint, {
        method: "POST",
        headers: { Authorization: "Bearer synthetic-access-token" },
      }),
    ).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");

    await expect(
      fetchFn(registrationEndpoint, {
        method: "POST",
        body: new URLSearchParams({ client_secret: "synthetic-secret" }),
      }),
    ).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");

    expect(send).toHaveBeenCalledTimes(3);
  });

  it("allows token exchange/refresh only at the bound token_endpoint and blocks access_token or Bearer auth there", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint,
      resolve: publicResolve,
      send,
      bindings: { issuer, tokenEndpoint, registrationEndpoint },
    });

    await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: { Authorization: "Basic c3ludGhldGljOnNlY3JldA==" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: "synthetic-refresh",
        client_secret: "synthetic-secret",
      }),
    });
    expect(send).toHaveBeenCalledTimes(1);

    await expect(
      fetchFn(tokenEndpoint, {
        method: "POST",
        headers: { Authorization: "Bearer synthetic-access-token" },
        body: new URLSearchParams({ grant_type: "refresh_token" }),
      }),
    ).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");

    await expect(
      fetchFn(tokenEndpoint, {
        method: "POST",
        body: new URLSearchParams({ access_token: "synthetic-access-token" }),
      }),
    ).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");

    // Sending refresh_token to resource endpoint is rejected
    await expect(
      fetchFn(resourceEndpoint, {
        method: "POST",
        body: new URLSearchParams({ refresh_token: "synthetic-refresh" }),
      }),
    ).rejects.toThrow("MCP_AUTH_DESTINATION_DENIED");

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("requires HTTPS for non-loopback token and registration endpoints", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint,
      resolve: publicResolve,
      send,
      bindings: {
        issuer: "http://auth.example.test",
        tokenEndpoint: "http://auth.example.test/token",
        registrationEndpoint: "http://auth.example.test/register",
      },
    });

    await expect(
      fetchFn("http://auth.example.test/token", {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code" }),
      }),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");

    await expect(
      fetchFn("http://auth.example.test/register", { method: "POST" }),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");

    expect(send).not.toHaveBeenCalled();
  });

  it("blocks private, metadata, Fake-IP, and loopback DNS answers for public hostnames with 0 packets sent", async () => {
    for (const ip of ["127.0.0.1", "169.254.169.254", "198.18.0.1", "10.0.0.5"]) {
      const send = vi.fn(async () => new Response("{}"));
      const fetchFn = createMcpOAuthEgressFetch({
        resourceEndpoint,
        resolve: async () => [{ address: ip, family: 4 }],
        send,
        bindings: { issuer, tokenEndpoint },
      });

      await expect(
        fetchFn("https://mcp.example.test/.well-known/oauth-protected-resource"),
      ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
      await expect(
        fetchFn(tokenEndpoint, {
          method: "POST",
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "synthetic-refresh" }),
        }),
      ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("learns AS origin and endpoints from verified discovery responses when not pre-bound", async () => {
    const send = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-protected-resource/mcp")) {
        return Response.json({
          resource: "http://127.0.0.1:4100/mcp",
          authorization_servers: ["http://127.0.0.1:4200"],
        });
      }
      if (url === "http://127.0.0.1:4200/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "http://127.0.0.1:4200",
          authorization_endpoint: "http://127.0.0.1:4200/authorize",
          token_endpoint: "http://127.0.0.1:4200/token",
          registration_endpoint: "http://127.0.0.1:4200/register",
          response_types_supported: ["code"],
        });
      }
      return Response.json({ ok: true });
    });

    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint: new URL("http://127.0.0.1:4100/mcp"),
      allowExplicitLoopback: true,
      send,
    });

    await fetchFn("http://127.0.0.1:4100/.well-known/oauth-protected-resource/mcp");
    await fetchFn("http://127.0.0.1:4200/.well-known/oauth-authorization-server");
    await fetchFn("http://127.0.0.1:4200/register", { method: "POST" });
    await fetchFn("http://127.0.0.1:4200/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code" }),
    });
    expect(send).toHaveBeenCalledTimes(4);

    // Unrelated port/origin is still denied
    await expect(fetchFn("http://127.0.0.1:4999/token", { method: "POST" })).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("cancels body and rejects with MCP_OAUTH_ENDPOINT_DENIED if send returns any 3xx response", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const send = vi.fn(async () => new Response(body, {
      status: 302,
      headers: { Location: "https://attacker.example.test/steal" },
    }));
    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint,
      resolve: publicResolve,
      send,
      bindings: { issuer, tokenEndpoint, registrationEndpoint },
    });

    await expect(
      fetchFn(resourceEndpoint, {
        headers: { Authorization: "Bearer synthetic-access-token" },
      }),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    expect(cancelled).toBe(true);
  });

  it("refuses to learn or allow private/Fake-IP/metadata URLs from discovery or resourceMetadataUrl bindings", async () => {
    const send = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-protected-resource/mcp")) {
        return Response.json({
          resource: "https://mcp.example.test/mcp",
          authorization_servers: ["http://169.254.169.254/latest", "https://198.18.0.1/as"],
        });
      }
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer: "https://198.18.0.1",
          authorization_endpoint: "http://169.254.169.254/authorize",
          token_endpoint: "http://10.0.0.1/token",
          registration_endpoint: "https://198.18.0.1/register",
        });
      }
      return Response.json({ ok: true });
    });

    const fetchFn = createMcpOAuthEgressFetch({
      resourceEndpoint,
      resolve: publicResolve,
      send,
    });

    await fetchFn("https://mcp.example.test/.well-known/oauth-protected-resource/mcp");
    await fetchFn("https://mcp.example.test/.well-known/oauth-authorization-server");
    expect(send).toHaveBeenCalledTimes(2);

    await expect(
      fetchFn("http://169.254.169.254/.well-known/oauth-authorization-server"),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    await expect(
      fetchFn("https://198.18.0.1/.well-known/oauth-authorization-server"),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    await expect(
      fetchFn("http://10.0.0.1/token", { method: "POST" }),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    await expect(
      fetchFn("https://198.18.0.1/register", { method: "POST" }),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    expect(send).toHaveBeenCalledTimes(2);

    // Even if caller bindings carry a metadata/Fake-IP resourceMetadataUrl, it is denied with 0 packets sent
    const boundSend = vi.fn(async () => Response.json({ ok: true }));
    const boundFetch = createMcpOAuthEgressFetch({
      resourceEndpoint,
      resolve: publicResolve,
      send: boundSend,
      bindings: {
        resourceMetadataUrl: "http://169.254.169.254/latest/meta-data/",
        tokenEndpoint: "https://198.18.0.1/token",
      },
    });
    await expect(boundFetch("http://169.254.169.254/latest/meta-data/")).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    await expect(boundFetch("https://198.18.0.1/token", { method: "POST" })).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
    expect(boundSend).not.toHaveBeenCalled();
  });
});
