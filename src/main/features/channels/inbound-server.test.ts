import { afterEach, beforeEach, expect, it, vi } from "vitest";
const persistence = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));
vi.mock("./settings-store", () => ({ loadChannelsSettings: persistence.load, saveChannelsSettings: persistence.save }));
vi.mock("./manager", () => ({ channelManager: { listChannels: () => [] } }));
vi.mock("../../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() }, LogTag: {} }));
import { startInboundServer, stopInboundServer, updateInboundSharedSecret } from "./inbound-server";
beforeEach(() => {
  persistence.load.mockReset().mockReturnValue({ sharedSecret: "public-test-secret", sharedSecretInitialized: true, inboundPort: 0 });
  persistence.save.mockReset();
});
afterEach(stopInboundServer);
it("accepts only the Firefly secret header without weakening secret checks", async () => {
  const server = await startInboundServer();
  const request = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${server.port}/channels/feishu/inbound`, { method: "POST", headers });
  expect((await request({ "x-firefly-channel-secret": "wrong" })).status).toBe(401);
  expect((await request({ "x-firefly-channel-secret": "public-test-secret" })).status).toBe(404);
});

it("denies inbound requests after clearing the saved credential and accepts a replacement without a restart", async () => {
  const server = await startInboundServer();
  const request = (secret?: string) => fetch(`http://127.0.0.1:${server.port}/channels/feishu/inbound`, {
    method: "POST", headers: secret ? { "x-firefly-channel-secret": secret } : {},
  });
  updateInboundSharedSecret("");
  expect((await request()).status).toBe(401);
  expect((await request("public-test-secret")).status).toBe(401);
  updateInboundSharedSecret("replacement-fixture");
  expect((await request("replacement-fixture")).status).toBe(404);
});

it("never silently provisions another credential after an explicit clear", async () => {
  persistence.load.mockReturnValue({ sharedSecret: "", sharedSecretInitialized: true, inboundPort: 0 });
  const listener = vi.fn();
  const { port } = await startInboundServer(listener);
  const route = `http://127.0.0.1:${port}/channels/feishu/inbound`;
  expect((await fetch(route, { method: "POST", headers: { "x-firefly-channel-secret": "old-fixture" } })).status).toBe(401);
  expect((await fetch(route, { method: "POST" })).status).toBe(401);
  expect(persistence.save.mock.calls.every(([patch]) => !Object.hasOwn(patch, "sharedSecret"))).toBe(true);
  expect(listener).toHaveBeenCalledExactlyOnceWith(false);
});

it("provisions and publishes a configured flag only for never-initialized storage", async () => {
  persistence.load.mockReturnValue({ sharedSecret: "", sharedSecretInitialized: false, inboundPort: 0 });
  const listener = vi.fn();
  await startInboundServer(listener);
  expect(persistence.save).toHaveBeenCalledWith({ sharedSecret: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(listener).toHaveBeenCalledExactlyOnceWith(true);
});
