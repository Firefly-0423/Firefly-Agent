import { describe, expect, it } from "vitest";
import { startLoopbackOAuthCallbackServer } from "./mcp-oauth-callback";

describe("startLoopbackOAuthCallbackServer", () => {
  it("listens on 127.0.0.1:/oauth/callback, rejects wrong state with 400 and keeps waiting, then settles once on valid state", async () => {
    const callback = await startLoopbackOAuthCallbackServer({
      expectedState: "expected-state-123",
      timeoutMs: 5000,
    });

    expect(callback.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);

    const wrongPathRes = await fetch(new URL("/other", callback.redirectUri));
    expect(wrongPathRes.status).toBe(404);

    const badStateRes = await fetch(`${callback.redirectUri}?code=fake&state=wrong-state`);
    expect(badStateRes.status).toBe(400);

    const okRes = await fetch(`${callback.redirectUri}?code=auth-code-xyz&state=expected-state-123`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-security-policy")).toBe("default-src 'none'");
    const html = await okRes.text();
    expect(html).not.toContain("<script");
    expect(html).toContain("Authorization complete");

    await expect(callback.waitForCode).resolves.toBe("auth-code-xyz");

    // Server should be closed after settling
    await expect(fetch(`${callback.redirectUri}?code=replay&state=expected-state-123`)).rejects.toThrow();
  });

  it("rejects with MCP_OAUTH_CALLBACK_TIMEOUT when timed out", async () => {
    const callback = await startLoopbackOAuthCallbackServer({
      expectedState: "timeout-state",
      timeoutMs: 40,
    });

    await expect(callback.waitForCode).rejects.toThrow("MCP_OAUTH_CALLBACK_TIMEOUT");
    await expect(fetch(`${callback.redirectUri}?code=late&state=timeout-state`)).rejects.toThrow();
  });

  it("rejects with MCP_OAUTH_CANCELLED when aborted", async () => {
    const controller = new AbortController();
    const callback = await startLoopbackOAuthCallbackServer({
      expectedState: "cancel-state",
      timeoutMs: 5000,
      signal: controller.signal,
    });

    controller.abort();
    await expect(callback.waitForCode).rejects.toThrow("MCP_OAUTH_CANCELLED");
    await expect(fetch(`${callback.redirectUri}?code=late&state=cancel-state`)).rejects.toThrow();
  });

  it("rejects with MCP_OAUTH_AUTHORIZATION_DENIED when error is returned with valid state", async () => {
    const callback = await startLoopbackOAuthCallbackServer({
      expectedState: "err-state",
      timeoutMs: 5000,
    });

    const waitAssertion = expect(callback.waitForCode).rejects.toThrow("MCP_OAUTH_AUTHORIZATION_DENIED");
    const res = await fetch(`${callback.redirectUri}?error=access_denied&state=err-state`);
    expect(res.status).toBe(400);
    await waitAssertion;
  });
});
