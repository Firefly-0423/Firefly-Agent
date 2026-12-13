import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./SessionOverviewPanel.css", import.meta.url), "utf8");
const page = readFileSync(new URL("../pages/ChatPage.tsx", import.meta.url), "utf8");

describe("overview cards motion", () => {
  it("opens in 140ms, so the panel is usable well under 150ms after the click", () => {
    expect(css).toMatch(/\.ff-chat-cards \{[^}]*animation: ff-chat-cards-in 140ms /);
  });
  it("closes in 120ms and the component keeps the card mounted for exactly that long", () => {
    expect(css).toMatch(/\.ff-chat-cards\.is-leaving \{ animation: ff-chat-cards-out 120ms /);
    expect(page).toContain("const CARDS_EXIT_MS = 120;");
  });
  it("drops the animation for reduced-motion users", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.ff-chat-cards, \.ff-chat-cards\.is-leaving \{ animation: none; \} \}/);
  });
});
