import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Shared form controls: one height ladder, one action colour, the same states in the chat window and the settings window.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const controls = read("./controls.css");
const rootCss = read("../react/styles/react-root.css");
const systemCss = read("../settings/settings-system.css");
const composerCss = read("../react/features/chat/components/ChatComposer.css");
const runCss = read("../react/features/chat/components/RunExperience.css");
const glowCss = read("./glow.css");
const providers = read("../react/app/providers/AppProviders.tsx");

const block = (css: string, selector: string) => {
  const from = css.indexOf(`${selector} {`);
  expect(from, `${selector} block`).toBeGreaterThanOrEqual(0);
  return css.slice(from, css.indexOf("\n}", from));
};
const token = (body: string, name: string) => body.match(new RegExp(`${name}:\s*([^;]+);`))?.[1].trim() ?? "";
const luminance = (hex: string) => {
  const channel = (i: number) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
};
const contrast = (a: string, b: string) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

describe("shared controls", () => {
  it.each(["../react/index.html", "../settings/index.html", "../web-demo/index.html"])("is loaded by %s, after the glow layer", (entry) => {
    const html = read(entry);
    expect(html).toContain('href="../ui/controls.css"');
    expect(html.indexOf("../ui/controls.css")).toBeGreaterThan(html.indexOf("../ui/glow.css"));
  });

  it("defines the 28 / 32 / 36 height ladder", () => {
    const root = block(controls, ":root");
    expect([token(root, "--ff-ctl-h-sm"), token(root, "--ff-ctl-h-md"), token(root, "--ff-ctl-h-lg")]).toEqual(["28px", "32px", "36px"]);
  });

  it("settings inputs use the large step and the shared radius; antd uses the same ladder", () => {
    expect(token(block(systemCss, ".settings-shell,\n.ff-modal-overlay"), "--st-ctl-h")).toBe("var(--ff-ctl-h-lg, 36px)");
    expect(providers).toMatch(/controlHeightSM: 28,\s*controlHeight: 32,\s*controlHeightLG: 36/);
  });

  it.each([["light", ":root"], ["dark", ':root[data-ui-theme="firefly-dark"]']])("%s action colour keeps 4.5:1 for its label", (_name, selector) => {
    const body = block(controls, selector);
    const action = token(body, "--ff-action") || token(block(controls, ":root"), "--ff-action");
    const fg = token(body, "--ff-action-fg") || token(block(controls, ":root"), "--ff-action-fg");
    expect(contrast(action, fg)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the chat window's primary background equal to the action colour in both themes", () => {
    expect(token(block(rootCss, ":root"), "--ff-primary-bg")).toBe(token(block(controls, ":root"), "--ff-action"));
    expect(token(block(rootCss, ':root[data-ui-theme="firefly-dark"]'), "--ff-primary-bg")).toBe(token(block(controls, ':root[data-ui-theme="firefly-dark"]'), "--ff-action"));
    expect(providers).toContain('"firefly-white": { colorPrimary: "#0c8570"');
  });

  it("paints the send button and the approval button with the same action colour in the light theme", () => {
    expect(composerCss).toMatch(/\.ff-composer \.ant-sender-actions-btn \{\s*background: var\(--ff-action\);\s*color: var\(--ff-action-fg\);/);
    expect(glowCss).toContain(".ff-composer .ant-sender-actions-btn:not(:disabled) { background: var(--ff-action); color: var(--ff-action-fg); }");
    expect(runCss).toContain(".ff-interaction-panel__actions button.is-primary { border-color: var(--ff-action); background: var(--ff-action); color: var(--ff-action-fg); }");
  });

  it.each([
    ["hover", /\.ff-input[^{]*:hover:not\(:disabled\)/],
    ["focus ring", /:focus-visible \{ outline: none; border-color: var\(--ff-ctl-focus-border\); box-shadow: var\(--ff-ctl-focus-ring\)/],
    ["disabled", /:disabled \{ opacity: var\(--ff-ctl-disabled-opacity\)/],
    ["error", /\[aria-invalid="true"\], \.is-invalid\)/],
  ])("gives inputs a %s state", (_state, pattern) => {
    expect(controls).toMatch(pattern);
  });

  it("defines shared button sizes, variants, and states in controls.css", () => {
    expect(controls).toMatch(/\.ff-btn\s*\{[^}]*min-height:\s*var\(--ff-ctl-h-md\);[^}]*border-radius:\s*var\(--ff-ctl-radius\)/);
    expect(controls).toMatch(/\.ff-btn--sm\s*\{[^}]*min-height:\s*var\(--ff-ctl-h-sm\)/);
    expect(controls).toMatch(/\.ff-btn--lg\s*\{[^}]*min-height:\s*var\(--ff-ctl-h-lg\)/);
    for (const variant of [".ff-btn--primary", ".ff-btn--ghost", ".ff-btn--danger"]) {
      expect(controls).toContain(variant);
    }
    for (const state of [":hover:not(:disabled)", ":active:not(:disabled)", ":focus-visible", ":disabled", '[aria-disabled="true"]']) {
      expect(controls).toContain(`.ff-btn${state}`);
    }
  });

  it.each([
    ["PluginModePanel", "../react/features/chat/components/PluginModePanel.tsx", "ff-btn ff-btn--sm"],
    ["FileTreePanel", "../react/features/chat/components/FileTreePanel.tsx", "ff-btn ff-btn--primary"],
    ["ChatPageInspector", "../react/features/chat/components/ChatPageInspector.tsx", "ff-btn ff-btn--secondary"],
    ["CreateProjectDialog", "../react/features/chat/components/CreateProjectDialog.tsx", "ff-btn ff-btn--primary"],
    ["SidebarGroupsDialog", "../react/features/chat/components/SidebarGroupsDialog.tsx", "ff-btn ff-btn--danger"],
  ])("migrates %s buttons to the shared ff-btn classes", (_name, file, expectedClass) => {
    expect(read(file)).toContain(expectedClass);
  });

  it("keeps field text WCAG AA (4.5:1) against field background in light and dark themes", () => {
    const themeCss = read("./theme.css");
    for (const selector of ['[data-ui-theme="firefly-white"]', '[data-ui-theme="firefly-dark"]']) {
      const body = block(themeCss, selector);
      const fg = token(body, "--rb-input-text");
      const bg = token(body, "--rb-input-bg");
      expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("styles antd fields and migrated native fields with shared tokens", () => {
    expect(controls).toContain(".ant-input");
    expect(controls).toContain(".ant-select:not(.ant-select-customize-input) .ant-select-selector");
    expect(read("../react/features/chat/components/ScheduledTaskEditor.tsx")).toContain('className="ff-input"');
    expect(read("../react/features/chat/components/ScheduledTaskEditor.tsx")).toContain('className="ff-textarea"');
    expect(read("../react/features/chat/components/ScheduledTaskEditor.tsx")).toContain('className="ff-select-native"');
    expect(read("../react/features/chat/components/PluginModePanel.tsx")).toContain("ff-input ff-input--sm");
    expect(read("../react/features/chat/components/SidebarGroupsDialog.tsx")).toContain("ff-input ff-input--sm");
  });

  it("defines shared menu/popover surface tokens and applies them across menus and antd overrides", () => {
    const root = block(controls, ":root");
    expect(token(root, "--ff-menu-radius")).toBe("14px");
    expect(token(root, "--ff-menu-pad")).toBe("6px");
    expect(token(root, "--ff-menu-item-h")).toBe("var(--ff-ctl-h-md)");
    expect(rootCss).toContain("var(--ff-menu-radius");
    expect(rootCss).toContain(".ant-dropdown-menu-item-divider");
    expect(rootCss).toContain(".ant-dropdown-menu-item-danger");
    for (const file of [
      "../react/features/chat/components/SidebarLayoutControls.css",
      "../react/features/chat/components/OpenWorkspaceMenu.css",
      "../react/features/chat/components/ModelEffortControl.css",
      "../react/features/chat/components/SlashCommandMenu.css",
      "../react/features/chat/components/ConversationSidebar.css",
      "../settings/settings-controls.css",
    ]) {
      expect(read(file)).toContain("var(--ff-menu-radius");
    }
  });

  it("unifies tabs and segmented controls on the large height step and shared radii", () => {
    expect(controls).toMatch(/\.ff-segmented\s*\{[^}]*height:\s*var\(--ff-ctl-h-lg\);[^}]*border-radius:\s*var\(--ff-ctl-radius\)/);
    expect(controls).toMatch(/\.ff-segmented > button\s*\{[^}]*border-radius:\s*var\(--ff-ctl-radius-sm\)/);
    expect(controls).toMatch(/\.ff-tabs > button\s*\{[^}]*height:\s*var\(--ff-ctl-h-lg\)/);
    expect(read("../settings/settings-api.css")).toMatch(/#api-form \.provider-tabs\s*\{[^}]*height:\s*var\(--ff-ctl-h-lg/);
    expect(read("../settings/settings-controls.css")).toMatch(/\.appearance-seg\s*\{[^}]*border-radius:\s*var\(--ff-ctl-radius/);
    expect(read("../react/features/chat/components/ExternalSkillsPanel.tsx")).toContain("external-skills__sources ff-segmented");
  });

  it("keeps shared settings switches aligned with antd and does not revive the retired tool panel", () => {
    const root = block(controls, ":root");
    expect([token(root, "--ff-switch-w"), token(root, "--ff-switch-h"), token(root, "--ff-switch-thumb"), token(root, "--ff-switch-pad")]).toEqual(["44px", "24px", "18px", "3px"]);
    expect(providers).toContain("Switch: { trackHeight: 24, trackMinWidth: 44, handleSize: 18 }");
    expect(existsSync(new URL("../react/features/chat/components/ToolModePanel.tsx", import.meta.url))).toBe(false);
    expect(systemCss).toContain("var(--ff-switch-w, 44px)");
  });
});
