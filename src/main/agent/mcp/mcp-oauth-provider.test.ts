import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { HostCredentialVault, type HostCredentialProtection } from "../../platform/security/host-credential-vault";
import type { McpServerConfig } from "./mcp-adapter";
import {
  forgetMcpOAuthCredential,
  McpOAuthClientProvider,
} from "./mcp-oauth-provider";

function createTestProtection(): HostCredentialProtection {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (text) => Buffer.from([...text].reverse().join(""), "utf8"),
    decryptString: (bytes) => [...bytes.toString("utf8")].reverse().join(""),
  };
}

let tmpDir: string;
let vaultFile: string;
let vault: HostCredentialVault;

const baseConfig: McpServerConfig = {
  id: "oauth-test-server",
  name: "OAuth Test",
  transport: "http",
  url: "https://mcp.example.test/mcp",
};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-mcp-oauth-provider-"));
  vaultFile = path.join(tmpDir, "vault.json");
  vault = new HostCredentialVault(createTestProtection(), "linux", vaultFile);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("McpOAuthClientProvider", () => {
  it("persists discoveryState, clientInformation, and tokens encrypted in Vault and keeps verifier/state out of Vault", () => {
    const provider = new McpOAuthClientProvider({
      config: baseConfig,
      vault,
      redirectUrl: "http://127.0.0.1:43210/oauth/callback",
    });

    const state = provider.state();
    expect(Buffer.from(state, "base64url")).toHaveLength(32);

    provider.saveCodeVerifier("main-only-pkce-verifier");
    expect(provider.codeVerifier()).toBe("main-only-pkce-verifier");

    provider.saveDiscoveryState({
      authorizationServerUrl: "https://auth.example.test",
      authorizationServerMetadata: {
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      },
    });
    provider.saveClientInformation({
      client_id: "client-id-123",
      client_secret: "synthetic-client-secret",
      issuer: "https://auth.example.test",
    });
    provider.saveTokens({
      access_token: "synthetic-access-token",
      refresh_token: "synthetic-refresh-token",
      token_type: "Bearer",
      // Attempt to overwrite issuer from a spoofed token response
      issuer: "https://evil-issuer.example.test",
    });

    const rawVault = fs.readFileSync(vaultFile, "utf8");
    expect(rawVault).not.toContain("synthetic-access-token");
    expect(rawVault).not.toContain("synthetic-refresh-token");
    expect(rawVault).not.toContain("synthetic-client-secret");
    expect(rawVault).not.toContain("main-only-pkce-verifier");
    expect(rawVault).not.toContain(state);

    const ref = provider.getVaultRef();
    expect(ref).toBeDefined();

    // Reconstruct provider from Vault ref
    const reloaded = new McpOAuthClientProvider({
      config: baseConfig,
      vault,
      vaultRef: ref,
    });
    expect(reloaded.tokens()).toMatchObject({
      access_token: "synthetic-access-token",
      refresh_token: "synthetic-refresh-token",
      issuer: "https://auth.example.test",
    });
    expect(reloaded.clientInformation()).toMatchObject({
      client_id: "client-id-123",
      client_secret: "synthetic-client-secret",
      issuer: "https://auth.example.test",
    });
    expect(reloaded.discoveryState()?.authorizationServerUrl).toBe("https://auth.example.test");

    forgetMcpOAuthCredential(baseConfig, ref, vault);
    expect(() => reloaded.tokens()).toThrow("HOST_VAULT_REFERENCE_DENIED");
  });

  it("masks current and rotated credential fixtures throughout one active result projection", () => {
    const provider = new McpOAuthClientProvider({ config: baseConfig, vault });
    provider.saveClientInformation({ client_id: "demo-client", client_secret: "fixture-client-private" });
    provider.saveTokens({ access_token: "fixture-first-private", token_type: "Bearer", refresh_token: "fixture-refresh-private" });

    const projection = provider.beginCredentialRedaction();
    try {
      provider.saveTokens({ access_token: "fixture-next-private", token_type: "Bearer", refresh_token: "fixture-next-refresh" });
      expect(projection.redact("note: fixture-first-private / fixture-next-private")).toBe("note: [REDACTED] / [REDACTED]");
      expect(projection.redactStructured({ "fixture-client-private": ["fixture-refresh-private", "visible"] })).toEqual({ "[REDACTED]": ["[REDACTED]", "visible"] });
    } finally {
      projection.close();
    }
  });

  it("refreshes expired credentials through the installed SDK from a stored provider without opening a browser", async () => {
    const issuer = "https://auth.example.test";
    const original = new McpOAuthClientProvider({ config: baseConfig, vault, redirectUrl: "http://127.0.0.1:43210/oauth/callback" });
    original.saveDiscoveryState({
      authorizationServerUrl: issuer,
      resourceMetadata: { resource: baseConfig.url!, authorization_servers: [issuer] },
      authorizationServerMetadata: {
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      },
    });
    original.saveClientInformation({ client_id: "demo-client", client_secret: "fixture-client-private" });
    original.saveTokens({ access_token: "fixture-expired", token_type: "Bearer", refresh_token: "fixture-refresh-private" });
    const restored = new McpOAuthClientProvider({ config: baseConfig, vault, vaultRef: original.getVaultRef(), restoreOnly: true });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe(issuer + "/token");
      expect(new URLSearchParams(String(init?.body)).get("grant_type")).toBe("refresh_token");
      return Response.json({ access_token: "fixture-renewed", token_type: "Bearer", refresh_token: "fixture-renewed-refresh" });
    });

    await expect(auth(restored, { serverUrl: baseConfig.url!, fetchFn })).resolves.toBe("AUTHORIZED");
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(restored.tokens()?.access_token).toBe("fixture-renewed");
  });

  it("validates authorizationUrl origin, path, scheme, S256, and state before calling openAuthorizationUrl", async () => {
    const openAuthorizationUrl = vi.fn();
    const provider = new McpOAuthClientProvider({
      config: baseConfig,
      vault,
      openAuthorizationUrl,
    });
    const state = provider.state();

    provider.saveDiscoveryState({
      authorizationServerUrl: "https://auth.example.test",
      authorizationServerMetadata: {
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/oauth/authorize",
        token_endpoint: "https://auth.example.test/oauth/token",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      },
    });

    await expect(
      provider.redirectToAuthorization(new URL(`http://auth.example.test/oauth/authorize?code_challenge_method=S256&state=${state}`)),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");

    await expect(
      provider.redirectToAuthorization(new URL(`https://other.example.test/oauth/authorize?code_challenge_method=S256&state=${state}`)),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");

    await expect(
      provider.redirectToAuthorization(new URL(`https://auth.example.test/wrong?code_challenge_method=S256&state=${state}`)),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");

    await expect(
      provider.redirectToAuthorization(new URL(`https://auth.example.test/oauth/authorize?code_challenge_method=plain&state=${state}`)),
    ).rejects.toThrow("MCP_OAUTH_ENDPOINT_DENIED");

    await expect(
      provider.redirectToAuthorization(new URL("https://auth.example.test/oauth/authorize?code_challenge_method=S256&state=wrong")),
    ).rejects.toThrow("MCP_OAUTH_STATE_MISMATCH");

    expect(openAuthorizationUrl).not.toHaveBeenCalled();

    const validUrl = new URL(`https://auth.example.test/oauth/authorize?code_challenge_method=S256&state=${state}`);
    await provider.redirectToAuthorization(validUrl);
    expect(openAuthorizationUrl).toHaveBeenCalledWith(validUrl);

    provider.finishInteractiveAuthorization();
    await expect(provider.redirectToAuthorization(validUrl)).rejects.toThrow("MCP_OAUTH_INTERACTIVE_REQUIRED");
    expect(openAuthorizationUrl).toHaveBeenCalledOnce();
  });
});
