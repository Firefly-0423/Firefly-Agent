import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(resolve(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

function extractBlock(css: string, selectorStart: string): string {
  const idx = css.indexOf(selectorStart);
  if (idx < 0) throw new Error(`Selector not found: ${selectorStart}`);
  const open = css.indexOf("{", idx);
  let depth = 1;
  let pos = open + 1;
  while (pos < css.length && depth > 0) {
    if (css[pos] === "{") depth++;
    else if (css[pos] === "}") depth--;
    pos++;
  }
  return css.slice(open + 1, pos - 1);
}

describe("Unified nav item contract (main sidebar + conversation rows + settings left nav)", () => {
  const tokensCss = read("ui/tokens.css");
  const controlsCss = read("ui/controls.css");
  const sidebarNavCss = read("react/features/chat/components/SidebarNavActions.css");
  const conversationCss = read("react/features/chat/components/ConversationSidebar.css");
  const settingsLayoutCss = read("settings/settings-layout.css");
  const reactHtml = read("react/index.html");
  const settingsHtml = read("settings/index.html");

  it("loads controls.css in both chat and settings windows so shared tokens are live", () => {
    expect(reactHtml).toContain("ui/controls.css");
    expect(settingsHtml).toContain("ui/controls.css");
  });

  it("defines shared nav item tokens and 7-step type scale token in controls.css", () => {
    expect(controlsCss).toMatch(/--ff-nav-item-height:\s*\d+px;/);
    expect(controlsCss).toMatch(/--ff-nav-item-pad-x:\s*\d+px;/);
    expect(controlsCss).toMatch(/--ff-nav-item-gap:\s*\d+px;/);
    expect(controlsCss).toMatch(/--ff-nav-item-radius:\s*\d+px;/);
    expect(controlsCss).toMatch(/--ff-nav-item-icon-size:\s*\d+px;/);
    expect(controlsCss).toContain("--ff-nav-item-font-size: var(--ff-fs-ui);");
    // Ensure --ff-fs-ui is defined in the 7-step scale in tokens.css
    expect(tokensCss).toMatch(/--ff-fs-ui:\s*max\(12px,/);
  });

  it("keeps SidebarNavActions rows on the shared nav item tokens", () => {
    const row = extractBlock(sidebarNavCss, ".ff-sidebar-nav__row {");
    const icon = extractBlock(sidebarNavCss, ".ff-sidebar-nav__icon {");
    expect(row).toContain("height: var(--ff-nav-item-height);");
    expect(row).toContain("gap: var(--ff-nav-item-gap);");
    expect(row).toContain("padding: 0 var(--ff-nav-item-pad-x);");
    expect(row).toContain("border-radius: var(--ff-nav-item-radius);");
    expect(row).toContain("var(--ff-nav-item-font-size)");
    expect(row).not.toMatch(/font(?:-size)?:\s*[^;]*\b\d+px\b/);
    expect(icon).toContain("width: var(--ff-nav-item-icon-size);");
    expect(icon).toContain("height: var(--ff-nav-item-icon-size);");
  });

  it("keeps ConversationSidebar rows and project icons on the shared nav item tokens", () => {
    const item = extractBlock(conversationCss, ".ff-conversation-list .ant-conversations-item {");
    const project = extractBlock(conversationCss, ".ff-conversation-project {");
    const projectSvg = extractBlock(conversationCss, ".ff-conversation-project svg {");
    expect(item).toContain("height: var(--ff-nav-item-height);");
    expect(item).toContain("gap: var(--ff-nav-item-gap);");
    expect(item).toContain("padding: 0 var(--ff-nav-item-pad-x);");
    expect(item).toContain("border-radius: var(--ff-nav-item-radius);");
    expect(item).toContain("var(--ff-nav-item-font-size)");
    expect(item).not.toMatch(/font(?:-size)?:\s*[^;]*\b\d+px\b/);
    expect(project).toContain("gap: var(--ff-nav-item-gap);");
    expect(project).toContain("var(--ff-nav-item-font-size)");
    expect(projectSvg).toContain("height: var(--ff-nav-item-icon-size);");
    expect(projectSvg).toContain("width: var(--ff-nav-item-icon-size);");
  });

  it("keeps settings left nav items on the shared nav item tokens", () => {
    const navItem = extractBlock(settingsLayoutCss, '.nav-item,\n[data-ui-theme="firefly-white"] .nav-item {');
    expect(navItem).toContain("min-height: var(--ff-nav-item-height);");
    expect(navItem).toContain("gap: var(--ff-nav-item-gap);");
    expect(navItem).toContain("padding: 0 var(--ff-nav-item-pad-x);");
    expect(navItem).toContain("border-radius: var(--ff-nav-item-radius);");
    expect(navItem).toContain("var(--ff-nav-item-font-size)");
    expect(navItem).not.toMatch(/font(?:-size)?:\s*[^;]*\b\d+px\b/);
    const iconSvg = extractBlock(settingsLayoutCss, ".nav-item svg.nav-item__icon {");
    expect(iconSvg).toContain("width: var(--ff-nav-item-icon-size);");
    expect(iconSvg).toContain("height: var(--ff-nav-item-icon-size);");
  });
});
