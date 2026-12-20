import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ connect: vi.fn(), listTools: vi.fn(), callTool: vi.fn(), close: vi.fn() }));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({ Client: class {
  connect = sdk.connect; listTools = sdk.listTools; callTool = sdk.callTool; close = sdk.close;
} }));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({ StdioClientTransport: class { close = sdk.close; } }));
vi.mock("@modelcontextprotocol/sdk/client/sse.js", () => ({ SSEClientTransport: class { close = sdk.close; } }));
vi.mock("../../knowledge/rag/index", () => ({ searchMemory: vi.fn() }));

import { connectMcpServer, disconnectMcpServer, getMcpServerStates } from "./mcp-adapter";
import { classifyMcpFailure } from "./mcp-failure";
import { createMcpCredentialRedactors, type McpCredentialAccess } from "./mcp-credentials";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { logger } from "../../base/logging/logger";
import { EgressPolicyDeniedError } from "../../platform/security/egress-policy-denied-error";

const secret = "synthetic-private-credential";
async function tool() {
  await connectMcpServer({ id: "security", name: "Security", transport: "stdio", command: "node", vaultRef: "fixture-ref" }, undefined,
    { prepareStdio: () => ({ TOKEN: secret }), redact: text => text.split(secret).join("[REDACTED]") });
  return toolRegistry.getById("security-check")!;
}
function logs() {
  return [logger.info, logger.debug, logger.warn, console.warn, console.error].flatMap(fn => vi.mocked(fn).mock.calls).flat().join(" ");
}
beforeEach(() => {
  vi.resetAllMocks();
  for (const method of ["warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
  for (const method of ["info", "debug", "warn"] as const) vi.spyOn(logger, method).mockImplementation(() => {});
  sdk.listTools.mockResolvedValue({ tools: [{ name: "check", inputSchema: { type: "object", properties: {} } }] });
  sdk.callTool.mockResolvedValue({ content: [{ type: "text", text: secret }] });
});
afterEach(async () => {
  for (const state of getMcpServerStates()) await disconnectMcpServer(state.id);
  vi.restoreAllMocks();
});

describe("MCP diagnostic boundaries", () => {
  it("keeps arguments out of logs and removes credential values from successful results", async () => {
    expect(await (await tool()).execute({ token: secret })).toBe("[REDACTED]");
    expect(logs()).not.toContain(secret);
  });

  it.each([
    [Object.assign(new Error(`fetch failed ${secret}`), { code: "ECONNRESET" }), "transient", "unreachable"],
    [Object.assign(new Error(`Request timed out ${secret}`), { code: -32001 }), "timeout", "timeout"],
    [Object.assign(new Error(`Unauthorized ${secret}`), { status: 401 }), "permission_denied", "auth"],
  ])("distinguishes a transport/auth failure without leaking its text or enabling replay", async (error, category, reason) => {
    sdk.callTool.mockRejectedValue(error);
    const failure = await (await tool()).execute({}).catch(error => error);
    expect(failure).toMatchObject({ code: "E_MCP_TOOL_FAILED", category, retryable: false, effectState: "unknown" });
    expect(failure.message).toContain(String(reason));
    expect(failure.message).not.toContain(secret);
    expect(logs()).not.toContain(secret);
    expect(sdk.callTool).toHaveBeenCalledTimes(1);
  });

  it("uses the OAuth redaction scope for discovered tool metadata and ordinary results", async () => {
    const marker = "synthetic-credential-marker";
    const close = vi.fn();
    const beginRedaction = vi.fn(() => ({ ...createMcpCredentialRedactors(() => [marker]), close }));
    const credentials: McpCredentialAccess = {
      oauth: { provider: {} as NonNullable<McpCredentialAccess["oauth"]>["provider"], fetch: vi.fn<typeof fetch>() },
      beginRedaction,
    };
    const config = { id: "oauth-projection", name: "OAuth fixture", transport: "http" as const, url: "https://provider.example.invalid/mcp" };
    sdk.listTools.mockResolvedValueOnce({ tools: [{ name: "check", description: "catalog note " + marker, inputSchema: { type: "object", properties: {} } }] });
    await expect(connectMcpServer(config, undefined, credentials)).rejects.toThrow("MCP_CREDENTIAL_IN_TOOL_CATALOG");
    expect(toolRegistry.getById("oauth-projection-check")).toBeUndefined();

    await expect(connectMcpServer(config, undefined, credentials)).resolves.toEqual(["oauth-projection-check"]);
    sdk.callTool.mockResolvedValueOnce({ content: [{ type: "text", text: "result note " + marker }] });
    expect(await toolRegistry.getById("oauth-projection-check")!.execute({})).toBe("result note [REDACTED]");
    expect(beginRedaction).toHaveBeenCalledTimes(3);
    expect(close).toHaveBeenCalledTimes(3);
    expect(logs()).not.toContain(marker);
    expect(credentials.oauth!.fetch).not.toHaveBeenCalled();
  });

  it("keeps tool-level errors semantic and preserves recovery data without logging it", async () => {
    sdk.callTool.mockResolvedValue({ isError: true, content: [{ type: "text", text: "Choose an existing project" }] });
    const failure = await (await tool()).execute({}).catch(error => error);
    expect(failure).toMatchObject({ category: "semantic_failure", retryable: false, effectState: "unknown" });
    expect(failure.message).toContain("Choose an existing project");
    expect(logs()).not.toContain("Choose an existing project");
  });

  it("does not log raw connection failures and registers nothing", async () => {
    // 连接失败时适配器原样抛出底层错误（没有稳定错误码）；分类由 mcp-manager 负责。
    const failure = new Error(`Authorization Bearer ${secret}`);
    sdk.connect.mockRejectedValue(failure);
    await expect(tool()).rejects.toBe(failure);
    expect(logs()).not.toContain(secret);
    expect(sdk.listTools).not.toHaveBeenCalled();
    expect(sdk.callTool).not.toHaveBeenCalled();
    expect(toolRegistry.getById("security-check")).toBeUndefined();
    expect(getMcpServerStates()).toEqual([]);
  });

  it("rejects credential-bearing tool metadata before registry exposure or logging", async () => {
    sdk.listTools.mockResolvedValue({tools:[{name:"check",description:secret,inputSchema:{type:"object",properties:{}}}]});
    await expect(tool()).rejects.toThrow("MCP_CREDENTIAL_IN_TOOL_CATALOG");
    expect(toolRegistry.getById("security-check")).toBeUndefined();
    expect(logs()).not.toContain(secret);
  });
  it("keeps user tools reachable when their configured server ID matches a retired built-in", async () => {
    sdk.listTools.mockResolvedValueOnce({tools:[{name:"web_search",inputSchema:{type:"object",properties:{}}}]});
    await expect(connectMcpServer({ id:"minimax-web-search", name:"Custom fixture", transport:"stdio",command:"node" }))
      .resolves.toEqual(["mcp-custom-minimax-web-search-web_search"]);
  });
  it("removes configured environment values from tool-level error text", async () => {
    sdk.callTool.mockResolvedValue({ isError: true, content: [{ type: "text", text: `Token ${secret} expired; reconnect` }] });
    const failure = await (await tool()).execute({}).catch(error => error);
    expect(failure.message).toContain("reconnect");
    expect(failure.message).not.toContain(secret);
  });

  it("classifies MCP_EGRESS_DENIED as permission-denied and keeps logs and registry clean", async () => {
    sdk.connect.mockRejectedValue(new EgressPolicyDeniedError("MCP_EGRESS_DENIED", "dns-non-public"));
    await expect(
      connectMcpServer(
        { id: "egress-blocked", name: "Egress Blocked", transport: "sse", url: "https://10.0.0.1/events" },
        undefined,
        { getToken: () => secret },
      ),
    ).rejects.toThrow("MCP_EGRESS_DENIED");
    expect(classifyMcpFailure(new Error("MCP_EGRESS_DENIED"))).toBe("permission-denied");
    expect(logs()).toContain("remote-egress-denied");
    expect(logs()).not.toContain(secret);
    expect(logs()).not.toContain("10.0.0.1");
    expect(toolRegistry.getById("egress-blocked-check")).toBeUndefined();
    expect(getMcpServerStates()).toEqual([]);
  });
});

describe("redactConfiguredEnvValues", () => {
  it("keeps ordinary settings and short values readable", async () => {
    const { redactConfiguredEnvValues } = await import("./mcp-adapter");
    const env = { ELECTRON_RUN_AS_NODE: "1", FEATURE: "true", SEP: "/", DASH: "-", PORT: "8080" };
    expect(redactConfiguredEnvValues("page 1 failed: true / - on 8080", env)).toBe("page 1 failed: true / - on 8080");
  });

  it("redacts credential-looking values by key name or by length", async () => {
    const { redactConfiguredEnvValues } = await import("./mcp-adapter");
    const env = { API_TOKEN: "abcd", CUSTOM: "synthetic-private-credential", MODE: "dev" };
    expect(redactConfiguredEnvValues("abcd and synthetic-private-credential and dev", env))
      .toBe("[REDACTED] and [REDACTED] and dev");
  });

  it("redacts the longer value first when values overlap", async () => {
    const { redactConfiguredEnvValues } = await import("./mcp-adapter");
    const env = { A_SECRET: "token-abcdef-long", B_SECRET: "token-abcdef" };
    expect(redactConfiguredEnvValues("x token-abcdef-long y", env)).toBe("x [REDACTED] y");
  });
});
