// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
const html = readFileSync("src/renderer/settings/index.html","utf8");
const getGeneral = vi.fn(), saveGeneral = vi.fn();
const el = (id:string) => document.getElementById(id) as HTMLInputElement;
beforeEach(() => {
  vi.resetModules(); getGeneral.mockReset().mockResolvedValue({}); saveGeneral.mockReset().mockResolvedValue({});
  Object.assign(window,{settings:{getGeneral,saveGeneral}}); document.body.innerHTML=html;
});
afterEach(()=>{vi.restoreAllMocks(); delete window.settings; document.body.replaceChildren();});
it("keeps weather and routing disconnected with no configuration and doesn't silently write", async () => {
  await import("./panel"); await Promise.resolve();
  expect(el("weather-source").value).toBe("off"); expect(el("travel-provider").value).toBe("off");
  expect(el("plugin-music-enabled").checked).toBe(true); expect(saveGeneral).not.toHaveBeenCalled();
});
it("displays existing independent preferences without repopulating the credential", async () => {
  getGeneral.mockResolvedValue({weatherEnabled:false,weatherSource:"amap",travelEnabled:true,musicEnabled:false,amapKey:"configured"});
  await import("./panel"); await Promise.resolve(); expect(el("weather-source").value).toBe("off");
  expect(el("travel-provider").value).toBe("amap"); expect(el("plugin-music-enabled").checked).toBe(false);
  expect(el("amap-key").value).toBe(""); expect(el("amap-key").dataset.credentialConfigured).toBe("true");
  expect(saveGeneral).not.toHaveBeenCalled();
});
it.each([["weather-source","amap",{weatherEnabled:true,weatherSource:"amap"}],["weather-source","off",{weatherEnabled:false}],
  ["weather-source","open-meteo",{weatherEnabled:true,weatherSource:"open-meteo"}],["travel-provider","amap",{travelEnabled:true}],
  ["travel-provider","off",{travelEnabled:false}]] as const)("saves just the changed service %s → %s", async (id,value,patch) => {
  await import("./panel"); await Promise.resolve(); el(id).value=value; el(id).dispatchEvent(new Event("change"));
  expect(saveGeneral).toHaveBeenCalledExactlyOnceWith(patch);
});
it("saves only music consent and recovers saved state after a failed update", async () => {
  getGeneral.mockResolvedValue({musicEnabled:true}); saveGeneral.mockRejectedValueOnce(Error("fixture"));
  await import("./panel"); await Promise.resolve();const music=el("plugin-music-enabled");music.checked=false;music.dispatchEvent(new Event("change"));
  await vi.waitFor(()=>expect(music.disabled).toBe(false));expect(music.checked).toBe(true);
  expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({musicEnabled:false});
});
it("saves the single completed credential edit once, never while typing, and clears the input", async () => {
  await import("./panel");await Promise.resolve();const input=el("amap-key");
  input.value="fixture-prefix";input.dispatchEvent(new Event("input"));expect(saveGeneral).not.toHaveBeenCalled();
  input.value=" complete-fixture ";input.dispatchEvent(new Event("change"));input.dispatchEvent(new Event("blur"));
  await vi.waitFor(()=>expect(input.value).toBe(""));expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({amapKey:"complete-fixture"});
  expect(input.dataset.credentialConfigured).toBe("true");
});
it("keeps unconfigured view safe when host or DOM is absent", async () => {
  delete window.settings;document.body.replaceChildren();const {loadConnections}=await import("./panel");
  await expect(loadConnections()).resolves.toBeUndefined();expect(saveGeneral).not.toHaveBeenCalled();
});
