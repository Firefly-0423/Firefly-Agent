import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The settings window's shared structure: one title scale, a thin hover-only nav scrollbar, a clearly disabled custom-colour block.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const system = read("./settings-system.css");
const layout = read("./settings-layout.css");
const allCss = ["./settings.css", "./settings-system.css", "./settings-layout.css", "./settings-controls.css", "./settings-api.css"].map(read).join("\n");
const rule = (css: string, selector: string) => {
  const at = css.lastIndexOf(`${selector} {`);
  expect(at, `${selector} rule`).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf("}", at));
};

describe("settings navigation scrollbar", () => {
  it("is thin with a transparent track and thumb until the pointer is over the list", () => {
    expect(rule(system, ".settings-shell .settings-nav__list")).toMatch(/scrollbar-width: thin;\s*scrollbar-color: transparent transparent;/);
    expect(rule(system, ".settings-shell .settings-nav__list:is(:hover, :focus-within)")).toContain("scrollbar-color: var(--rb-scroll-thumb) transparent;");
  });

  it("does not bring back the always-visible webkit thumb or its arrow buttons", () => {
    expect(layout).not.toMatch(/settings-nav__list::-webkit-scrollbar-thumb/);
  });
});

describe("settings page structure", () => {
  it("gives every section heading (outside cards) one type style and every card heading another", () => {
    const section = rule(system, ".settings-shell :is(.settings-group-title, .appearance-section__heading h2, .appearance-section > h2, .appearance-code__title)");
    expect(section).toContain("font: 600 var(--ff-fs-title)/1.4");
    const card = rule(system, ".settings-shell :is(.agent-setting-card, .channels-card__header, .plugin-panel-card__header) h2");
    expect(card).toContain("font: 600 var(--ff-fs-body)/1.4");
  });

  it("keeps every page in one centred column", () => {
    expect(rule(system, ".settings-shell .settings-panel,\n.settings-shell #api-form")).toMatch(/max-width: var\(--st-content-width\);\s*margin-inline: auto;/);
    expect(rule(system, ".settings-shell")).toContain("--st-content-width: 840px;");
  });

  it("uses only the 400 / 500 / 600 font weights", () => {
    const odd = [...allCss.matchAll(/font(?:-weight)?:\s*(?:[a-z-]+\s+)?(\d{3})\b/g)].map(match => match[1]).filter(weight => !["400", "500", "600"].includes(weight));
    expect(odd).toEqual([]);
  });
});

describe("appearance → custom colours switched off", () => {
  it("dims the label, dashes the pill and greys the fill of each colour row, and dims the reset button", () => {
    expect(rule(system, "#appearance-form .ui-color-pill:has(:disabled)")).toMatch(/border-style: dashed;[^}]*background: var\(--rb-hover-light\);[^}]*opacity: var\(--ff-ctl-disabled-opacity, \.5\);[^}]*cursor: not-allowed;/);
    expect(rule(system, "#appearance-form .ui-color-row:has(.ui-color-hex:disabled) > div:first-child")).toContain("opacity: var(--ff-ctl-disabled-opacity, .5);");
    expect(rule(system, "#appearance-form .ui-color-reset-row #ui-colors-reset:disabled")).toContain("cursor: not-allowed;");
  });
});
