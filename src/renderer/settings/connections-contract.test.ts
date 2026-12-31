// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
const html = readFileSync("src/renderer/settings/index.html", "utf8");
const page = new DOMParser().parseFromString(html, "text/html");
it("has one public lookup selector, independent vision settings, and no retired weather or routing controls", () => {
  const hub = page.querySelector("#plugins-panel")!;
  expect(hub.querySelectorAll("#amap-key, #travel-amap-key, #weather-source, #travel-provider, #search-engine")).toHaveLength(0);
  expect([...hub.querySelectorAll("#public-web-query option")].map(option=>option.getAttribute("value"))).toEqual(["off","public"]);
  expect(hub.querySelector("#minimax-vision-enabled")).not.toBeNull();
  for (const id of ["plugin-search-enabled","plugin-weather-enabled","plugin-travel-enabled","plugin-playwright-mcp-enabled","plugin-music-enabled"]) {
    expect(hub.querySelector("#"+id),id).toBeNull();
  }
  expect(hub.querySelector("#tun-fake-ip-compat-enabled")).toBeNull();
  expect(page.querySelectorAll("#network-panel #network-settings #tun-fake-ip-compat-enabled")).toHaveLength(1);
  expect(hub.querySelector("#search-minimax-key")).not.toBeNull();
  expect(page.querySelector("#music-panel, #plugin-music-enabled, #music-platform-qq")).toBeNull();
  expect(page.querySelector("#plugin-playwright-mcp-card")).toBeNull();
});
