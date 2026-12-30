import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

const load = (file: string) => readFileSync(resolve(__dirname, file), "utf8");
describe("General settings SRT guide retirement", () => {
  it("does not expose the retired Windows SRT setup row", () => {
    const doc = new JSDOM(load("index.html")).window.document;
    const permissions = doc.querySelector('[data-panel="permissions"]');
    expect(permissions).not.toBeNull();
    expect(permissions?.querySelector('[data-i18n="panel.plugins.file.permFull"]')).not.toBeNull();
    expect(doc.querySelector("#windows-srt-setup-guide")).toBeNull();
    expect(doc.querySelector('[data-i18n^="panel.general.srtSetup."]')).toBeNull();
  });

  it("removes the dedicated locale entries without removing General settings", () => {
    for (const locale of ["en", "zh-CN"]) {
      const general = JSON.parse(load(`i18n/${locale}.json`)).settings.panel.general;
      expect(general.heading).toBeTruthy();
      expect(general).not.toHaveProperty("srtSetup");
    }
  });
});
