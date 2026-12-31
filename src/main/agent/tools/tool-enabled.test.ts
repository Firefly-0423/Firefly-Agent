import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPublicQueryConfig } from "./built-in-tools";
import { clearWebSearchCache, resetWebSearchEgressDeps, setWebSearchEgressDeps } from "./builtin-tools/web-search-tool";
import { toolRegistry } from "../../tooling/registry/tool-registry";

const resolve = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
const send = vi.fn<typeof fetch>();
let enabled = false;

beforeEach(() => {
  enabled = false;
  resolve.mockClear();
  send.mockReset();
  clearWebSearchCache();
  setPublicQueryConfig(() => ({ publicWebQueryEnabled: enabled }));
  setWebSearchEgressDeps({ resolve, send });
});

afterEach(() => {
  clearWebSearchCache();
  resetWebSearchEgressDeps();
  setPublicQueryConfig(() => ({ publicWebQueryEnabled: false }));
});

describe("optional public query through the tool registry", () => {
  it.each([
    ["weather", "weather in Lisbon"],
    ["plan_trip", "travel from the station to the museum"],
  ])("uses the shared setting for %s queries, including cached results", async (retiredId, query) => {
    const context = { foregroundPublicQuery: true, mode: "work" as const, userQuery: query };
    expect(toolRegistry.getById(retiredId)).toBeUndefined();
    const lookup = toolRegistry.getById("web_search")!;
    await expect(lookup.execute({ query }, context)).rejects.toThrow("E_PUBLIC_QUERY_NOT_PERMITTED");
    expect(resolve).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    enabled = true;
    send.mockResolvedValue(Response.json({ data: { results: [{ title: "Local guide", url: "https://guide.example/info", snippet: "fixture" }] } }));
    const result = JSON.parse(await lookup.execute({ query }, context));
    expect(result).toMatchObject({ success: true, query, results: [{ title: "Local guide", url: "https://guide.example/info" }] });
    expect(send).toHaveBeenCalledOnce();

    enabled = false;
    await expect(lookup.execute({ query }, context)).rejects.toThrow("E_PUBLIC_QUERY_NOT_PERMITTED");
    expect(send).toHaveBeenCalledOnce();
  });
});
