// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(resolve(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

describe("Reduced motion support across shared CSS and JS-driven animations", () => {
  it("defines a global prefers-reduced-motion rule in base.css and loads it in every window", () => {
    const baseCss = read("ui/base.css");
    const match = baseCss.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\}/);
    expect(match).not.toBeNull();
    const block = match![0];
    expect(block).toContain("animation-duration: 0.01ms !important;");
    expect(block).toContain("animation-iteration-count: 1 !important;");
    expect(block).toContain("transition-duration: 0.01ms !important;");
    expect(block).toContain("scroll-behavior: auto !important;");

    for (const entry of ["settings/index.html", "react/index.html", "index.html", "sticker-manager/index.html", "sidebar/index.html"]) {
      expect(read(entry)).toContain("ui/base.css");
    }
  });

  it("reads prefers-reduced-motion in JS-driven animations (dock motion, drag/settle, scroll, sidebar fold, presence, theme fade)", () => {
    const inspector = read("react/features/chat/components/ChatPageInspector.tsx");
    expect(inspector).toContain('matchMedia("(prefers-reduced-motion: reduce)")');
    expect(inspector).toContain("moving: visible && !prefersReducedMotion()");
    expect(inspector).toContain("moving: !prefersReducedMotion()");

    const rightInspector = read("react/features/chat/components/RightInspector.tsx");
    // The redesigned tab deck has no JS-driven settle animation. Tab scrolling uses
    // the platform's default behavior, subject to the global reduced-motion CSS rule.
    expect(rightInspector).toContain('scrollIntoView?.({ block: "nearest", inline: "nearest" })');
    expect(rightInspector).not.toContain("requestAnimationFrame");
    expect(rightInspector).not.toMatch(/behavior:\s*["']smooth["']/);

    const overview = read("react/features/chat/components/SessionOverviewPanel.tsx");
    expect(overview).toContain('matchMedia?.("(prefers-reduced-motion: reduce)")');

    const scheduled = read("react/features/chat/components/ScheduledTaskPanel.tsx");
    expect(scheduled).toContain('matchMedia?.("(prefers-reduced-motion: reduce)")');
    expect(scheduled).toContain('behavior: reduced ? "auto" : "smooth"');

    const sidebarFold = read("react/features/chat/components/use-sidebar-fold.ts");
    expect(sidebarFold).toContain('matchMedia("(prefers-reduced-motion: reduce)")');

    const presence = read("react/features/chat/components/use-presence.ts");
    expect(presence).toContain('matchMedia("(prefers-reduced-motion: reduce)")');

    const theme = read("ui/theme.ts");
    expect(theme).toContain('matchMedia("(prefers-reduced-motion: reduce)")');
  });
});
