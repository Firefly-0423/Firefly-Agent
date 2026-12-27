import { describe, expect, it } from "vitest";
import { DEFAULT_UI_THEME, UI_THEMES, isDarkUiTheme, normalizeUiTheme } from "./ui-theme";

describe("ui theme", () => {
  it("offers exactly the light and the dark Firefly theme, light first", () => {
    expect([...UI_THEMES]).toEqual(["firefly-white", "firefly-dark"]);
    expect(DEFAULT_UI_THEME).toBe("firefly-white");
  });
  it("accepts both themes and sends anything else to the default", () => {
    expect(normalizeUiTheme("firefly-dark")).toBe("firefly-dark");
    expect(normalizeUiTheme("firefly-white")).toBe("firefly-white");
    expect(normalizeUiTheme("pearl-white")).toBe("firefly-white");
    for (const bad of [undefined, null, "", "dark", "classic", "polished-pink", "FIREFLY-DARK", 1, {}, ["firefly-dark"]]) {
      expect(normalizeUiTheme(bad)).toBe("firefly-white");
    }
  });
  it("identifies the dark theme", () => {
    expect(isDarkUiTheme("firefly-dark")).toBe(true);
    expect(isDarkUiTheme("firefly-white")).toBe(false);
  });
});
