// End-to-end browser egress tests wiring createBrowserAuthorizationDomainRegistry ->
// startBrowserDomainProxy -> startAuthenticatedConnectProxy + createBrowserRequestPolicy.
import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createBrowserAuthorizationDomainRegistry, type BrowserDomainPolicy } from "./browser-authorization-domain";
import { startBrowserDomainProxy } from "./browser-domain-proxy";
import { startAuthenticatedConnectProxy, type ProxyDependencies } from "./authenticated-connect-proxy";
import { createBrowserRequestPolicy } from "./browser-request-policy";

function setupDomain(policy?: BrowserDomainPolicy) {
  const session = {};
  const abort = new AbortController();
  const registry = createBrowserAuthorizationDomainRegistry({ gateOpen: true, isOwnerCurrent: () => true });
  const domain = registry.create(
    { owner: {}, profile: {}, conversationId: "conv-e2e", browserId: "browser-e2e", generation: 0, signal: abort.signal },
    session,
    policy,
  )!;
  const contents = { id: 42, session, isDestroyed: () => false };
  domain.registerContents(contents);
  return { domain, contents, abort };
}

async function sendConnect(
  endpoint: { host: string; port: number },
  authHeader: string,
  authorityHost: string,
  clients: Set<Socket>,
): Promise<string> {
  const socket = connect({ host: endpoint.host, port: endpoint.port });
  clients.add(socket);
  socket.on("error", () => {});
  await once(socket, "connect");
  const response = new Promise<string>((resolve, reject) => {
    let text = "";
    socket.on("data", (bytes) => {
      text += bytes.toString("utf8");
      if (text.includes("\r\n\r\n")) resolve(text);
    });
    socket.once("close", () => {
      if (!text) reject(new Error("closed without response"));
    });
  });
  socket.write(
    `CONNECT ${authorityHost}:443 HTTP/1.1\r\nHost: ${authorityHost}:443\r\nProxy-Authorization: Basic ${authHeader}\r\n\r\n`,
  );
  return response;
}

