import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

const load = (file: string) => readFileSync(resolve(__dirname, file), "utf8");
describe("Windows SRT setup guide", () => {
  it("offers only a manual HTTPS link to the official pinned release guide in Permissions", () => {
    const doc = new JSDOM(load("index.html")).window.document;
    const links = doc.querySelectorAll('#windows-srt-setup-guide');
    expect(links).toHaveLength(1);
    const link = links[0];
    expect(link.closest('[data-panel="permissions"]')).not.toBeNull();
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/README.md#windows-alpha");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link.hasAttribute("onclick")).toBe(false);
    for (const locale of ["en", "zh-CN"]) {
      const entry = JSON.parse(load(`i18n/${locale}.json`)).settings.panel.general.srtSetup;
      expect(entry.title).toBeTruthy(); expect(entry.desc).toBeTruthy(); expect(entry.link).toBeTruthy();
    }
  });
});
