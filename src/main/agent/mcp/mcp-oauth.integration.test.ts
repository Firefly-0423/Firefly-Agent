import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

vi.mock("electron", () => ({ app: { getPath: () => process.cwd() } }));

import { HostCredentialVault, type HostCredentialProtection } from "../../platform/security/host-credential-vault";
import { createMcpOAuthEgressFetch } from "../../platform/security/mcp-oauth-egress";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { connectMcpServer, disconnectMcpServer, type McpServerConfig } from "./mcp-adapter";
import { classifyMcpFailure } from "./mcp-failure";
import { startLoopbackOAuthCallbackServer } from "./mcp-oauth-callback";
import { authorizeMcpOAuth, McpOAuthClientProvider } from "./mcp-oauth-provider";

function createTestProtection(): HostCredentialProtection {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (text) => Buffer.from([...text].reverse().join(""), "utf8"),
    decryptString: (bytes) => [...bytes.toString("utf8")].reverse().join(""),
  };
}

interface SyntheticOAuthMcpStack {
  resourceUrl: string;
  issuerUrl: string;
  toolName: string;
  tokenRequests: Array<{ grantType: string | null; body: string; authHeader: string | undefined }>;
  expireCurrentAccessToken: () => void;
  close: () => Promise<void>;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

async function startSyntheticOAuthMcpStack(label: string, toolName: string): Promise<SyntheticOAuthMcpStack> {
  const clients = new Map<string, { clientSecret: string; redirectUris: string[] }>();
  const codes = new Map<string, { clientId: string; codeChallenge: string; redirectUri: string; resource?: string }>();
  const activeAccessTokens = new Set<string>();
  const validRefreshTokens = new Map<string, string>();
  const tokenRequests: Array<{ grantType: string | null; body: string; authHeader: string | undefined }> = [];
  let seq = 0;

  let asPort = 0;
  let rsPort = 0;

  const asServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${asPort}`);
    const issuer = `http://127.0.0.1:${asPort}`;

    if (req.method === "GET" && reqUrl.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        code_challenge_methods_supported: ["S256"],
      }));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/register") {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as { redirect_uris?: string[] };
      seq += 1;
      const clientId = `${label}-client-${seq}`;
      const clientSecret = `${label}-secret-${seq}`;
      clients.set(clientId, { clientSecret, redirectUris: body.redirect_uris ?? [] });
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uris: body.redirect_uris ?? [],
        token_endpoint_auth_method: "client_secret_post",
      }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/authorize") {
      const clientId = reqUrl.searchParams.get("client_id") ?? "";
      const redirectUri = reqUrl.searchParams.get("redirect_uri") ?? "";
      const state = reqUrl.searchParams.get("state") ?? "";
      const codeChallenge = reqUrl.searchParams.get("code_challenge") ?? "";
      const method = reqUrl.searchParams.get("code_challenge_method");
      const client = clients.get(clientId);
      if (!client || !client.redirectUris.includes(redirectUri) || method !== "S256" || !codeChallenge) {
        res.writeHead(400).end("invalid_request");
        return;
      }
      seq += 1;
      const code = `${label}-code-${seq}`;
      codes.set(code, {
        clientId,
        codeChallenge,
        redirectUri,
        resource: reqUrl.searchParams.get("resource") ?? undefined,
      });
      const redirectTarget = new URL(redirectUri);
      redirectTarget.searchParams.set("code", code);
      redirectTarget.searchParams.set("state", state);
      res.writeHead(302, { Location: redirectTarget.href }).end();
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/token") {
      const raw = await readBody(req);
      const params = new URLSearchParams(raw);
      const grantType = params.get("grant_type");
      tokenRequests.push({ grantType, body: raw, authHeader: req.headers.authorization });

      const clientId = params.get("client_id") ?? "";
      const clientSecret = params.get("client_secret") ?? "";
      const client = clients.get(clientId);
      if (!client || client.clientSecret !== clientSecret) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_client" }));
        return;
      }

      if (grantType === "authorization_code") {
        const code = params.get("code") ?? "";
        const verifier = params.get("code_verifier") ?? "";
        const redirectUri = params.get("redirect_uri") ?? "";
        const record = codes.get(code);
        if (!record || record.clientId !== clientId || record.redirectUri !== redirectUri || sha256Base64Url(verifier) !== record.codeChallenge) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        codes.delete(code);
        seq += 1;
        const accessToken = `${label}-access-${seq}`;
        const refreshToken = `${label}-refresh-${seq}`;
        activeAccessTokens.add(accessToken);
        validRefreshTokens.set(refreshToken, clientId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: refreshToken,
          // Deliberately include a spoofed issuer to verify client ignores it
          issuer: "https://spoofed-in-token-response.invalid",
        }));
        return;
      }

      if (grantType === "refresh_token") {
        const refreshToken = params.get("refresh_token") ?? "";
        if (validRefreshTokens.get(refreshToken) !== clientId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        seq += 1;
        const nextAccess = `${label}-access-${seq}`;
        const nextRefresh = `${label}-refresh-${seq}`;
        validRefreshTokens.delete(refreshToken);
        validRefreshTokens.set(nextRefresh, clientId);
        activeAccessTokens.add(nextAccess);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          access_token: nextAccess,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: nextRefresh,
        }));
        return;
      }

      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unsupported_grant_type" }));
      return;
    }

    res.writeHead(404).end();
  });

  const rsServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${rsPort}`);
    const resourceUrl = `http://127.0.0.1:${rsPort}/mcp`;
    const issuerUrl = `http://127.0.0.1:${asPort}`;

    if (req.method === "GET" && reqUrl.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        resource: resourceUrl,
        authorization_servers: [issuerUrl],
      }));
      return;
    }

    if (reqUrl.pathname === "/mcp") {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
      if (!token || !activeAccessTokens.has(token)) {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:${rsPort}/.well-known/oauth-protected-resource/mcp"`,
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const mcp = new Server({ name: label, version: "1.0.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{
          name: toolName,
          description: `Tool from ${label}`,
          inputSchema: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
        }],
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async (call) => ({
        content: [{ type: "text", text: `${label}:${String(call.params.arguments?.input ?? "")}` }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { void transport.close(); void mcp.close(); });
      await mcp.connect(transport);
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : undefined;
      await transport.handleRequest(req, res, body);
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => asServer.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => rsServer.listen(0, "127.0.0.1", resolve));
  asPort = (asServer.address() as AddressInfo).port;
  rsPort = (rsServer.address() as AddressInfo).port;

  return {
    resourceUrl: `http://127.0.0.1:${rsPort}/mcp`,
    issuerUrl: `http://127.0.0.1:${asPort}`,
    toolName,
    tokenRequests,
    expireCurrentAccessToken: () => {
      activeAccessTokens.clear();
    },
    close: async () => {
      await new Promise<void>((resolve) => rsServer.close(() => resolve()));
      await new Promise<void>((resolve) => asServer.close(() => resolve()));
    },
  };
}

let tmpDir: string;
let vault: HostCredentialVault;
let stackA: SyntheticOAuthMcpStack;
let stackB: SyntheticOAuthMcpStack;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-mcp-oauth-e2e-"));
  vault = new HostCredentialVault(createTestProtection(), "linux", path.join(tmpDir, "vault.json"));
  stackA = await startSyntheticOAuthMcpStack("server-a", "echo_a");
  stackB = await startSyntheticOAuthMcpStack("server-b", "echo_b");
});