describe("Browser egress E2E interception", () => {
  it("blocks CONNECT to loopback, metadata, Azure platform IP, Fake-IP, and mixed public/private DNS with 403, 0 dials, and 0 TCP probe connections", async () => {
    let probeConnections = 0;
    const probeSockets = new Set<Socket>();
    const probe = createServer((socket) => {
      probeConnections += 1;
      probeSockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => probeSockets.delete(socket));
    });
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const probeAddress = probe.address();
    if (!probeAddress || typeof probeAddress === "string") throw new Error("probe address missing");

    const dial = vi.fn((_target: { address: string; family: number; port: number }) => {
      return connect({ host: "127.0.0.1", port: probeAddress.port });
    });

    const dnsMap: Record<string, readonly { address: string; family: number }[]> = {
      localhost: [{ address: "127.0.0.1", family: 4 }],
      "dns-loopback.example": [{ address: "127.0.0.1", family: 4 }],
      "dns-metadata.example": [{ address: "169.254.169.254", family: 4 }],
      "dns-azure.example": [{ address: "168.63.129.16", family: 4 }],
      "dns-fakeip.example": [{ address: "198.18.0.1", family: 4 }],
      "dns-mixed-loopback.example": [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      "dns-mixed-metadata.example": [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
      "dns-mixed-fakeip.example": [
        { address: "93.184.216.34", family: 4 },
        { address: "198.18.0.1", family: 4 },
      ],
    };

    const resolve: ProxyDependencies["resolve"] = vi.fn(async (host: string) => dnsMap[host] ?? []);
    const resolveVerified: ProxyDependencies["resolveVerified"] = vi.fn(async (host: string) => dnsMap[host] ?? []);

    const clients = new Set<Socket>();

    // 1. Open web domain (no host allowlist) reaches IP/DNS policy checks for all targets.
    const webSetup = setupDomain({ web: true });
    let webProxy: Awaited<ReturnType<typeof startBrowserDomainProxy>> | undefined;
    // 2. Agent-scoped domain additionally fails closed on Fake-IP without DoH fallback.
    const agentSetup = setupDomain({ hosts: ["dns-fakeip.example", "dns-mixed-metadata.example"] });
    let agentProxy: Awaited<ReturnType<typeof startBrowserDomainProxy>> | undefined;

    try {
      webProxy = await startBrowserDomainProxy(webSetup.domain, webSetup.contents, (owner) =>
        startAuthenticatedConnectProxy(owner, { resolve, resolveVerified, connect: dial }),
      );
      webSetup.domain.activate();
      const webCreds = webProxy.credentialsFor(webSetup.contents, {
        isProxy: true,
        host: webProxy.endpoint.host,
        port: webProxy.endpoint.port,
        realm: webProxy.endpoint.realm,
        scheme: "basic",
      })!;
      const webAuth = Buffer.from(`${webCreds.username}:${webCreds.password}`).toString("base64");

      const webTargets = [
        "127.0.0.1",
        "localhost",
        "169.254.169.254",
        "168.63.129.16",
        "198.18.0.1",
        "dns-loopback.example",
        "dns-metadata.example",
        "dns-azure.example",
        "dns-fakeip.example",
        "dns-mixed-loopback.example",
        "dns-mixed-metadata.example",
        "dns-mixed-fakeip.example",
      ];
      for (const host of webTargets) {
        const res = await sendConnect(webProxy.endpoint, webAuth, host, clients);
        expect(res).toContain("403");
      }

      agentProxy = await startBrowserDomainProxy(agentSetup.domain, agentSetup.contents, (owner) =>
        startAuthenticatedConnectProxy(owner, { resolve, resolveVerified, connect: dial }),
      );
      agentSetup.domain.activate();
      const agentCreds = agentProxy.credentialsFor(agentSetup.contents, {
        isProxy: true,
        host: agentProxy.endpoint.host,
        port: agentProxy.endpoint.port,
        realm: agentProxy.endpoint.realm,
        scheme: "basic",
      })!;
      const agentAuth = Buffer.from(`${agentCreds.username}:${agentCreds.password}`).toString("base64");

      for (const host of ["127.0.0.1", "localhost", "169.254.169.254", "168.63.129.16", "198.18.0.1", "dns-fakeip.example", "dns-mixed-metadata.example"]) {
        const res = await sendConnect(agentProxy.endpoint, agentAuth, host, clients);
        expect(res).toContain("403");
      }

      expect(dial).toHaveBeenCalledTimes(0);
      expect(probeConnections).toBe(0);
    } finally {
      clients.forEach((s) => s.destroy());
      await webProxy?.revoke();
      await agentProxy?.revoke();
      probeSockets.forEach((s) => s.destroy());
      await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
    }
  });

  it("denies non-public and unapproved URLs in Agent domain.allows and enforces cross-target/non-public rules in createBrowserRequestPolicy", () => {
    const { domain, contents, abort } = setupDomain({ hosts: ["approved.example"] });
    domain.activate();

    expect(
      domain.allows({ url: "https://approved.example/path", method: "GET", resourceType: "mainFrame", webContentsId: contents.id }),
    ).toBe(true);

    for (const blockedUrl of [
      "http://127.0.0.1/",
      "https://169.254.169.254/latest/meta-data",
      "https://198.18.0.1/",
      "https://unapproved.example/",
    ]) {
      expect(
        domain.allows({ url: blockedUrl, method: "GET", resourceType: "mainFrame", webContentsId: contents.id }),
      ).toBe(false);
    }

    const policy = createBrowserRequestPolicy(contents.id, abort.signal);
    expect(
      policy.allows({ url: "https://approved.example/app.js", method: "GET", resourceType: "script", webContentsId: contents.id }),
    ).toBe(true);

    // Cross-target webContentsId must be blocked.
    expect(
      policy.allows({ url: "https://approved.example/app.js", method: "GET", resourceType: "script", webContentsId: contents.id + 1 }),
    ).toBe(false);
    expect(
      policy.allows({ url: "https://approved.example/app.js", method: "GET", resourceType: "script", webContentsId: undefined }),
    ).toBe(false);

    // Non-public IP literals and non-HTTPS/non-443/credentialed URLs must be blocked.
    // (Hostname-level DNS/loopback checks are enforced by startAuthenticatedConnectProxy.)
    for (const blockedUrl of [
      "http://127.0.0.1/",
      "https://127.0.0.1/",
      "https://10.0.0.1/",
      "https://169.254.169.254/",
      "https://168.63.129.16/",
      "https://198.18.0.1/",
      "http://approved.example/",
      "https://approved.example:8443/",
      "https://user:pass@approved.example/",
    ]) {
      expect(
        policy.allows({ url: blockedUrl, method: "GET", resourceType: "mainFrame", webContentsId: contents.id }),
      ).toBe(false);
    }

    // Disallowed method or resource type must be blocked.
    expect(
      policy.allows({ url: "https://approved.example/", method: "POST", resourceType: "xhr", webContentsId: contents.id }),
    ).toBe(false);
    expect(
      policy.allows({ url: "https://approved.example/", method: "GET", resourceType: "webSocket", webContentsId: contents.id }),
    ).toBe(false);

    policy.revoke();
    expect(
      policy.allows({ url: "https://approved.example/", method: "GET", resourceType: "mainFrame", webContentsId: contents.id }),
    ).toBe(false);
  });
});
