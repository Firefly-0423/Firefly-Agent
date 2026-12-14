// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const getGeneral = vi.fn(), saveGeneral = vi.fn();
const el = (id: string) => document.getElementById(id) as HTMLInputElement;
beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); getGeneral.mockReset().mockResolvedValue({}); saveGeneral.mockReset().mockResolvedValue(undefined); Object.assign(window, { settings: { getGeneral, saveGeneral } }); document.body.innerHTML = ["weather", "travel", "music", "playwright-mcp"].map(f => `<input type="checkbox" id="plugin-${f}-enabled">`).join("") + '<div id="plugin-weather-config"></div><div id="plugin-travel-config"></div><div id="amap-fields"></div><select id="weather-source"><option value="open-meteo">open</option><option value="amap">amap</option></select><input id="amap-key"><input id="travel-amap-key">'; vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); delete (window as any).settings; });
it("defaults weather/travel/browser off, music on, source to open-meteo", async () => { await import("./panel"); await Promise.resolve(); expect(el("plugin-music-enabled").checked).toBe(true); expect(el("plugin-playwright-mcp-enabled").checked).toBe(false); expect(el("weather-source").value).toBe("open-meteo"); expect(el("plugin-weather-config").style.display).toBe("none"); expect(el("plugin-travel-config").style.display).toBe("none"); expect(el("amap-fields").style.display).toBe("none"); });
it("loads shared key and all enabled flags", async () => { getGeneral.mockResolvedValue({ weatherEnabled: true, weatherSource: "amap", travelEnabled: true, amapKey: "key", musicEnabled: false, playwrightMcpEnabled: true }); await import("./panel"); await Promise.resolve(); expect(el("plugin-weather-config").style.display).toBe("block"); expect(el("plugin-travel-config").style.display).toBe("block"); expect(el("amap-fields").style.display).toBe("block"); expect(el("amap-key").value).toBe(""); expect(el("travel-amap-key").value).toBe(""); expect(el("amap-key").dataset.credentialConfigured).toBe("true"); expect(el("travel-amap-key").dataset.credentialConfigured).toBe("true"); expect(el("plugin-music-enabled").checked).toBe(false); expect(el("plugin-playwright-mcp-enabled").checked).toBe(true); });
it.each([["plugin-weather-enabled", "weatherEnabled"], ["plugin-travel-enabled", "travelEnabled"], ["plugin-music-enabled", "musicEnabled"], ["plugin-playwright-mcp-enabled", "playwrightMcpEnabled"]])("saves %s immediately", async (id, field) => { await import("./panel"); await Promise.resolve(); el(id).checked = true; el(id).dispatchEvent(new Event("change")); expect(saveGeneral).toHaveBeenCalledWith({ [field]: true }); });
it("switches source visibility and persists the selected source", async () => { await import("./panel"); await Promise.resolve(); el("weather-source").value = "amap"; el("weather-source").dispatchEvent(new Event("change")); expect(el("amap-fields").style.display).toBe("block"); expect(saveGeneral).toHaveBeenCalledWith({ weatherSource: "amap" }); });
it.each(["amap-key", "travel-amap-key"])("trims the finished edit in %s before writing it", async id => { await import("./panel"); el(id).value = " complete-fixture "; el(id).dispatchEvent(new Event("change")); await Promise.resolve(); expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({ amapKey: "complete-fixture" }); });
it("normalizes unknown sources and contains read/write failures", async () => {
  getGeneral.mockResolvedValue({ weatherSource: "unknown" }); const api = await import("./panel"); await api.loadWeatherConfig(); expect(el("weather-source").value).toBe("open-meteo"); getGeneral.mockRejectedValue(Error("read")); await Promise.all([api.loadWeatherConfig(), api.loadTravelConfig(), api.loadBuiltinMcpToggles()]); saveGeneral.mockRejectedValue(Error("write")); await Promise.all([api.saveWeatherField("a", 1), api.saveTravelField("a", 1), api.saveBuiltinMcpField("a", 1)]); delete (window as any).settings; await Promise.all([api.saveWeatherField("a", 1), api.saveTravelField("a", 1), api.saveBuiltinMcpField("a", 1)]);
});
it("supports an absent bridge and optional DOM", async () => { delete (window as any).settings; document.body.innerHTML = ""; const api = await import("./panel"); await Promise.all([api.loadWeatherConfig(), api.loadTravelConfig(), api.loadBuiltinMcpToggles()]); expect(saveGeneral).not.toHaveBeenCalled(); });

it("commits a completed key edit once and refreshes both shared controls without repopulating the value", async () => {
  await import("./panel");
  await Promise.resolve();
  const first = el("amap-key"), other = el("travel-amap-key");
  first.value = "temporary-prefix"; first.dispatchEvent(new Event("input"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(saveGeneral).not.toHaveBeenCalled();
  first.value = "complete-fixture";
  first.dispatchEvent(new Event("change")); first.dispatchEvent(new Event("blur"));
  await Promise.resolve(); await Promise.resolve();
  expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({ amapKey: "complete-fixture" });
  expect(first.value).toBe(""); expect(other.value).toBe("");
  expect(first.dataset.credentialConfigured).toBe("true");
  expect(other.dataset.credentialConfigured).toBe("true");
});
