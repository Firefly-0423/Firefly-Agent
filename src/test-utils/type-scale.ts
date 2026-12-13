import fs from "node:fs";
import path from "node:path";

/** The default UI font size (界面字号) the type scale is a ratio of. */
export const DEFAULT_UI_FONT_SIZE = 16;

/** No step goes below this, whatever the UI font size: Chinese text under 12px is hard to read. */
export const MIN_FONT_SIZE = 12;

/** The type scale from tokens.css as token name → ratio of the UI font size (e.g. "--ff-fs-ui" → 0.8125). */
export function typeScaleRatios(): ReadonlyMap<string, number> {
  const tokens = fs.readFileSync(path.resolve("src/renderer/ui/tokens.css"), "utf8");
  const step = /(--ff-fs-[a-z]+):\s*max\(12px, calc\(var\(--ff-ui-font-size, 16px\) \* ([\d.]+)\)\);/g;
  return new Map([...tokens.matchAll(step)].map((match) => [match[1]!, Number(match[2])]));
}

/** The type scale at a UI font size, as token name → size (e.g. "--ff-fs-ui" → "13px" at the default 16px). */
export function typeScale(uiFontSize = DEFAULT_UI_FONT_SIZE): ReadonlyMap<string, string> {
  return new Map([...typeScaleRatios()].map(([name, ratio]) => [name, `${Math.max(MIN_FONT_SIZE, ratio * uiFontSize)}px`]));
}

/** jsdom does not resolve var(): put each type-scale size in place of its token, for tests that read computed sizes. */
export function withTypeScale(css: string, uiFontSize = DEFAULT_UI_FONT_SIZE): string {
  const scale = typeScale(uiFontSize);
  return css.replace(/var\((--ff-fs-[a-z]+)\)/g, (token, name: string) => scale.get(name) ?? token);
}
