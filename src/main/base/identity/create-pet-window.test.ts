import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const created: Array<Record<string, unknown>> = [];
const setContentProtection = vi.fn();
const setIgnoreMouseEvents = vi.fn();

vi.mock("electron", () => {
  class BrowserWindow {
    constructor(options: Record<string, unknown>) { created.push(options); }
    loadURL() {}
    loadFile() {}
    setContentProtection(enable: boolean) { setContentProtection(enable); }
    setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }) {
      setIgnoreMouseEvents(ignore, options);
    }
    on() {}
    once() {}
  }
  return {
    app: { getAppPath: () => "app" },
    BrowserWindow,
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
    },
  };
});

import { createPetWindow } from "./create-pet-window";

describe("createPetWindow", () => {
  beforeEach(() => {
    created.length = 0;
    setContentProtection.mockClear();
    setIgnoreMouseEvents.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is not focusable, so clicking the pet leaves the main window (and its embedded browser) focused", () => {
    createPetWindow({ loadGeneralSettings: () => ({}), getCurrentAppIconPath: () => "icon.png", isDev: false });
    expect(created).toHaveLength(1);
    expect(created[0].focusable).toBe(false);
    expect(created[0].skipTaskbar).toBe(true);
  });

  it("excludes the pet window from capture on win32 independently of mouse click-through", () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    createPetWindow({ loadGeneralSettings: () => ({}), getCurrentAppIconPath: () => "icon.png", isDev: true });
    expect(setContentProtection).toHaveBeenCalledTimes(1);
    expect(setContentProtection).toHaveBeenCalledWith(true);
    expect(setIgnoreMouseEvents).not.toHaveBeenCalled();
  });

  it("enables forwarded mouse click-through in production builds", () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    createPetWindow({ loadGeneralSettings: () => ({}), getCurrentAppIconPath: () => "icon.png", isDev: false });
    expect(setIgnoreMouseEvents).toHaveBeenCalledTimes(1);
    expect(setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: true });
    expect(setContentProtection).not.toHaveBeenCalled();
  });
});
