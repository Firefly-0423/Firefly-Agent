import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_UI_COLORS, normalizeUiColors, uiColorContrast, uiColorTokens } from "./ui-colors";
it("keeps existing appearance until custom colors are explicitly enabled", () => {
  expect(normalizeUiColors(undefined)).toEqual(DEFAULT_UI_COLORS);
  expect(uiColorTokens(normalizeUiColors(undefined))).toEqual({});
});
it("accepts normalized hex colors and rejects CSS expressions", () => {
  expect(normalizeUiColors({ enabled: true, accent: "#AABBCC", background: "url(x)", foreground: "red;display:none" })).toEqual({ ...DEFAULT_UI_COLORS, enabled: true, accent: "#aabbcc" });
});
it("maps custom colors to shared legacy and React tokens", () => {
  const tokens = uiColorTokens({ enabled: true, accent: "#123456", background: "#222222", foreground: "#eeeeee" });
  expect(tokens["--ff-accent"]).toBe("#123456");
  expect(tokens["--rb-pink-500"]).toBe("#123456");
  expect(tokens["--ff-bg-workspace"]).toBe("#222222");
  expect(tokens["--rb-text-default"]).toBe("#eeeeee");
});
it("maps every surface layer the stylesheet defines, so no layer keeps its default colour under custom colours", () => {
  const css = readFileSync(resolve(__dirname, "../renderer/react/styles/react-root.css"), "utf8");
  const layers = [...new Set(css.match(/--ff-layer-[a-z]+(?=:)/g))].sort();
  expect(layers).toStrictEqual(["--ff-layer-float", "--ff-layer-frame", "--ff-layer-line", "--ff-layer-main", "--ff-layer-raised", "--ff-layer-side"]);
  const tokens = uiColorTokens({ enabled: true, accent: "#22c55e", background: "#1e1e1e", foreground: "#f0f0f0" });
  expect(layers.filter((name) => !tokens[name])).toStrictEqual([]);
  expect(tokens["--ff-layer-float"]).toBe("#1e1e1e");
});

it.each([
  { name: "dark accent with white text", accent: "#000080", background: "#1e1e1e", foreground: "#f0f0f0" },
  { name: "light accent with black text", accent: "#a7f3d0", background: "#ffffff", foreground: "#111111" },
])("derives hover and pressed colours from a custom $name that keep at least the base contrast", ({ accent, background, foreground }) => {
  const tokens = uiColorTokens({ enabled: true, accent, background, foreground });
  const contrast = (a: string, b: string) => uiColorContrast({ enabled: true, accent: "#123456", background: a, foreground: b });
  const base = contrast(tokens["--ff-action"], tokens["--ff-action-fg"]);
  expect(tokens["--ff-action-hover"]).not.toBe(tokens["--ff-action"]);
  expect(contrast(tokens["--ff-action-hover"], tokens["--ff-action-fg"])).toBeGreaterThanOrEqual(base);
  expect(contrast(tokens["--ff-action-active"], tokens["--ff-action-fg"])).toBeGreaterThanOrEqual(base);
  // The shared Button reads the primary tokens; they must follow the same derived states.
  expect([tokens["--ff-primary-bg"], tokens["--ff-primary-bg-hover"], tokens["--ff-primary-bg-active"]])
    .toStrictEqual([tokens["--ff-action"], tokens["--ff-action-hover"], tokens["--ff-action-active"]]);
});

it("derives the frame and list-sidebar layers from the custom colours so they stay a step apart from the main surface", () => {
  const tokens = uiColorTokens({ enabled: true, accent: "#123456", background: "#222222", foreground: "#eeeeee" });
  expect(tokens["--ff-layer-frame"]).toBe(tokens["--ff-bg-page"]);
  expect(tokens["--ff-layer-side"]).toBe("#262626");
  expect(tokens["--ff-layer-line"]).toBe(tokens["--ff-border"]);
  expect(tokens["--ff-layer-side"]).not.toBe(tokens["--ff-bg-workspace"]);
});
