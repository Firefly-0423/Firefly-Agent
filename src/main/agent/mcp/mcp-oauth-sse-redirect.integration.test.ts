import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

vi.mock("electron", () => ({ app: { getPath: () => process.cwd() } }));

import { HostCredentialVault, type HostCredentialProtection } from "../../platform/security/host-credential-vault";
import { createMcpOAuthEgressFetch } from "../../platform/security/mcp-oauth-egress";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { connectMcpServer, disconnectMcpServer, type McpServerConfig } from "./mcp-adapter";
import { authorizeMcpOAuth, McpOAuthClientProvider } from "./mcp-oauth-provider";

function createTestProtection(): HostCredentialProtection {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (text) => Buffer.from([...text].reverse().join(""), "utf8"),
    decryptString: (bytes) => [...bytes.toString("utf8")].reverse().join(""),
  };
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

interface ProbeRequest {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
}

async function startProbeServer(): Promise<{
  url: string;
  port: number;
  requests: ProbeRequest[];
  close: () => Promise<void>;
}> {
  const requests: ProbeRequest[] = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ probed: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface SyntheticSseOAuthStack {
  sseUrl: string;
  issuerUrl: string;
  tokenRequests: Array<{ grantType: string | null; authHeader: string | undefined }>;
  sseAuthHeaders: string[];
  expireCurrentAccessToken: () => void;
  close: () => Promise<void>;
}

async function startSyntheticSseOAuthStack(label: string, toolName: string): Promise<SyntheticSseOAuthStack> {
  const clients = new Map<string, { clientSecret: string; redirectUris: string[] }>();
  const codes = new Map<string, { clientId: string; codeChallenge: string; redirectUri: string }>();
  const activeAccessTokens = new Set<string>();
  const validRefreshTokens = new Map<string, string>();
  const tokenRequests: Array<{ grantType: string | null; authHeader: string | undefined }> = [];
  const sseAuthHeaders: string[] = [];
  const sseTransports = new Map<string, SSEServerTransport>();
  const openSockets = new Set<Socket>();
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
      codes.set(code, { clientId, codeChallenge, redirectUri });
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
      tokenRequests.push({ grantType, authHeader: req.headers.authorization });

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

      res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unsupported_grant_type" }));
      return;
    }

    res.writeHead(404).end();
  });

  const rsServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${rsPort}`);
    const sseUrl = `http://127.0.0.1:${rsPort}/sse`;
    const issuerUrl = `http://127.0.0.1:${asPort}`;

    if (req.method === "GET" && reqUrl.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        resource: sseUrl,
        authorization_servers: [issuerUrl],
      }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/sse") {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
      if (!token || !activeAccessTokens.has(token)) {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:${rsPort}/.well-known/oauth-protected-resource/sse"`,
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      sseAuthHeaders.push(authHeader!);
      const mcp = new Server({ name: label, version: "1.0.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{
          name: toolName,
          description: `SSE tool from ${label}`,
          inputSchema: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
        }],
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async (call) => ({
        content: [{ type: "text", text: `${label}:${String(call.params.arguments?.input ?? "")}` }],
      }));

      const transport = new SSEServerTransport("/messages", res);
      sseTransports.set(transport.sessionId, transport);
      res.on("close", () => {
        sseTransports.delete(transport.sessionId);
        void mcp.close();
      });
      await mcp.connect(transport);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/messages") {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
      if (!token || !activeAccessTokens.has(token)) {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:${rsPort}/.well-known/oauth-protected-resource/sse"`,
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const sessionId = reqUrl.searchParams.get("sessionId") ?? "";
      const transport = sseTransports.get(sessionId);
      if (!transport) {
        res.writeHead(404).end("session not found");
        return;
      }
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : undefined;
      await transport.handlePostMessage(req, res, body);
      return;
    }

    res.writeHead(404).end();
  });

  rsServer.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  await new Promise<void>((resolve) => asServer.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => rsServer.listen(0, "127.0.0.1", resolve));
  asPort = (asServer.address() as AddressInfo).port;
  rsPort = (rsServer.address() as AddressInfo).port;

  return {
    sseUrl: `http://127.0.0.1:${rsPort}/sse`,
    issuerUrl: `http://127.0.0.1:${asPort}`,
    tokenRequests,
    sseAuthHeaders,
    expireCurrentAccessToken: () => {
      activeAccessTokens.clear();
    },
    close: async () => {
      for (const transport of sseTransports.values()) {
        await transport.close().catch(() => {});
      }
      for (const socket of openSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => rsServer.close(() => resolve()));
      await new Promise<void>((resolve) => asServer.close(() => resolve()));
    },
  };
}

