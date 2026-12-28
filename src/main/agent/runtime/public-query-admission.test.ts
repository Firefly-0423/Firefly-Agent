import { describe, expect, it } from "vitest";
import { resolveRunCapabilities } from "./run-capabilities";
import { normalizeGeneralSettings } from "../../platform/settings/settings-facade";

const inventory = [{ id: "web_search" }, { id: "fetch_url" }, { id: "weather" }, { id: "plan_trip" },
  { id: "minimax-web-search-web_search" }, { id: "minimax-web-search-understand_image" }, { id: "ordinary" }];
function offered(mode: "chat" | "work" | "code", publicWebQueryEnabled: boolean, foregroundPublicQuery: boolean, toolModeOverrides = {}, activeSearchBackend = "off" as const) {
  return resolveRunCapabilities({ mode, activeSearchBackend, publicWebQueryEnabled, foregroundPublicQuery, toolModeOverrides,
    toolRegistry: { getEnabledToolsForMode: (_mode, overrides) => inventory.filter(tool => overrides?.[tool.id]?.[mode] !== false) as never },
    skillRegistry: { getEnabledForMode: () => [] },
  }).toolIds;
}
describe("unified public query inventory", () => {
  it.each(["chat", "work", "code"] as const)("admits only generic public lookup in ordinary foreground %s", mode => {
    const ids = offered(mode, true, true);
    expect(ids.has("web_search")).toBe(true);
    expect(ids.has("fetch_url")).toBe(true);
    expect([...ids]).not.toContain("weather");
    expect([...ids]).not.toContain("plan_trip");
    expect([...ids]).not.toContain("minimax-web-search-web_search");
    if (mode === "chat") expect(ids.has("ordinary")).toBe(false);
  });
  it.each(["chat", "work", "code"] as const)("does not advertise the capability when disabled or not foreground in %s", mode => {
    for (const ids of [offered(mode, false, true), offered(mode, true, false)]) {
      expect(ids.has("web_search")).toBe(false);
      expect(ids.has("fetch_url")).toBe(false);
    }
  });
  it("preserves explicit old refusals", () => {
    expect(offered("work", true, true, { web_search: { work: false } }).has("web_search")).toBe(false);
    expect(offered("code", true, true, { fetch_url: { code: false } }).has("fetch_url")).toBe(false);
    expect(offered("work", true, true, { "minimax-web-search-web_search": { work: false } }).has("web_search")).toBe(false);
  });
  it("legacy unknown settings never implicitly enable the replacement", () => {
    expect(normalizeGeneralSettings({ searchEngine: "off" }).publicWebQueryEnabled).toBe(false);
    expect(normalizeGeneralSettings({ searchEngine: "bocha", searchBochaKey: "fixture" }).publicWebQueryEnabled).toBe(false);
    expect(normalizeGeneralSettings({ publicWebQueryEnabled: true }).publicWebQueryEnabled).toBe(true);
  });
});
