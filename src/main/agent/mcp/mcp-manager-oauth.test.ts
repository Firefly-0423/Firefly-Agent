import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServerConfig } from "./mcp-adapter";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const adapter = vi.hoisted(() => ({ connect: vi.fn(), disconnect: vi.fn(), states: vi.fn() }));
const oauth = vi.hoisted(() => ({
  authorizeMcpOAuth: vi.fn(),
  forgetMcpOAuthCredential: vi.fn(),
  McpOAuthClientProvider: vi.fn(),
}));
const egress = vi.hoisted(() => ({
  createMcpOAuthEgressFetch: vi.fn(),
}));

vi.mock("./mcp-adapter", () => ({
  connectMcpServer: adapter.connect,
  disconnectMcpServer: adapter.disconnect,
  getMcpServerStates: adapter.states,
}));
vi.mock("./mcp-oauth-provider", () => ({
  authorizeMcpOAuth: (...args: unknown[]) => oauth.authorizeMcpOAuth(...args),
  forgetMcpOAuthCredential: (...args: unknown[]) => oauth.forgetMcpOAuthCredential(...args),
  McpOAuthClientProvider: class {
    constructor(public options: unknown) {
      oauth.McpOAuthClientProvider(options);
    }
    getEndpointBindings() {
      return undefined;
    }
  },
}));
vi.mock("../../platform/security/mcp-oauth-egress", () => ({
  createMcpOAuthEgressFetch: (...args: unknown[]) => egress.createMcpOAuthEgressFetch(...args),
}));
vi.mock("electron", () => ({
  app: { getPath: () => { throw new Error("real userData forbidden"); } },
  shell: { openExternal: vi.fn() },
}));

const roots: string[] = [];
const OAUTH_UUID = "11111111-2222-4333-8444-555555555555";
const NEXT_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const remoteServer = (id: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  id,
  name: `Remote ${id}`,
  transport: "http",
  url: "https://mcp.example.com/mcp",
  ...extra,
});

