import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The list sidebar's heading row: Chat's mode switch and the full-page panels' title share height, inset and type, so the heading does not jump when the rail switches pages.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const root = read("../../../styles/react-root.css");
const panel = read("./PanelShell.css");
const mode = read("../../../components/ui/ModeMenu.css");
const rule = (css: string, selector: string) => { const at = css.indexOf(`${selector} {`); expect(at, selector).toBeGreaterThanOrEqual(0); return css.slice(at, css.indexOf("}", at)); };

describe("list sidebar heading row", () => {
  it("defines one height and one inset", () => {
    const rootBlock = rule(root, ":root");
    expect(rootBlock).toContain("--ff-sidebar-head-h: 34px;");
    expect(rootBlock).toContain("--ff-sidebar-head-inset: 12px;");
  });

  it("makes the panel title row and the mode switch the same height with the title text on the same inset", () => {
    expect(rule(panel, ".ff-panel-sidebar__head")).toMatch(/height: var\(--ff-sidebar-head-h\);[^}]*padding: 0 6px 0 var\(--ff-sidebar-head-inset\);/);
    expect(rule(mode, ".ff-mode-menu__trigger")).toMatch(/height: var\(--ff-sidebar-head-h, 34px\);\s*padding: 0 calc\(var\(--ff-sidebar-head-inset, 12px\) - 2px\);/);
  });

  it("sets both titles in the same 16px / 600 type", () => {
    expect(rule(panel, ".ff-panel-sidebar__title")).toContain("font: 600 var(--ff-fs-title)/1");
    expect(rule(mode, ".ff-mode-menu__trigger")).toContain("font: 600 var(--ff-fs-title)/1");
  });

  it("starts the panel body at the same top edge as the conversation header", () => {
    expect(rule(panel, ".ff-page-panelnav")).toContain("margin-top: 0;");
    expect(rule(panel, ".ff-panel-sidebar")).toContain("padding: 0;");
  });
});