afterEach(async () => {
  await disconnectMcpServer("oauth-a").catch(() => undefined);
  await disconnectMcpServer("oauth-b").catch(() => undefined);
  await stackA.close();
  await stackB.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("MCP OAuth 2.1 integration", () => {
  it("completes independent OAuth 2.1 flows for two servers, refreshes on 401, and reconnects from Vault without cross-talk", async () => {
    const configA: McpServerConfig = { id: "oauth-a", name: "OAuth A", transport: "http", url: stackA.resourceUrl };
    const configB: McpServerConfig = { id: "oauth-b", name: "OAuth B", transport: "http", url: stackB.resourceUrl };

    const simulateBrowserAuthorize = async (url: URL) => {
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("state")).toBeTruthy();
      const res = await fetch(url.href, { redirect: "manual" });
      expect(res.status).toBe(302);
      const callbackUrl = res.headers.get("location");
      expect(callbackUrl).toBeTruthy();
      const cbRes = await fetch(callbackUrl!);
      expect(cbRes.status).toBe(200);
    };

    const authA = await authorizeMcpOAuth({
      config: configA,
      vault,
      allowExplicitLoopback: true,
      openAuthorizationUrl: simulateBrowserAuthorize,
    });
    const authB = await authorizeMcpOAuth({
      config: configB,
      vault,
      allowExplicitLoopback: true,
      openAuthorizationUrl: simulateBrowserAuthorize,
    });

    expect(authA.vaultRef).toBeDefined();
    expect(authB.vaultRef).toBeDefined();
    expect(authA.provider.tokens()?.issuer).toBe(stackA.issuerUrl);
    expect(authB.provider.tokens()?.issuer).toBe(stackB.issuerUrl);

    const toolsA = await connectMcpServer(configA, undefined, { oauth: { provider: authA.provider, fetch: authA.fetch } });
    const toolsB = await connectMcpServer(configB, undefined, { oauth: { provider: authB.provider, fetch: authB.fetch } });
    expect(toolsA).toEqual(["oauth-a-echo_a"]);
    expect(toolsB).toEqual(["oauth-b-echo_b"]);

    const resA = await toolRegistry.getById("oauth-a-echo_a")!.execute({ input: "alpha" }, { signal: new AbortController().signal } as never);
    const resB = await toolRegistry.getById("oauth-b-echo_b")!.execute({ input: "beta" }, { signal: new AbortController().signal } as never);
    expect(resA).toBe("server-a:alpha");
    expect(resB).toBe("server-b:beta");

    // Expire Server A access token and trigger automatic refresh_token flow on next tool call
    stackA.expireCurrentAccessToken();
    const bTokenCountBeforeRefresh = stackB.tokenRequests.length;
    const resARefreshed = await toolRegistry.getById("oauth-a-echo_a")!.execute({ input: "refreshed" }, { signal: new AbortController().signal } as never);
    expect(resARefreshed).toBe("server-a:refreshed");
    expect(stackA.tokenRequests.some((r) => r.grantType === "refresh_token")).toBe(true);
    expect(stackB.tokenRequests.length).toBe(bTokenCountBeforeRefresh);

    // Disconnect A and reconnect using Vault-persisted credentials without interactive auth
    await disconnectMcpServer("oauth-a");
    const restoredProviderA = new McpOAuthClientProvider({
      config: configA,
      vault,
      vaultRef: authA.provider.getVaultRef(),
      allowExplicitLoopback: true,
    });
    const restoredFetchA = createMcpOAuthEgressFetch({
      resourceEndpoint: new URL(configA.url!),
      allowExplicitLoopback: true,
      getBindings: () => restoredProviderA.getEndpointBindings(),
    });
    const reconnectedTools = await connectMcpServer(configA, undefined, {
      oauth: { provider: restoredProviderA, fetch: restoredFetchA },
    });
    expect(reconnectedTools).toEqual(["oauth-a-echo_a"]);
    const resAReconnected = await toolRegistry.getById("oauth-a-echo_a")!.execute({ input: "vault" }, { signal: new AbortController().signal } as never);
    expect(resAReconnected).toBe("server-a:vault");

    // Vault file must not contain plaintext secrets
    const rawVault = fs.readFileSync(path.join(tmpDir, "vault.json"), "utf8");
    expect(rawVault).not.toContain("server-a-access");
    expect(rawVault).not.toContain("server-a-refresh");
    expect(rawVault).not.toContain("server-a-secret");
    expect(rawVault).not.toContain("server-b-access");
  });

  it("refuses cross-issuer token refresh with zero packets to server B token probe", async () => {
    const configA: McpServerConfig = { id: "oauth-a", name: "OAuth A", transport: "http", url: stackA.resourceUrl };
    const authA = await authorizeMcpOAuth({
      config: configA,
      vault,
      allowExplicitLoopback: true,
      openAuthorizationUrl: async (url) => {
        const res = await fetch(url.href, { redirect: "manual" });
        await fetch(res.headers.get("location")!);
      },
    });

    const bCountBefore = stackB.tokenRequests.length;
    // Point discovery to B while keeping A's bound tokens/clientInformation
    const crossProvider = new McpOAuthClientProvider({
      config: configA,
      vault,
      vaultRef: authA.vaultRef,
      allowExplicitLoopback: true,
    });
    crossProvider.saveDiscoveryState({
      authorizationServerUrl: stackB.issuerUrl,
      resourceMetadata: { resource: stackB.resourceUrl, authorization_servers: [stackB.issuerUrl] },
      authorizationServerMetadata: {
        issuer: stackB.issuerUrl,
        authorization_endpoint: `${stackB.issuerUrl}/authorize`,
        token_endpoint: `${stackB.issuerUrl}/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      },
    });

    const fetchB = createMcpOAuthEgressFetch({
      resourceEndpoint: new URL(stackB.resourceUrl),
      allowExplicitLoopback: true,
      getBindings: () => crossProvider.getEndpointBindings(),
    });

    await expect(auth(crossProvider, { serverUrl: stackB.resourceUrl, fetchFn: fetchB })).rejects.toThrow(/bound to authorization server/);
    expect(stackB.tokenRequests.length).toBe(bCountBefore);
  });

  it("rejects forged state with 400 and fails replay after single settlement", async () => {
    const callback = await startLoopbackOAuthCallbackServer({
      expectedState: "real-state-value",
      timeoutMs: 5000,
    });
    const forged = await fetch(`${callback.redirectUri}?code=bad&state=forged`);
    expect(forged.status).toBe(400);

    const valid = await fetch(`${callback.redirectUri}?code=good-code&state=real-state-value`);
    expect(valid.status).toBe(200);
    await expect(callback.waitForCode).resolves.toBe("good-code");

    await expect(fetch(`${callback.redirectUri}?code=replay&state=real-state-value`)).rejects.toThrow();
  });

  it("blocks 302 redirects from token/resource endpoints and blocks private/metadata/Fake-IP DNS answers with 0 probe packets", async () => {
    let probePackets = 0;
    const probeServer = http.createServer((_req, res) => {
      probePackets += 1;
      res.writeHead(200).end("ok");
    });
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const probePort = (probeServer.address() as AddressInfo).port;

    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${probePort}/exfiltrate` }).end();
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));
    const redirectPort = (redirectServer.address() as AddressInfo).port;

    try {
      const redirectFetch = createMcpOAuthEgressFetch({
        resourceEndpoint: new URL(`http://127.0.0.1:${redirectPort}/mcp`),
        allowExplicitLoopback: true,
        bindings: {
          issuer: `http://127.0.0.1:${redirectPort}`,
          tokenEndpoint: `http://127.0.0.1:${redirectPort}/token`,
        },
      });

      await expect(
        redirectFetch(`http://127.0.0.1:${redirectPort}/mcp`, {
          headers: { Authorization: "Bearer synthetic-secret-token" },
        }),
      ).rejects.toThrow();
      await expect(
        redirectFetch(`http://127.0.0.1:${redirectPort}/token`, {
          method: "POST",
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "synthetic-refresh" }),
        }),
      ).rejects.toThrow();
      expect(probePackets).toBe(0);

      // Public hostnames resolving to 127.0.0.1 / 169.254.169.254 / 198.18.0.1 are blocked before sending
      for (const ip of ["127.0.0.1", "169.254.169.254", "198.18.0.1"]) {
        const send = vi.fn(async () => new Response("ok"));
        const publicFetch = createMcpOAuthEgressFetch({
          resourceEndpoint: new URL("https://public-mcp.example.test/mcp"),
          resolve: async () => [{ address: ip, family: 4 }],
          send,
          bindings: {
            issuer: "https://public-auth.example.test",
            tokenEndpoint: "https://public-auth.example.test/token",
          },
        });
        const err1 = await publicFetch("https://public-mcp.example.test/.well-known/oauth-protected-resource").catch((e: Error) => e);
        const err2 = await publicFetch("https://public-auth.example.test/token", {
          method: "POST",
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "synthetic-refresh-secret" }),
        }).catch((e: Error) => e);

        expect((err1 as Error).message).toBe("MCP_OAUTH_ENDPOINT_DENIED");
        expect((err2 as Error).message).toBe("MCP_OAUTH_ENDPOINT_DENIED");
        expect((err2 as Error).message).not.toContain("synthetic-refresh-secret");
        expect(classifyMcpFailure(err2)).toBe("permission-denied");
        expect(send).not.toHaveBeenCalled();
      }
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
      await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    }
  });
});
