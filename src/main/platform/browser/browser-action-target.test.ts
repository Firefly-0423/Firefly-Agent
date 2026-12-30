import { describe, expect, it } from "vitest";
import { browserMarkerBounds, parseBrowserVisualTarget } from "./browser-action-target";
describe("Main-only transient action marker geometry", () => {
  const raw = { x: 100, y: 100, width: 40, height: 40, viewportWidth: 600, viewportHeight: 400 };
  it("copies only finite clipped geometry, never content or a selector", () => {
    expect(parseBrowserVisualTarget({ ...raw, text: "secret", ref: "1" })).toEqual(raw);
    for (const invalid of [{ x: NaN }, { viewportWidth: Infinity }, { width: 0 }, { x: -1 }, { x: 590 }]) {
      expect(parseBrowserVisualTarget({ ...raw, ...invalid })).toBeUndefined();
    }
  });
  it("maps verified CSS coordinates to DIPs without moving the system pointer", () => {
    expect(browserMarkerBounds(raw, { x: 50, y: 20, width: 750, height: 500 }, { x: 300, y: 400 }, 1.25,
      { width: 88, height: 44 }, { x: 5, y: 5 })).toEqual({ x: 495, y: 565, width: 88, height: 44 });
  });
  it("never invents coordinates by clamping a partially fitting marker or mismatched viewport", () => {
    const view = { x: 50, y: 20, width: 600, height: 400 }, host = { x: 300, y: 400 };
    const size = { width: 88, height: 44 }, hotspot = {x: 5, y: 5};
    expect(browserMarkerBounds({ ...raw, viewportWidth: 100 }, view, host, 1, size, hotspot)).toBeUndefined();
    expect(browserMarkerBounds({ ...raw, x: 560 }, view, host, 1, size, hotspot)).toBeUndefined();
  });
});
