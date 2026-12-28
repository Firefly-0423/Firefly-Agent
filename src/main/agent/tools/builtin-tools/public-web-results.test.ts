import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWebSearchCache, resetWebSearchEgressDeps, setWebSearchEgressDeps, webSearchTool } from "./web-search-tool";

import { setPublicQueryConfig } from "./public-query-config";

const context = { foregroundPublicQuery: true, mode: "work" as const, userQuery: "public observatory schedule" };
const run = () => webSearchTool.execute({ query: context.userQuery }, context);
const send = vi.fn<typeof fetch>();
beforeEach(() => {
  clearWebSearchCache();
  send.mockReset();
  setPublicQueryConfig(() => ({ publicWebQueryEnabled: true }));
  setWebSearchEgressDeps({ resolve: async () => [{ address: "93.184.216.34", family: 4 }], send });
});
afterEach(resetWebSearchEgressDeps);

describe("anonymous public keyword results", () => {
  it("keeps an attributed HTTP(S) source and clips large snippets", async () => {
    send.mockResolvedValue(Response.json({ data: { results: [{ title: "Observatory", url: "https://sky.example/hours", snippet: "evening ".repeat(180) }] } }));
    const output = JSON.parse(await run());
    expect(output).toMatchObject({ success: true, resultCount: 1, results: [{ title: "Observatory", url: "https://sky.example/hours" }] });
    expect(output.results[0].snippet.length).toBeLessThanOrEqual(503);
    expect(new Headers(send.mock.calls[0][1]?.headers).get("authorization")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });
  it("distinguishes a genuine empty result list from malformed data", async () => {
    send.mockResolvedValue(Response.json({ data: { results: [] } }));
    expect(JSON.parse(await run())).toMatchObject({ success: true, resultCount: 0, results: [] });
  });
  it.each([{ data: {} }, { data: { results: "not a result list" } }, { data: { results: [{ title: "Missing link" }] } }, { data: { results: [{ title: "Not a page", url: "file:///example.txt" }] } }])("does not invent a successful result for an unusable response", async (body) => {
    send.mockResolvedValue(Response.json(body));
    await expect(run()).rejects.toThrow(/E_SEARCH_INVALID_RESPONSE/);
    expect(send).toHaveBeenCalledOnce();
  });
  it.each([402, 429])("preserves HTTP %d and never silently retries or changes service", async (status) => {
    send.mockResolvedValue(new Response(null, { status }));
    await expect(run()).rejects.toThrow(String(status));
    expect(send).toHaveBeenCalledOnce();
  });
});
