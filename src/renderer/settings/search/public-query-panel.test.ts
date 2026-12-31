// @vitest-environment jsdom
import fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const html = fs.readFileSync("src/renderer/settings/index.html", "utf8");
let stored: Record<string, unknown>;
const getGeneral = vi.fn();
const saveGeneral = vi.fn();
const selector = () => document.querySelector<HTMLSelectElement>("#public-web-query")!;
const vision = () => document.querySelector<HTMLInputElement>("#minimax-vision-enabled")!;
async function load() {
  await import("./panel");
  await vi.waitFor(() => expect(selector().disabled).toBe(false));
}
async function choose(value:string) {
  selector().value = value;
  selector().dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(selector().disabled).toBe(false));
}
beforeEach(()=>{
  vi.resetModules();
  document.body.innerHTML=html;
  stored={searchEngine:"minimax",searchMinimaxKey:"configured",searchBochaKey:"configured",weatherEnabled:true,travelEnabled:true};
  getGeneral.mockReset().mockImplementation(async()=>({...stored}));
  saveGeneral.mockReset().mockImplementation(async(patch:Record<string,unknown>)=>{Object.assign(stored,patch);return {...stored};});
  Object.assign(window,{settings:{getGeneral,saveGeneral}});
  vi.spyOn(console,"warn").mockImplementation(()=>{});
});
afterEach(()=>{vi.restoreAllMocks();delete window.settings;});
it("has only two public-query choices, without retired weather, route or provider controls",()=>{
  expect([...selector().options].map(option=>option.value)).toEqual(["off","public"]);
  for (const id of ["weather-source","travel-provider","amap-key","search-bocha-key","search-tavily-key","search-anysearch-key","search-engine"]) {
    expect(document.getElementById(id)).toBeNull();
  }
  expect(vision()).not.toBeNull();
  expect(document.getElementById("search-engine-hint")?.textContent).toContain("已有的拒绝设置仍有效");
});
it("restores an unknown legacy setting as off without any write",async()=>{
  await load();
  expect(selector().value).toBe("off");
  expect(vision().checked).toBe(true);
  expect(saveGeneral).not.toHaveBeenCalled();
});
it("restores a fresh enabled setting and only persists explicit user changes",async()=>{
  stored.publicWebQueryEnabled=true;
  await load();
  expect(selector().value).toBe("public");
  await choose("off");
  expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({publicWebQueryEnabled:false});
  expect(stored.searchEngine).toBe("minimax");
  expect(stored.searchMinimaxKey).toBe("configured");
  await choose("public");
  expect(saveGeneral).toHaveBeenLastCalledWith({publicWebQueryEnabled:true});
  expect(stored.weatherEnabled).toBe(true);
  vi.resetModules(); document.body.innerHTML=html;
  await load(); expect(selector().value).toBe("public");
  expect(saveGeneral).toHaveBeenCalledTimes(2);
});
it("restores the saved value when the setting update rejects",async()=>{
  await load();
  saveGeneral.mockRejectedValueOnce(Error("offline fixture"));
  await choose("public");
  expect(selector().value).toBe("off");
});
it("keeps visual capability separate from webpage query",async()=>{
  stored.publicWebQueryEnabled=true;
  await load();
  vision().checked=false;vision().dispatchEvent(new Event("change"));
  await vi.waitFor(()=>expect(vision().disabled).toBe(false));
  expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({searchEngine:"off"});
  expect(selector().value).toBe("public");
  expect(stored.publicWebQueryEnabled).toBe(true);
  expect(stored.searchMinimaxKey).toBe("configured");
});

it("keeps the selector disabled on a failed initial settings read",async()=>{
  getGeneral.mockRejectedValueOnce(Error("offline fixture"));
  await import("./panel");
  await vi.waitFor(()=>expect(console.warn).toHaveBeenCalled());
  expect(selector().disabled).toBe(true);
  expect(saveGeneral).not.toHaveBeenCalled();
});
