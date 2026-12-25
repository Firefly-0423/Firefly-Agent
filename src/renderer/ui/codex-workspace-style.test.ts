import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

const sources = {
  root: readFileSync(new URL("../react/styles/react-root.css", import.meta.url), "utf8"),
  inspector: readFileSync(new URL("../react/features/chat/components/RightInspector.css", import.meta.url), "utf8"),
  theme: readFileSync(new URL("./theme.css", import.meta.url), "utf8"),
  messages: readFileSync(new URL("../react/features/chat/components/ChatMessageList.css", import.meta.url), "utf8"),
};
function value(file: keyof typeof sources, selector: string, property: string, media?: string): string {
  const dom = new JSDOM(`<style>${sources[file]}</style>`);
  const topLevel = [...dom.window.document.styleSheets[0].cssRules];
  const rules = (media
    ? topLevel.filter(rule => "conditionText" in rule && rule.conditionText === media)
      .flatMap(rule => [...(rule as CSSMediaRule).cssRules])
    : topLevel) as CSSStyleRule[];
  const result = rules.filter(rule => rule.selectorText?.split(",").map(text => text.trim()).includes(selector))
    .map(rule => rule.style.getPropertyValue(property)).filter(Boolean).at(-1) ?? "";
  dom.window.close(); return result;
}
function channels(hex: string) { return [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16)); }

describe("Workbench layout invariants", () => {
  it("defaults to a light ground with dark text and synced accent in both React and shared theme tokens", () => {
    expect(Math.min(...channels(value("root", ":root", "--ff-bg-page")))).toBeGreaterThanOrEqual(220);
    expect(Math.max(...channels(value("root", ":root", "--ff-text")))).toBeLessThanOrEqual(110);
    expect(value("theme", '[data-ui-theme="firefly-white"]', "--rb-pink-500")).toBe(value("root", ":root", "--ff-accent"));
  });
  it("uses shared layout tokens for titlebar, gutter, and workspace header", () => {
    expect(value("root", ":root", "--ff-app-titlebar-height")).toMatch(/^\d+px$/);
    expect(value("root", ":root", "--ff-workspace-gutter")).toMatch(/^\d+px$/);
    expect(value("root", ":root", "--ff-workspace-header-height")).toMatch(/^\d+px$/);
    expect(value("root", ".ff-workspace-header", "height")).toBe("var(--ff-workspace-header-height)");
    expect(value("root", ".ff-page-titlebar", "height")).toBe("var(--ff-app-titlebar-height)");
  });
  it("keeps the titlebar clear when the narrow sidebar floats over the workspace", () => {
    const media = "(max-width: 900px)";
    expect(value("root", ".ff-page-sidebar.is-floating", "top")).toBe("var(--ff-app-titlebar-height)");
    expect(value("root", ".ff-page-sidebar", "position", media)).toBe("absolute");
    expect(value("root", ".ff-page-sidebar", "top", media)).toBe("var(--ff-app-titlebar-height)");
    expect(value("root", ".ff-page-sidebar", "left", media)).toBe("var(--ff-workspace-gutter)");
    expect(value("root", ".ff-page-sidebar.is-floating", "left")).toBe("var(--ff-workspace-gutter)");
  });
  it("centres the empty-state greeting in the free space and docks the composer at the bottom, without changing the composer's component lifetime", () => {
    expect(value("root", ".ff-workspace.is-empty .ff-workspace-composer", "flex")).toBe("0 0 auto");
    expect(value("root", ".ff-workspace.is-empty .ff-workspace-greeting", "flex")).toBe("1 1 auto");
    expect(value("root", ".ff-workspace.is-empty .ff-workspace-greeting", "justify-content")).toBe("center");
    expect(value("root", ".ff-workspace.is-empty .ff-workspace-composer", "margin")).toBe("0px");
    expect(value("root", ".ff-workspace-greeting", "display")).toBe("none");
  });
  it("does not paint an accent box behind a sticker-only user message", () => {
    expect(value("messages", ":root[data-ui-colors] .ff-message--user:has(.ff-message__sticker:only-child) .ant-bubble-content", "background")).toBe("transparent");
  });
  it("draws default user bubbles from the bubble tokens and retains chosen custom accent colors", () => {
    expect(value("messages", ".ff-message--user .ant-bubble-content", "background")).toBe("var(--ff-user-bubble-bg)");
    expect(value("messages", ".ff-message--user .ant-bubble-content", "color")).toBe("var(--ff-user-bubble-fg)");
    expect(value("messages", ":root[data-ui-colors] .ff-message--user .ant-bubble-content", "background")).toBe("var(--ff-accent)");
    expect(value("messages", ":root[data-ui-colors] .ff-message--user .ant-bubble-content", "color")).toBe("var(--rb-text-on-pink)");
  });
});
