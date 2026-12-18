import { describe, expect, it, vi } from "vitest";
import { createPinnedNoRedirectFetch } from "./public-egress-fetch";
import { EgressPolicyDeniedError, type EgressDiagnosticStage } from "./egress-policy-denied-error";
import { McpAuthProxy } from "./mcp-auth-proxy";

const endpoint = "https://mcp.example.com/mcp";
const a = (address: string) => ({ address, family: 4 });

describe("Main-only egress rejection detail", () => {
  it.each([
    [[], "dns-no-address"],
    [[a("198.18.0.7")], "dns-fake-ip"],
    [[a("192.0.2.7"), a("198.18.0.7")], "dns-non-public"],
  ] as const)("records the first refused synthetic resolver result (%s)", async (answers, stage) => {
    const send = vi.fn(async () => new Response("fixture"));
    const resolve = vi.fn(async () => [...answers]);
    const error = await createPinnedNoRedirectFetch({ resolve, send })(endpoint).catch(value => value);
    expect(error).toBeInstanceOf(EgressPolicyDeniedError);
    expect(error.message).toBe("EGRESS_DESTINATION_DENIED");
    expect(error.diagnosticStage).toBe(stage);
    expect(JSON.stringify(error)).toBe("{}");
    expect(send).not.toHaveBeenCalled();
  });

  it("records an endpoint binding refusal before DNS or a request", async () => {
    const resolve = vi.fn();
    const send = vi.fn();
    const proxy = new McpAuthProxy(send, resolve).forEndpoint(new URL(endpoint));
    const error = await proxy("https://mcp.example.com/other").catch(value => value);
    expect(error.diagnosticStage).toBe("endpoint-policy");
    expect(error.message).toBe("MCP_AUTH_DESTINATION_DENIED");
    expect(resolve).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps an unexpected non-loopback result distinctly blocked for an explicit local hostname", async () => {
    const send = vi.fn();
    const resolve = vi.fn(async () => [a("192.0.2.7")]);
    const fetch = createPinnedNoRedirectFetch({ allowExplicitLoopback: true, resolve, send });
    const error = await fetch("http://localhost/mcp").catch(value => value);
    expect(error.diagnosticStage).toBe("dns-not-loopback");
    expect(send).not.toHaveBeenCalled();
  });

  it("does not accept arbitrary strings as diagnostic stages", () => {
    const stage = "synthetic-string-not-in-the-enum" as EgressDiagnosticStage;
    const error = new EgressPolicyDeniedError("EGRESS_DESTINATION_DENIED", stage);
    expect(error.diagnosticStage).toBe("policy-other");
    expect(JSON.stringify(error)).toBe("{}");
  });

  it("records a hostname policy refusal without resolving it", async () => {
    const resolve = vi.fn();
    const send = vi.fn();
    const error = await createPinnedNoRedirectFetch({ resolve, send })("https://fixture.local/mcp").catch(value => value);
    expect(error.diagnosticStage).toBe("host-policy");
    expect(resolve).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
