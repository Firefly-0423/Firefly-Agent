import { beforeEach, afterEach, it, expect, describe, vi } from "vitest";
import { resolveRunCapabilities } from "../../runtime/run-capabilities";
import { ToolRegistry } from "../../../tooling/registry/tool-registry";
import {
  webSearchTool,
  clearWebSearchCache,
  setWebSearchEgressDeps,
  resetWebSearchEgressDeps,
} from "./web-search-tool";
import {
  resetTunFakeIpCompatGetter,
  setTunFakeIpCompatGetter,
} from "../../../platform/security/egress-tun-compat";

import { setPublicQueryConfig } from "./public-query-config";

const response = (rows: Array<{name:string;url:string;snippet:string}> = []) => Response.json({ data: { results: rows.map(row => ({title:row.name,url:row.url,snippet:row.snippet})) } });
const row = { name: "Observatory schedule", url: "https://sky.example/schedule", snippet: "Night observations" };
const workContext = { foregroundPublicQuery: true, mode: "work" as const, userQuery: "fixture" };
const search = async (query: string) => JSON.parse(await webSearchTool.execute({ query }, workContext));
beforeEach(() => {
  clearWebSearchCache();
  setPublicQueryConfig(() => ({ publicWebQueryEnabled: true }));
  setWebSearchEgressDeps({ resolve: async () => [{ address: "93.184.216.34", family: 4 }] });
});
afterEach(() => {
  resetWebSearchEgressDeps();
  resetTunFakeIpCompatGetter();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("search freshness and cache identity", () => {
  it("reuses results with a timestamp and leaves the first response unmarked", async () => {
    const network = vi.fn(async () => response([row]));
    vi.stubGlobal("fetch", network);
    const first = await search("observatory hours");
    expect(first.cached).toBeUndefined();
    expect(first.resultCount).toEqual(1);
    const next = await search("observatory hours");
    expect(network).toHaveBeenCalledTimes(1);
    expect(next).toMatchObject({ cached: true, cachedAt: expect.any(String), resultCount: 1, results: first.results });
  });
  it("issues independent requests for different keywords", async () => {
    const network = vi.fn(async () => response());
    vi.stubGlobal("fetch", network);
    await search("lunar eclipse");
    await search("meteor shower");
    expect(network).toHaveBeenCalledTimes(2);
  });
  it("collapses repeated whitespace for cache lookup", async () => {
    const network = vi.fn(async () => response());
    vi.stubGlobal("fetch", network);
    await search("meteor   shower");
    expect((await search("meteor shower")).cached).toBe(true);
    expect(network).toHaveBeenCalledTimes(1);
  });
  it("retries after a provider failure and returns an unmarked successful response", async () => {
    const network = vi.fn().mockResolvedValueOnce(new Response("", { status: 500 })).mockResolvedValueOnce(response([row]));
    vi.stubGlobal("fetch", network);
    await expect(webSearchTool.execute({ query: "sky forecast" }, workContext)).rejects.toThrow("搜索失败");
    const recovered = await search("sky forecast");
    expect(recovered.cached).toBeUndefined();
    expect(recovered.resultCount).toBe(1);
    expect(network).toHaveBeenCalledTimes(2);
  });
  it("refreshes an entry after thirty-one minutes", async () => {
    vi.useFakeTimers();
    const network = vi.fn(async () => response());
    vi.stubGlobal("fetch", network);
    await search("tonight sky");
    expect(network).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31 * 60_000);
    expect((await search("tonight sky")).cached).toBeUndefined();
    expect(network).toHaveBeenCalledTimes(2);
  });
});

describe("web_search egress Fake-IP compatibility", () => {
  const fakeIpAnswer = [{ address: "198.18.0.20", family: 4 }];
  const publicAnswer = [{ address: "93.184.216.34", family: 4 }];

  it("rejects Fake-IP when disabled with 0 sends", async () => {
    const send = vi.fn();
    setWebSearchEgressDeps({
      resolve: vi.fn().mockResolvedValue(fakeIpAnswer),
      resolveVerified: vi.fn().mockResolvedValue(publicAnswer),
      send,
    });
    await expect(search("fake ip disabled")).rejects.toThrow("WEB_SEARCH_EGRESS_DENIED");
    expect(send).not.toHaveBeenCalled();
  });

  it("succeeds when enabled and DoH returns a public address", async () => {
    setTunFakeIpCompatGetter(() => true);
    const send = vi.fn(async () => response([row]));
    setWebSearchEgressDeps({
      resolve: vi.fn().mockResolvedValue(fakeIpAnswer),
      resolveVerified: vi.fn().mockResolvedValue(publicAnswer),
      send,
    });
    const out = await search("fake ip enabled");
    expect(out.resultCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rejects when enabled and DoH returns a private address with 0 sends", async () => {
    setTunFakeIpCompatGetter(() => true);
    const send = vi.fn();
    setWebSearchEgressDeps({
      resolve: vi.fn().mockResolvedValue(fakeIpAnswer),
      resolveVerified: vi.fn().mockResolvedValue([{ address: "10.0.0.1", family: 4 }]),
      send,
    });
    await expect(search("fake ip doh private")).rejects.toThrow("WEB_SEARCH_EGRESS_DENIED");
    expect(send).not.toHaveBeenCalled();
  });
});

it("projects a cached result without modifying cache contents, attribution or reported result count", async () => {
  const network = vi.fn(async () => response([{ ...row, snippet: "long ".repeat(80) }]));
  vi.stubGlobal("fetch", network);
  const first = await search("local fixture");
  const brief = JSON.parse(await webSearchTool.execute({ query: "local fixture", response_format: "concise" }, workContext));
  expect(brief).toMatchObject({success:true,cached:true,resultCount:1,presentation:{available:1,returned:1,truncated:true}});
  expect(brief.results[0]).toMatchObject({ title:row.name,url:row.url,previewTruncated:true });
  expect(brief.results[0].snippet.length).toBeLessThan(first.results[0].snippet.length);
  expect((await search("local fixture")).results).toEqual(first.results);
  expect(network).toHaveBeenCalledOnce();
});

it.each(["bocha","tavily","minimax","anySearch","off"])("does not route to the old %s provider or reuse its credential", async (legacyEngine) => {
  const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json({data:{results:[]}}));
  vi.stubGlobal("fetch", network);
  setPublicQueryConfig(() => ({ publicWebQueryEnabled: true, searchEngine: legacyEngine,
    searchBochaKey: "fixture-bocha", searchTavilyKey: "fixture-tavily", searchMinimaxKey: "fixture-mini", searchAnySearchKey: "fixture-any" }));
  await search("public sky");
  expect(network).toHaveBeenCalledOnce();
  const [url, request] = network.mock.calls[0];
  expect(String(url)).toEqual("https://api.anysearch.com/v1/search");
  expect(new Headers(request?.headers).has("Authorization")).toBe(false);
  expect(new Headers(request?.headers).has("Cookie")).toBe(false);
  expect(request?.body).not.toContain("fixture-");
});

it("rejects stale capabilities and cache reads when the user disables the setting", async () => {
  const network = vi.fn(async () => response([row]));
  vi.stubGlobal("fetch", network);
  let enabled = true, permitted = true;
  const settings = () => ({ publicWebQueryEnabled: enabled, toolModeOverrides: { web_search: { chat: permitted } } });
  setPublicQueryConfig(settings);
  const registry = new ToolRegistry();
  registry.register(webSearchTool);
  const issued = resolveRunCapabilities({ mode: "chat", activeSearchBackend: "off", foregroundPublicQuery: true, ...settings(), toolRegistry: registry,
    skillRegistry: { getEnabledForMode: () => [] } }).tools.find(t => t.id === "web_search");
  expect(issued).toBeDefined();
  const invoke = () => issued!.execute({ query: "live provider fixture" }, { mode: "chat", userQuery: "fixture", foregroundPublicQuery: true });
  await invoke();
  enabled = false;
  await expect(invoke()).rejects.toThrow("E_PUBLIC_QUERY_NOT_PERMITTED");
  enabled = true; permitted = false;
  await expect(invoke()).rejects.toThrow("E_PUBLIC_QUERY_NOT_PERMITTED");
  await expect(webSearchTool.execute({query:"background fixture"},{mode:"work",userQuery:"fixture"})).rejects.toThrow("E_PUBLIC_QUERY_NOT_PERMITTED");
  expect(network).toHaveBeenCalledOnce();
});
