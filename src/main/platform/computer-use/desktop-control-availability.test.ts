import { describe, it, expect, vi } from "vitest";
import { availableDesktopControlModes } from "./desktop-control-availability";

describe("desktop control admission shared by Settings and the tool", () => {
  const environment = () => ({ platform: "win32", arch: "x64", packaged: false,
    development: true, registered: true, hasInputHelper: vi.fn(() => true), hasBackgroundDriver: vi.fn(() => true) });

  it.each([{platform: "linux"}, {packaged: true}, {development: false}, {registered: false}])(
    "does not probe binaries in an unsupported environment %o", changes => {
      const state = { ...environment(), ...changes };
      expect(availableDesktopControlModes(state)).toEqual([]);
      expect(state.hasInputHelper).not.toHaveBeenCalled();
    },
  );

  it("requires the native helper for both modes and the separate supervised driver for background", () => {
    const state = environment();
    state.hasInputHelper.mockReturnValueOnce(false);
    expect(availableDesktopControlModes(state)).toEqual([]);
    expect(state.hasBackgroundDriver).not.toHaveBeenCalled();
    state.hasBackgroundDriver.mockReturnValueOnce(false);
    expect(availableDesktopControlModes(state)).toEqual(["foreground"]);
    expect(availableDesktopControlModes(state)).toEqual(["foreground", "background"]);
  });
});
