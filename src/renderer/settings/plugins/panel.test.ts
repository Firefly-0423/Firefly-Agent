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
it("does not render or write retired weather and route settings", async () => {
  getGeneral.mockResolvedValue({weatherEnabled:true,weatherSource:"amap",travelEnabled:true,amapKey:"configured",musicEnabled:false});
  await import("./panel"); await Promise.resolve();
  for (const id of ["weather-source","travel-provider","amap-key"]) expect(document.getElementById(id)).toBeNull();
  expect(el("plugin-music-enabled").checked).toBe(false);
  expect(saveGeneral).not.toHaveBeenCalled();
});
it("keeps music enabled by default without a configuration write",async()=>{
  await import("./panel");await Promise.resolve();
  expect(el("plugin-music-enabled").checked).toBe(true);
  expect(saveGeneral).not.toHaveBeenCalled();
});
it("saves only music consent and recovers saved state after a failed update", async () => {
  getGeneral.mockResolvedValue({musicEnabled:true}); saveGeneral.mockRejectedValueOnce(Error("fixture"));
  await import("./panel"); await Promise.resolve();const music=el("plugin-music-enabled");music.checked=false;music.dispatchEvent(new Event("change"));
  await vi.waitFor(()=>expect(music.disabled).toBe(false));expect(music.checked).toBe(true);
  expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({musicEnabled:false});
});
it("persists only music consent when the setting changes", async()=>{
  await import("./panel");await Promise.resolve();
  const music=el("plugin-music-enabled");music.checked=false;music.dispatchEvent(new Event("change"));
  await vi.waitFor(()=>expect(music.disabled).toBe(false));
  expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({musicEnabled:false});
});
it("keeps unconfigured view safe when host or DOM is absent", async () => {
  delete window.settings;document.body.replaceChildren();const {loadConnections}=await import("./panel");
  await expect(loadConnections()).resolves.toBeUndefined();expect(saveGeneral).not.toHaveBeenCalled();
});
