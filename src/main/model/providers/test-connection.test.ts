import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testVendorConnection } from "./test-connection";
import type { ChatVendorAdapter, VendorConfig } from "./types";

describe("testVendorConnection /api/show probe", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    servers.length = 0;
  });

  const makeAdapter = (ok = true): ChatVendorAdapter => ({
    id: "test",
    transport: "openai",
    capability: {} as ChatVendorAdapter["capability"],
    buildRequest: vi.fn() as never,
    buildStreamRequest: vi.fn() as never,
    parseStreamEvent: vi.fn(),
    parseResponse: vi.fn() as never,
    appendToolResults: vi.fn() as never,
    testConnection: vi.fn(async () => (ok ? { ok: true, latency: 12, sample: "ok" } : { ok: false, latency: 12, error: "fail" })),
  });

  it("attaches the allocated window from /api/ps, not the /api/show metadata limit, on loopback endpoints", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/show" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ model_info: { "qwen3.context_length": 131_072 } }));
        return;
      }
      if (req.url === "/api/ps" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen3:8b", model: "qwen3:8b", context_length: 65_536 }] }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    const cfg: VendorConfig = {
      provider: "自定义端点（本地）",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "qwen3:8b",
      apiKey: "",
    };
    const result = await testVendorConnection(cfg, () => makeAdapter(true));
    expect(result).toEqual({
      ok: true,
      latency: 12,
      sample: "ok",
      suggestedContextWindowTokens: 65_536,
    });
  });

  it("never fails connection test when /api/show returns 404 or fails", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    const cfg: VendorConfig = {
      provider: "自定义端点（本地）",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "qwen3:8b",
      apiKey: "",
    };
    const result = await testVendorConnection(cfg, () => makeAdapter(true));
    expect(result).toEqual({ ok: true, latency: 12, sample: "ok" });
  });

  it("never probes /api/show for cloud endpoints", async () => {
    const fetchProbe = vi.fn();
    const cfg: VendorConfig = {
      provider: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5",
      apiKey: "sk-test",
    };
    const result = await testVendorConnection(cfg, () => makeAdapter(true), { fetchImpl: fetchProbe as unknown as typeof fetch });
    expect(result).toEqual({ ok: true, latency: 12, sample: "ok" });
    expect(fetchProbe).not.toHaveBeenCalled();
  });
});
