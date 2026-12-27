// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
const html = readFileSync("src/renderer/settings/index.html", "utf8");
const page = new DOMParser().parseFromString(html, "text/html");
it("has one shared AMap credential, provider/off controls, and no old tool switches", () => {
  const hub = page.querySelector("#plugins-panel")!;
  expect(hub.querySelectorAll("#amap-key, #travel-amap-key")).toHaveLength(1);
  for (const id of ["weather-source","travel-provider","search-engine"]) {
    expect(hub.querySelector(`#${id} option[value="off"]`), id).not.toBeNull();
  }
  for (const id of ["plugin-search-enabled","plugin-weather-enabled","plugin-travel-enabled","plugin-playwright-mcp-enabled","plugin-music-enabled"]) {
    expect(hub.querySelector("#"+id),id).toBeNull();
  }
  expect(hub.querySelector("#tun-fake-ip-compat-enabled")).not.toBeNull();
  expect(hub.querySelector("#search-minimax-key")).not.toBeNull();
  expect(page.querySelector("#music-panel #plugin-music-enabled")).not.toBeNull();
  expect(page.querySelector("#plugin-playwright-mcp-card")).toBeNull();
});
