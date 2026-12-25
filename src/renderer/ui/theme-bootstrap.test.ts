import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";

const ENTRIES = ["settings/index.html", "react/index.html", "index.html", "sticker-manager/index.html", "sidebar/index.html", "toast/index.html"];

describe("Initial window theme before JavaScript starts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("has no entry document for the retired calling window", () => {
    expect(existsSync(new URL("../call/index.html", import.meta.url))).toEqual(false);
  });

  it("defines dark-safe pending ground and hidden body in theme.css", () => {
    const themeCss = readFileSync(new URL("./theme.css", import.meta.url), "utf8");
    // Transparent windows must not get a filled box while the theme is pending.
    expect(themeCss).not.toMatch(/html\[data-ui-theme-pending\][^{]*\{[^}]*background/);
    expect(themeCss).toMatch(/html\[data-ui-theme-pending\]\s+body\s*\{[^}]*visibility:\s*hidden/);
  });

  for (const entry of ENTRIES) {
    it(`starts pending without hardcoded firefly-white and loads the required stylesheet suffix in ${entry}`, () => {
      const markup = readFileSync(new URL(`../${entry}`, import.meta.url), "utf8");
      const document = new JSDOM(markup).window.document;
      expect(document.documentElement.hasAttribute("data-ui-theme-pending")).toBe(true);
      expect(document.documentElement.dataset.uiTheme).toBeUndefined();
      const urls = Array.from(document.querySelectorAll('link[rel="stylesheet"]'), link => link.getAttribute("href")!);
      // The chat and settings windows also load the shared form-control sheet right after the glow layer.
      const expected = entry.startsWith("settings/")
        ? ["../ui/theme.css", "../ui/glow.css", "../ui/controls.css", "./settings-layout.css", "./settings-system.css", "./settings-api.css", "./settings-controls.css"]
        : entry === "react/index.html"
          ? ["ui/theme.css", "ui/glow.css", "ui/controls.css"]
          : entry === "toast/index.html"
            ? ["../ui/theme.css", "../ui/glow.css", "./toast.css"]
            : ["ui/theme.css", "ui/glow.css"];
      const actual = urls.slice(-expected.length).map(url => entry.startsWith("settings/") || entry === "toast/index.html" ? url : url.replace(/^.*ui\//, "ui/"));
      expect(actual).toStrictEqual(expected);
    });
  }

  it("applies saved firefly-dark synchronously before first paint and clears pending", () => {
    const markup = readFileSync(new URL("../react/index.html", import.meta.url), "utf8");
    const dom = new JSDOM(markup, { runScripts: "dangerously", url: "https://localhost/", beforeParse(win) { win.localStorage.setItem("firefly.uiTheme", "firefly-dark"); } });
    expect(dom.window.document.documentElement.dataset.uiTheme).toBe("firefly-dark");
    expect(dom.window.document.documentElement.hasAttribute("data-ui-theme-pending")).toBe(false);
    dom.window.close();
  });

  it("allows only the exact chat theme bootstrap script under the renderer CSP", () => {
    const markup = readFileSync(new URL("../react/index.html", import.meta.url), "utf8");
    const bootstrap = markup.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(bootstrap).toBeDefined();
    const hash = `'sha256-${createHash("sha256").update(bootstrap!.replace(/\r\n?/g, "\n")).digest("base64")}'`;
    const viteConfig = readFileSync(new URL("../../../vite.config.mts", import.meta.url), "utf8");
    const scriptDirective = viteConfig.match(/\["script-src",\s*"([^"]+)"\]/)?.[1];

    expect(scriptDirective).toBe(`'self' ${hash}`);
  });

  it("falls back after a short timeout so a window never stays blank when theme cannot be read", () => {
    vi.useFakeTimers();
    const markup = readFileSync(new URL("../settings/index.html", import.meta.url), "utf8");
    const dom = new JSDOM(markup, {
      runScripts: "dangerously",
      url: "https://localhost/",
      beforeParse(win) {
        Object.defineProperty(win, "localStorage", { get() { throw new Error("blocked"); } });
        win.setTimeout = setTimeout as typeof win.setTimeout;
      },
    });
    expect(dom.window.document.documentElement.hasAttribute("data-ui-theme-pending")).toBe(true);
    vi.advanceTimersByTime(250);
    expect(dom.window.document.documentElement.hasAttribute("data-ui-theme-pending")).toBe(false);
    expect(dom.window.document.documentElement.dataset.uiTheme).toBe("firefly-white");
    dom.window.close();
  });
});
