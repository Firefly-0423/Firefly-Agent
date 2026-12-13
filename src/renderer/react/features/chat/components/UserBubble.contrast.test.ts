import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = readFileSync(new URL("../../../styles/react-root.css", import.meta.url), "utf8");
const messages = readFileSync(new URL("./ChatMessageList.css", import.meta.url), "utf8");

/** The declarations of the first rule whose selector is exactly `selector`. */
function declarations(selector: string): Map<string, string> {
  const start = root.indexOf(`${selector} {`);
  expect(start, `rule ${selector}`).toBeGreaterThanOrEqual(0);
  const body = root.slice(start, root.indexOf("\n}", start));
  return new Map([...body.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map((match) => [match[1], match[2].trim()]));
}

function resolve(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (!value) throw new Error(`${name} is not defined`);
  const reference = value.match(/^var\((--[\w-]+)\)$/);
  return reference ? resolve(values, reference[1]) : value;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("user message bubble colours", () => {
  const themes: Array<[string, string]> = [["light", ":root"], ["dark", ':root[data-ui-theme="firefly-dark"]']];

  it.each(themes)("pairs the %s theme's background and text at WCAG AA (4.5:1) or better", (_name, selector) => {
    const values = declarations(selector);
    const background = resolve(values, "--ff-user-bubble-bg");
    const text = resolve(values, "--ff-user-bubble-fg");
    expect(background).toMatch(/^#[0-9a-f]{6}$/i);
    expect(contrast(background, text)).toBeGreaterThanOrEqual(4.5);
  });

  it("is a green tint in the light theme and the accent in the dark theme", () => {
    const light = resolve(declarations(":root"), "--ff-user-bubble-bg");
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(light.slice(at, at + 2), 16));
    expect(g).toBeGreaterThan(r);
    expect(g).toBeGreaterThan(b);
    const dark = declarations(':root[data-ui-theme="firefly-dark"]');
    expect(dark.get("--ff-user-bubble-bg")).toBe("var(--ff-accent)");
  });

  it("draws the bubble from those tokens in both themes", () => {
    expect(messages).toMatch(/\.ff-message--user \.ant-bubble-content \{[^}]*color: var\(--ff-user-bubble-fg\);[^}]*background: var\(--ff-user-bubble-bg\);/);
  });
});