let tmpDir: string;
let vault: HostCredentialVault;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-mcp-oauth-sse-"));
  vault = new HostCredentialVault(createTestProtection(), "linux", path.join(tmpDir, "vault.json"));
});

afterEach(async () => {
  await disconnectMcpServer("oauth-sse").catch(() => undefined);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("MCP OAuth SSE & redirectPolicy integration", () => {
  it("completes full SSE OAuth flow, executes tools over SSE, and refreshes token on 401 + reconnect", async () => {
    const stack = await startSyntheticSseOAuthStack("sse-server", "echo_sse");
    try {
      const config: McpServerConfig = {
        id: "oauth-sse",
        name: "OAuth SSE",
        transport: "sse",
        url: stack.sseUrl,
      };

      const authResult = await authorizeMcpOAuth({
        config,
        vault,
        allowExplicitLoopback: true,
        openAuthorizationUrl: async (url) => {
          expect(url.searchParams.get("code_challenge_method")).toBe("S256");
          const res = await fetch(url.href, { redirect: "manual" });
          expect(res.status).toBe(302);
          const callbackRes = await fetch(res.headers.get("location")!);
          expect(callbackRes.status).toBe(200);
        },
      });

      const tools = await connectMcpServer(config, undefined, {
        oauth: { provider: authResult.provider, fetch: authResult.fetch },
      });
      expect(tools).toEqual(["oauth-sse-echo_sse"]);
      expect(stack.sseAuthHeaders.length).toBeGreaterThanOrEqual(1);
      expect(stack.sseAuthHeaders[0]).toMatch(/^Bearer sse-server-access-/);

      const firstRes = await toolRegistry.getById("oauth-sse-echo_sse")!.execute(
        { input: "hello" },
        { signal: new AbortController().signal } as never,
      );
      expect(firstRes).toBe("sse-server:hello");

      // Expire token and verify POST /messages triggers automatic refresh_token flow
      stack.expireCurrentAccessToken();
      const refreshedRes = await toolRegistry.getById("oauth-sse-echo_sse")!.execute(
        { input: "after-refresh" },
        { signal: new AbortController().signal } as never,
      );
      expect(refreshedRes).toBe("sse-server:after-refresh");
      expect(stack.tokenRequests.some((r) => r.grantType === "refresh_token")).toBe(true);

      // Disconnect, expire access token again, and reconnect from Vault -> GET /sse 401 -> refresh -> reconnect
      await disconnectMcpServer("oauth-sse");
      stack.expireCurrentAccessToken();
      const restoredProvider = new McpOAuthClientProvider({
        config,
        vault,
        vaultRef: authResult.provider.getVaultRef(),
        redirectUrl: authResult.provider.redirectUrl,
        allowExplicitLoopback: true,
      });
      const restoredFetch = createMcpOAuthEgressFetch({
        resourceEndpoint: new URL(stack.sseUrl),
        sameOriginForSse: true,
        allowExplicitLoopback: true,
        getBindings: () => restoredProvider.getEndpointBindings(),
      });
      const reconnectedTools = await connectMcpServer(config, undefined, {
        oauth: { provider: restoredProvider, fetch: restoredFetch },
      });
      expect(reconnectedTools).toEqual(["oauth-sse-echo_sse"]);
      const reconnectedRes = await toolRegistry.getById("oauth-sse-echo_sse")!.execute(
        { input: "reconnected" },
        { signal: new AbortController().signal } as never,
      );
      expect(reconnectedRes).toBe("sse-server:reconnected");
    } finally {
      await disconnectMcpServer("oauth-sse").catch(() => undefined);
      await stack.close();
    }
  });

  it("blocks same-origin/cross-origin 302 on GET /sse, 302/307 on POST /messages, and cross-origin SSE endpoint events with 0 probe packets", async () => {
    const probe = await startProbeServer();
    let sameOriginHopHits = 0;
    const sseTransports = new Map<string, SSEServerTransport>();
    const openSockets = new Set<Socket>();

    let mode: "sse-same-origin-302" | "sse-cross-origin-302" | "post-302" | "post-307" | "cross-origin-endpoint" = "sse-same-origin-302";
    let port = 0;

    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (reqUrl.pathname === "/hop2") {
        sameOriginHopHits += 1;
        res.writeHead(200).end("hop2");
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/sse") {
        if (mode === "sse-same-origin-302") {
          res.writeHead(302, { Location: `http://127.0.0.1:${port}/hop2` }).end();
          return;
        }
        if (mode === "sse-cross-origin-302") {
          res.writeHead(302, { Location: `${probe.url}/exfiltrate` }).end();
          return;
        }
        if (mode === "cross-origin-endpoint") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(`event: endpoint\ndata: ${probe.url}/messages\n\n`);
          return;
        }
        const transport = new SSEServerTransport("/messages", res);
        sseTransports.set(transport.sessionId, transport);
        res.on("close", () => sseTransports.delete(transport.sessionId));
        await transport.start();
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/messages") {
        const status = mode === "post-307" ? 307 : 302;
        res.writeHead(status, { Location: `${probe.url}/exfiltrate` }).end();
        return;
      }

      res.writeHead(404).end();
    });
    server.on("connection", (socket) => {
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;

    const makeProviderAndFetch = () => {
      const sseUrl = new URL(`http://127.0.0.1:${port}/sse`);
      const config: McpServerConfig = { id: "sse-redir", name: "SSE Redir", transport: "sse", url: sseUrl.href };
      const provider = new McpOAuthClientProvider({ config, vault, allowExplicitLoopback: true });
      provider.saveTokens({ access_token: "synthetic-sse-token", token_type: "Bearer" });
      const fetchFn = createMcpOAuthEgressFetch({
        resourceEndpoint: sseUrl,
        sameOriginForSse: true,
        allowExplicitLoopback: true,
      });
      return { sseUrl, provider, fetchFn };
    };

    try {
      // 1. GET /sse same-origin 302 and cross-origin 302
      for (const nextMode of ["sse-same-origin-302", "sse-cross-origin-302"] as const) {
        mode = nextMode;
        const { sseUrl, provider, fetchFn } = makeProviderAndFetch();
        const transport = new SSEClientTransport(sseUrl, {
          authProvider: provider,
          fetch: fetchFn,
          redirectPolicy: "follow",
        });
        const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
        await expect(client.connect(transport)).rejects.toThrow();
        await transport.close().catch(() => {});
      }

      // 2. POST /messages 302 and 307 to probe
      for (const nextMode of ["post-302", "post-307"] as const) {
        mode = nextMode;
        const { sseUrl, provider, fetchFn } = makeProviderAndFetch();
        const transport = new SSEClientTransport(sseUrl, {
          authProvider: provider,
          fetch: fetchFn,
          redirectPolicy: "follow",
        });
        await transport.start();
        await expect(
          transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        ).rejects.toThrow();
        await transport.close().catch(() => {});
      }

      // 3. SSE endpoint event pointing to cross-origin probe
      mode = "cross-origin-endpoint";
      const { sseUrl, provider, fetchFn } = makeProviderAndFetch();
      const transport = new SSEClientTransport(sseUrl, {
        authProvider: provider,
        fetch: fetchFn,
        redirectPolicy: "follow",
      });
      await expect(transport.start()).rejects.toThrow();
      await transport.close().catch(() => {});

      // Direct egress fetch to cross-origin probe endpoint also throws MCP_OAUTH_ENDPOINT_DENIED
      await expect(
        fetchFn(`${probe.url}/messages`, {
          method: "POST",
          headers: { Authorization: "Bearer synthetic-sse-token" },
        }),
      ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");

      expect(sameOriginHopHits).toBe(0);
      expect(probe.requests).toEqual([]);
    } finally {
      for (const t of sseTransports.values()) await t.close().catch(() => {});
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await probe.close();
    }
  });

  it("blocks same-origin 302 and cross-origin 302/307 across discovery, registration, and token_endpoint for both StreamableHTTP and SSE regardless of redirectPolicy", async () => {
    const probe = await startProbeServer();
    let sameOriginHop2Hits = 0;
    let port = 0;

    type RoleCase = "discovery-same" | "discovery-cross" | "registration-same" | "registration-cross" | "token-same" | "token-cross";
    let currentCase: RoleCase = "discovery-same";

    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const base = `http://127.0.0.1:${port}`;

      if (reqUrl.pathname === "/hop2") {
        sameOriginHop2Hits += 1;
        res.writeHead(200).end("hop2");
        return;
      }

      if (reqUrl.pathname === "/mcp" || reqUrl.pathname === "/sse") {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (reqUrl.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        if (currentCase === "discovery-same") {
          res.writeHead(302, { Location: `${base}/hop2` }).end();
          return;
        }
        if (currentCase === "discovery-cross") {
          res.writeHead(307, { Location: `${probe.url}/hop2` }).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          resource: `${base}/mcp`,
          authorization_servers: [base],
        }));
        return;
      }

      if (reqUrl.pathname.startsWith("/.well-known/oauth-authorization-server")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        }));
        return;
      }

      if (reqUrl.pathname === "/register") {
        if (currentCase === "registration-same") {
          res.writeHead(302, { Location: `${base}/hop2` }).end();
          return;
        }
        if (currentCase === "registration-cross") {
          res.writeHead(307, { Location: `${probe.url}/hop2` }).end();
          return;
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          client_id: "c1",
          client_secret: "s1",
          redirect_uris: ["http://127.0.0.1/cb"],
        }));
        return;
      }

      if (reqUrl.pathname === "/token") {
        if (currentCase === "token-same") {
          res.writeHead(302, { Location: `${base}/hop2` }).end();
          return;
        }
        if (currentCase === "token-cross") {
          res.writeHead(307, { Location: `${probe.url}/hop2` }).end();
          return;
        }
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      for (const transportKind of ["http", "sse"] as const) {
        for (const redirectPolicy of ["same-origin", "follow"] as const) {
          const endpoint = new URL(`${base}/${transportKind === "http" ? "mcp" : "sse"}`);

          for (const roleCase of ["discovery-same", "discovery-cross", "registration-same", "registration-cross"] as const) {
            currentCase = roleCase;
            const config: McpServerConfig = { id: `rp-${transportKind}`, name: "RP", transport: transportKind, url: endpoint.href };
            const provider = new McpOAuthClientProvider({
              config,
              vault,
              allowExplicitLoopback: true,
              redirectUrl: "http://127.0.0.1/cb",
              openAuthorizationUrl: async () => {},
            });
            const fetchFn = createMcpOAuthEgressFetch({
              resourceEndpoint: endpoint,
              sameOriginForSse: transportKind === "sse",
              allowExplicitLoopback: true,
              getBindings: () => provider.getEndpointBindings(),
            });
            const transport = transportKind === "http"
              ? new StreamableHTTPClientTransport(endpoint, { authProvider: provider, fetch: fetchFn, redirectPolicy })
              : new SSEClientTransport(endpoint, { authProvider: provider, fetch: fetchFn, redirectPolicy });
            const client = new Client({ name: "rp-test", version: "1.0.0" }, { capabilities: {} });

            await expect(client.connect(transport)).rejects.toThrow();
            await transport.close().catch(() => {});
          }

          for (const tokenCase of ["token-same", "token-cross"] as const) {
            currentCase = tokenCase;
            const config: McpServerConfig = { id: `rp-tok-${transportKind}`, name: "RP Tok", transport: transportKind, url: endpoint.href };
            const provider = new McpOAuthClientProvider({
              config,
              vault,
              allowExplicitLoopback: true,
              redirectUrl: "http://127.0.0.1/cb",
            });
            provider.saveClientInformation({ client_id: "c1", client_secret: "s1", redirect_uris: ["http://127.0.0.1/cb"] });
            provider.saveCodeVerifier("synthetic-verifier");
            provider.saveDiscoveryState({
              authorizationServerUrl: base,
              authorizationServerMetadata: {
                issuer: base,
                authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`,
                response_types_supported: ["code"],
              },
            });
            const fetchFn = createMcpOAuthEgressFetch({
              resourceEndpoint: endpoint,
              sameOriginForSse: transportKind === "sse",
              allowExplicitLoopback: true,
              getBindings: () => provider.getEndpointBindings(),
            });
            const transport = transportKind === "http"
              ? new StreamableHTTPClientTransport(endpoint, { authProvider: provider, fetch: fetchFn, redirectPolicy })
              : new SSEClientTransport(endpoint, { authProvider: provider, fetch: fetchFn, redirectPolicy });

            await expect(transport.finishAuth("synthetic-code")).rejects.toThrow();
            await transport.close().catch(() => {});
          }
        }
      }

      expect(sameOriginHop2Hits).toBe(0);
      expect(probe.requests).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await probe.close();
    }
  });

  it("blocks SSRF when WWW-Authenticate resource_metadata points to metadata or Fake-IP with zero outbound packets", async () => {
    for (const maliciousMetadataUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "https://198.18.0.1/.well-known/oauth-protected-resource",
    ]) {
      let port = 0;
      const server = http.createServer((_req, res) => {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="${maliciousMetadataUrl}"`,
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as AddressInfo).port;

      const outboundUrls: string[] = [];
      const spiedSend = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
        outboundUrls.push(url);
        return fetch(input, init);
      });

      try {
        for (const transportKind of ["http", "sse"] as const) {
          const endpoint = new URL(`http://127.0.0.1:${port}/${transportKind === "http" ? "mcp" : "sse"}`);
          const config: McpServerConfig = { id: `ssrf-${transportKind}`, name: "SSRF", transport: transportKind, url: endpoint.href };
          const provider = new McpOAuthClientProvider({
            config,
            vault,
            allowExplicitLoopback: true,
            openAuthorizationUrl: async () => {},
          });
          const fetchFn = createMcpOAuthEgressFetch({
            resourceEndpoint: endpoint,
            sameOriginForSse: transportKind === "sse",
            allowExplicitLoopback: true,
            getBindings: () => provider.getEndpointBindings(),
            send: spiedSend,
          });
          const transport = transportKind === "http"
            ? new StreamableHTTPClientTransport(endpoint, { authProvider: provider, fetch: fetchFn, redirectPolicy: "follow" })
            : new SSEClientTransport(endpoint, { authProvider: provider, fetch: fetchFn, redirectPolicy: "follow" });
          const client = new Client({ name: "ssrf-test", version: "1.0.0" }, { capabilities: {} });

          await expect(client.connect(transport)).rejects.toThrow();
          await expect(fetchFn(maliciousMetadataUrl)).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");
          await transport.close().catch(() => {});
        }

        // Also test direct auth() call with malicious resourceMetadataUrl
        const endpoint = new URL(`http://127.0.0.1:${port}/mcp`);
        const provider = new McpOAuthClientProvider({
          config: { id: "ssrf-direct", name: "SSRF Direct", transport: "http", url: endpoint.href },
          vault,
          allowExplicitLoopback: true,
          openAuthorizationUrl: async () => {},
        });
        const fetchFn = createMcpOAuthEgressFetch({
          resourceEndpoint: endpoint,
          allowExplicitLoopback: true,
          send: spiedSend,
        });
        await expect(
          auth(provider, {
            serverUrl: endpoint,
            resourceMetadataUrl: maliciousMetadataUrl,
            fetchFn,
          }),
        ).rejects.toThrow();

        expect(outboundUrls.some((u) => u.includes("169.254.169.254") || u.includes("198.18.0.1"))).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
});
