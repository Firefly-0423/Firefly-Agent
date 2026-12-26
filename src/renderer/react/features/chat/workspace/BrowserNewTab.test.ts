// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
vi.mock("../../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import {
  BrowserNewTab,
  BrowserNewTabActivityContext,
  BrowserNewTabToolsContext,
  clearRecentSites,
  recentSites,
  rememberVisitedSite,
  type BrowserNewTabActivity,
  type BrowserNewTabTool,
} from "./BrowserNewTab";

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearRecentSites();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

function render(props: { available?: boolean; onOpen?: (url: string) => void; tools?: BrowserNewTabTool[]; activity?: BrowserNewTabActivity } = {}) {
  const tree = createElement(
    BrowserNewTabToolsContext.Provider,
    { value: props.tools ?? [] },
    createElement(
      BrowserNewTabActivityContext.Provider,
      { value: props.activity ?? {} },
      createElement(BrowserNewTab, { onOpen: props.onOpen ?? (() => {}), available: props.available }),
    ),
  );
  act(() => root.render(tree));
}
const toolButtons = () => Array.from(host.querySelectorAll<HTMLButtonElement>("[data-browser-tool]"));
const recentButtons = () => Array.from(host.querySelectorAll<HTMLButtonElement>("[data-browser-site]"));

describe("browser new-tab hub", () => {
  it("omits hardcoded recommended sites and omits empty sections when no tools or activity exist", () => {
    render();
    expect(host.querySelector("[data-browser-newtab]")).not.toBeNull();
    expect(host.querySelector('[aria-label="browserWorkspace.newTabSites"]')).toBeNull();
    expect(host.querySelector("[data-browser-tool]")).toBeNull();
    expect(host.querySelector('[aria-label="browserWorkspace.newTabRecent"]')).toBeNull();
  });

  it("renders offered workspace tools as Open cards with active indicator and invokes the chosen one", () => {
    const openFiles = vi.fn();
    const openTasks = vi.fn();
    render({
      tools: [
        { id: "files", label: "Files", icon: null, active: true, onSelect: openFiles },
        { id: "tasks", label: "Tasks", icon: null, onSelect: openTasks },
      ],
    });

    const headings = Array.from(host.querySelectorAll("h3")).map(heading => heading.textContent);
    expect(headings).toEqual(["browserWorkspace.newTabOpen"]);
    expect(toolButtons().map(button => button.dataset.browserTool)).toEqual(["files", "tasks"]);
    expect(toolButtons()[0]!.querySelector(".ff-browser-newtab__tool-dot")).not.toBeNull();
    expect(toolButtons()[1]!.querySelector(".ff-browser-newtab__tool-dot")).toBeNull();
    act(() => toolButtons()[1]!.click());
    expect(openTasks).toHaveBeenCalledTimes(1);
    expect(openFiles).not.toHaveBeenCalled();
  });

  it("lists real session subagents, changed files, and runs with count badges and view-all action", () => {
    const openTask = vi.fn();
    const openAll = vi.fn();
    render({
      activity: {
        tasks: Array.from({ length: 5 }, (_, i) => ({
          id: `t${i}`,
          label: `Subagent task ${i}`,
          status: i === 0 ? "running" : "completed",
          onSelect: () => openTask(i),
        })),
        changes: [{ id: "c1", name: "app.ts", path: "src/app.ts", insertions: 10, deletions: 2 }],
        runs: [{ id: "r1", label: "Run 1", meta: "1 file · 2 tools" }],
        onViewAllTasks: openAll,
      },
    });
    const headings = Array.from(host.querySelectorAll("h3")).map(heading => heading.textContent);
    expect(headings).toEqual([
      "browserWorkspace.newTabSubagents",
      "browserWorkspace.newTabChanges",
      "browserWorkspace.newTabRuns",
    ]);
    expect(host.querySelector(".ff-browser-newtab__pulse")).not.toBeNull();
    const more = host.querySelector<HTMLButtonElement>(".ff-browser-newtab__more")!;
    expect(more.textContent).toBe("browserWorkspace.newTabViewAll");
    act(() => more.click());
    expect(openAll).toHaveBeenCalledTimes(1);
  });

  it("lists recently visited https sites newest first and opens a clicked site through onOpen", () => {
    const onOpen = vi.fn();
    rememberVisitedSite("https://news.example/path?q=1");
    rememberVisitedSite("https://docs.example/start");
    expect(recentSites().map(site => site.url)).toEqual(["https://docs.example/", "https://news.example/"]);
    render({ onOpen });
    const headings = Array.from(host.querySelectorAll("h3")).map(heading => heading.textContent);
    expect(headings).toEqual(["browserWorkspace.newTabRecent"]);
    expect(recentButtons().map(tile => tile.dataset.browserSite)).toEqual(["https://docs.example/", "https://news.example/"]);
    act(() => recentButtons()[1]!.click());
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("https://news.example/");
  });

  it("remembers only https origins, moves a repeat visit to the front, and keeps eight sites", () => {
    rememberVisitedSite("http://plain.example/");
    rememberVisitedSite("not a url");
    for (let index = 0; index < 9; index++) rememberVisitedSite(`https://site${index}.example/`);
    rememberVisitedSite("https://site1.example/again");
    const urls = recentSites().map(site => site.url);
    expect(urls).toHaveLength(8);
    expect(urls[0]).toBe("https://site1.example/");
    expect(urls.some(url => url.startsWith("http://"))).toBe(false);
  });

  it("has no footnote and disables interactions while the browser is unavailable", () => {
    render({ available: false });
    expect(host.querySelector("[data-browser-newtab]")!.hasAttribute("data-disabled")).toBe(true);
    expect(host.querySelector(".ff-browser-newtab__hint")).toBeNull();
  });
});

describe("browser new-tab hub styling", () => {
  const css = readFileSync(resolve(__dirname, "./BrowserNewTab.css"), "utf8");
  function declaration(selector: string, property: string): string {
    const dom = new JSDOM(`<style>${css}</style>`);
    const rules = [...dom.window.document.styleSheets[0].cssRules] as CSSStyleRule[];
    const value = rules.filter(rule => rule.selectorText?.split(",").map(part => part.trim()).includes(selector))
      .map(rule => rule.style.getPropertyValue(property)).filter(Boolean).at(-1) ?? "";
    dom.window.close(); return value;
  }
  it("takes its surfaces and text from theme tokens rather than hardcoded hex colours", () => {
    expect(declaration(".ff-browser-newtab", "background")).toBe("var(--ff-bg-workspace, var(--ff-surface))");
    expect(css).not.toMatch(/#[0-9a-f]{3,6}\b/i);
  });
  it("styles Open cards with rounded borderless targets and smooth hover/press transitions", () => {
    expect(declaration(".ff-browser-newtab__tool", "border-radius")).toBe("14px");
    expect(declaration(".ff-browser-newtab__tool:hover", "background")).toBe("var(--ff-bg-hover)");
    expect(declaration(".ff-browser-newtab__tool:active", "transform")).toBe("scale(0.97)");
    expect(declaration(".ff-browser-newtab__tool", "transition")).toContain("150ms");
  });
  it("removes animations and transitions under reduced motion", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(css).toContain("animation: none;");
  });
});