async function fixture(configs: unknown[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-mcp-oauth-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "test"));
  const { resolveRuntimeProfile } = await import("../../base/identity/runtime-profile");
  const { initializeStorageContext } = await import("../../base/storage/storage-context");
  const storage = initializeStorageContext(resolveRuntimeProfile({
    isPackaged: true,
    env: {},
    productionAppData: path.join(root, "unused"),
    argv: ["--firefly-profile=test", `--firefly-isolation-root=${path.join(root, "test")}`],
  }));
  fs.mkdirSync(storage.configRoot, { recursive: true });
  fs.writeFileSync(storage.files.mcp, JSON.stringify(configs));
  return {
    storage,
    manager: await import("./mcp-manager"),
    saved: () => JSON.parse(fs.readFileSync(storage.files.mcp, "utf8")) as McpServerConfig[],
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  adapter.states.mockReturnValue([]);
  adapter.connect.mockResolvedValue(["remote-tool"]);
  adapter.disconnect.mockResolvedValue(undefined);
  egress.createMcpOAuthEgressFetch.mockReturnValue(vi.fn());
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("MCP Manager OAuth lifecycle", () => {
  it.each([
    ["invalid UUID", { id: "bad-uuid", name: "Bad", transport: "http", url: "https://mcp.example.com", oauthVaultRef: "not-uuid" }],
    ["stdio + oauthVaultRef", { id: "stdio-oauth", name: "Bad", transport: "stdio", command: "node", oauthVaultRef: OAUTH_UUID }],
  ])("rejects %s in validConfigs", async (_label, config) => {
    const f = await fixture([config]);
    expect(() => f.manager.listMcpServers()).toThrow("ATOMIC_JSON_EXISTING_INVALID");
  });

  it("retains a first OAuth challenge as a pending disabled server without connecting it on startup", async () => {
    const f = await fixture();
    const config = remoteServer("needs-account");
    adapter.connect.mockRejectedValueOnce(Object.assign(new Error("Authentication required"), { code: 401 }));

    await expect(f.manager.addMcpServer(config)).resolves.toMatchObject({ ok: true, pendingOAuth: true });
    expect(f.saved()).toEqual([{ ...config, enabled: false, pendingOAuth: true }]);
    expect(f.manager.listMcpServers()).toEqual([
      expect.objectContaining({ id: config.id, enabled: false, connected: false, canAuthorizeOAuth: true, pendingOAuth: true, toolIds: [] }),
    ]);
    adapter.connect.mockClear();
    await f.manager.initMcpManager();
    await expect(f.manager.setMcpServerEnabled(config.id, true)).resolves.toMatchObject({ ok: false, reason: "permission-denied" });
    expect(adapter.connect).not.toHaveBeenCalled();
  });

  it("does not save a forbidden remote connection as a pending authorization", async () => {
    const f = await fixture();
    adapter.connect.mockRejectedValueOnce(new StreamableHTTPError(403, "synthetic-private-response"));
    const result = await f.manager.addMcpServer(remoteServer("forbidden"));
    expect(result).toMatchObject({ ok: false, reason: "remote-forbidden" });
    expect(JSON.stringify(result)).not.toContain("synthetic-private-response");
    expect(f.saved()).toEqual([]);
  });

  it("accepts valid UUID oauthVaultRef for remote transport", async () => {
    const f = await fixture([remoteServer("ok", { oauthVaultRef: OAUTH_UUID })]);
    expect(f.manager.listMcpServers()).toEqual([
      expect.objectContaining({ id: "ok", canAuthorizeOAuth: true, hasOAuth: true }),
    ]);
  });

  it("projects canAuthorizeOAuth and hasOAuth without leaking secrets or URLs", async () => {
    const f = await fixture([
      { id: "local", name: "Local", transport: "stdio", command: "node" },
      remoteServer("unauth"),
      remoteServer("authed", { oauthVaultRef: OAUTH_UUID }),
      remoteServer("static", { vaultRef: OAUTH_UUID }),
      { id: "quar", name: "Quar", transport: "sse", quarantined: true },
    ]);
    const list = f.manager.listMcpServers();
    expect(list).toEqual([
      expect.objectContaining({ id: "local" }),
      expect.objectContaining({ id: "unauth", canAuthorizeOAuth: true }),
      expect.objectContaining({ id: "authed", canAuthorizeOAuth: true, hasOAuth: true }),
      expect.objectContaining({ id: "static" }),
      expect.objectContaining({ id: "quar", quarantined: true }),
    ]);
    expect(list[0].canAuthorizeOAuth).toBeUndefined();
    expect(list[3].canAuthorizeOAuth).toBeUndefined();
    expect(list[4].canAuthorizeOAuth).toBeUndefined();
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain(OAUTH_UUID);
    expect(serialized).not.toContain("https://mcp.example.com");
  });

  it("rejects OAuth authorization for missing, stdio, quarantined, and static vaultRef servers", async () => {
    const f = await fixture([
      { id: "local", name: "Local", transport: "stdio", command: "node" },
      remoteServer("static", { vaultRef: OAUTH_UUID }),
      { id: "quar", name: "Quar", transport: "http", quarantined: true },
    ]);
    await expect(f.manager.authorizeMcpServerOAuth("missing")).resolves.toMatchObject({ ok: false, error: "MCP_SERVER_NOT_FOUND" });
    await expect(f.manager.authorizeMcpServerOAuth("local")).resolves.toMatchObject({ ok: false, reason: "permission-denied" });
    await expect(f.manager.authorizeMcpServerOAuth("static")).resolves.toMatchObject({ ok: false, reason: "permission-denied" });
    await expect(f.manager.authorizeMcpServerOAuth("quar")).resolves.toMatchObject({ ok: false, reason: "permission-denied" });
    expect(oauth.authorizeMcpOAuth).not.toHaveBeenCalled();
  });

  it("authorizes OAuth, persists oauthVaultRef, and immediately connects the server", async () => {
    const f = await fixture();
    adapter.connect.mockRejectedValueOnce(Object.assign(new Error("Authentication required"), { status: 401 }));
    await expect(f.manager.addMcpServer(remoteServer("notion"))).resolves.toMatchObject({ ok: true, pendingOAuth: true });
    expect(f.saved()[0]).toMatchObject({ enabled: false, pendingOAuth: true });
    const fakeProvider = { getEndpointBindings: () => undefined };
    const fakeFetch = vi.fn();
    oauth.authorizeMcpOAuth.mockResolvedValue({
      provider: fakeProvider,
      fetch: fakeFetch,
      vaultRef: OAUTH_UUID,
    });
    const openAuthorizationUrl = vi.fn();

    const res = await f.manager.authorizeMcpServerOAuth("notion", {
      openAuthorizationUrl,
      allowExplicitLoopback: true,
    });

    expect(res).toEqual({ ok: true, toolIds: ["remote-tool"] });
    expect(oauth.authorizeMcpOAuth).toHaveBeenCalledWith(expect.objectContaining({
      config: expect.objectContaining({ id: "notion", url: "https://mcp.example.com/mcp" }),
      openAuthorizationUrl,
      allowExplicitLoopback: true,
    }));
    expect(adapter.connect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "notion", oauthVaultRef: OAUTH_UUID }),
      undefined,
      { oauth: { provider: fakeProvider, fetch: fakeFetch }, beginRedaction: expect.any(Function) },
    );
    expect(f.saved()[0]).toMatchObject({ id: "notion", oauthVaultRef: OAUTH_UUID, enabled: true });
    expect(f.saved()[0].pendingOAuth).toBeUndefined();
  });

  it("returns a fixed failure and leaves a cancelled OAuth draft inactive", async () => {
    const f = await fixture([remoteServer("notion", { enabled: false, pendingOAuth: true })]);
    oauth.authorizeMcpOAuth.mockRejectedValue(new Error("MCP_OAUTH_CALLBACK_TIMEOUT"));

    const res = await f.manager.authorizeMcpServerOAuth("notion", { openAuthorizationUrl: vi.fn() });
    expect(res).toEqual({ ok: false, error: "MCP_OAUTH_FAILED", reason: "timeout" });
    expect(f.saved()[0].oauthVaultRef).toBeUndefined();
    expect(f.saved()[0]).toMatchObject({ enabled: false, pendingOAuth: true });
    expect(adapter.connect).not.toHaveBeenCalled();
  });

  it("restores OAuth provider on startup and persists rotated oauthVaultRef without deadlocking", async () => {
    const f = await fixture([remoteServer("notion", { oauthVaultRef: OAUTH_UUID })]);
    adapter.connect.mockImplementation(async () => {
      const providerOpts = oauth.McpOAuthClientProvider.mock.calls[0][0] as {
        onVaultRefChange?: (ref: string | undefined) => void;
      };
      providerOpts.onVaultRefChange?.(NEXT_UUID);
      return ["remote-tool"];
    });

    await f.manager.initMcpManager();
    expect(oauth.McpOAuthClientProvider).toHaveBeenCalledWith(expect.objectContaining({
      vaultRef: OAUTH_UUID, restoreOnly: true,
    }));
    expect(adapter.connect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "notion", oauthVaultRef: OAUTH_UUID }),
      undefined,
      expect.objectContaining({ oauth: expect.objectContaining({ provider: expect.anything(), fetch: expect.any(Function) }), beginRedaction: expect.any(Function) }),
    );
    expect(f.saved()[0].oauthVaultRef).toBe(NEXT_UUID);
  });

  it("cleans up OAuth vault credentials on removeMcpServer and pruneMcpServersByIds", async () => {
    const f = await fixture([
      remoteServer("a", { oauthVaultRef: OAUTH_UUID }),
      remoteServer("b", { oauthVaultRef: NEXT_UUID }),
    ]);

    await f.manager.removeMcpServer("a");
    expect(oauth.forgetMcpOAuthCredential).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }), OAUTH_UUID);

    await f.manager.pruneMcpServersByIds(["b"]);
    expect(oauth.forgetMcpOAuthCredential).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }), NEXT_UUID);
  });

  it("preserves a rotated oauthVaultRef when addMcpServer commits after another server refreshes", async () => {
    const f = await fixture([remoteServer("notion", { oauthVaultRef: OAUTH_UUID })]);
    let providerOpts: { onVaultRefChange?: (ref: string | undefined) => boolean | void } | undefined;
    adapter.connect
      .mockImplementationOnce(async () => {
        providerOpts = oauth.McpOAuthClientProvider.mock.calls[0][0] as {
          onVaultRefChange?: (ref: string | undefined) => boolean | void;
        };
        return ["notion-tool"];
      })
      .mockImplementationOnce(async () => {
        // Simulate another already-authorized server refreshing its vault ref while addMcpServer waits to connect.
        expect(providerOpts?.onVaultRefChange?.(NEXT_UUID)).toBe(true);
        return ["new-tool"];
      });

    await f.manager.initMcpManager();
    expect(await f.manager.addMcpServer(remoteServer("new-remote"))).toEqual({ ok: true, toolIds: ["new-tool"] });

    expect(f.saved()).toEqual([
      expect.objectContaining({ id: "notion", oauthVaultRef: NEXT_UUID }),
      expect.objectContaining({ id: "new-remote" }),
    ]);
    expect(oauth.forgetMcpOAuthCredential).toHaveBeenCalledWith(
      expect.objectContaining({ id: "notion" }),
      OAUTH_UUID,
      undefined,
    );
  });

  it("keeps the previous OAuth credential when persisting the rotated oauthVaultRef fails", async () => {
    const f = await fixture([remoteServer("notion", { oauthVaultRef: OAUTH_UUID })]);
    let providerOpts: { onVaultRefChange?: (ref: string | undefined) => boolean | void } | undefined;
    adapter.connect.mockImplementationOnce(async () => {
      providerOpts = oauth.McpOAuthClientProvider.mock.calls[0][0] as {
        onVaultRefChange?: (ref: string | undefined) => boolean | void;
      };
      return ["notion-tool"];
    });
    await f.manager.initMcpManager();

    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw new Error("DISK_FULL");
    });
    try {
      providerOpts?.onVaultRefChange?.(NEXT_UUID);
      await f.manager.pruneMcpServersByIds([]);
      expect(writeSpy).toHaveBeenCalledTimes(1);
    } finally {
      writeSpy.mockRestore();
    }

    expect(f.saved()[0].oauthVaultRef).toBe(OAUTH_UUID);
    expect(oauth.forgetMcpOAuthCredential).not.toHaveBeenCalled();
  });
});
