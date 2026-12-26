import { it, expect } from "vitest";
import { normalizeUiTheme, isDarkUiTheme } from "../shared/ui-theme";

it("restores supported themes and replaces legacy or absent selections with pearl white", () => {
  const saved = [undefined, "classic", "polished-pink", "unlisted", "pearl-white", "firefly-white", "firefly-dark"];
  expect(saved.map(normalizeUiTheme)).toEqual([
    "firefly-white", "firefly-white", "firefly-white", "firefly-white", "firefly-white", "firefly-white", "firefly-dark",
  ]);
  expect([isDarkUiTheme("firefly-white"), isDarkUiTheme("firefly-dark")]).toEqual([false, true]);
});
