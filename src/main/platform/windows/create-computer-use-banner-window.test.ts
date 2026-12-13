import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, Rectangle } from "electron";
import { clearComputerUseBannerPath, positionComputerUseBannerWindow } from "./create-computer-use-banner-window";
import { setComputerUseBannerWindow } from "./window-state";

const { toScreen } = vi.hoisted(() => ({ toScreen: vi.fn() }));
vi.mock("electron", () => ({ screen: { dipToScreenRect: toScreen }, BrowserWindow: class {}, app: {} }));
vi.mock("../../base/identity/env", () => ({ isDev: false }));

const area = { x: -1536, y: -120, width: 1536, height: 824 };
const display = { left: -1920, top: -150, width: 1920, height: 1080 };
const top = { x: -992, y: -108, width: 448, height: 64 };

function fixture(bounds: Rectangle = top) {
  const win = {
    isDestroyed: () => false,
    isVisible: () => true,
    getBounds: () => bounds,
    setBounds: vi.fn((next: Rectangle) => { bounds = next; }),
    setIgnoreMouseEvents: vi.fn(),
    hide: vi.fn(),
  };
  setComputerUseBannerWindow(win as unknown as BrowserWindow);
  return win;
}

describe("foreground stop control and global pointer input", () => {
  beforeEach(() => {
    toScreen.mockImplementation((_: unknown, r: Rectangle) => ({
      x: Math.round(r.x * 1.25), y: Math.round(r.y * 1.25),
      width: Math.round(r.width * 1.25), height: Math.round(r.height * 1.25),
    }));
  });
  afterEach(() => { setComputerUseBannerWindow(null); vi.resetAllMocks(); });

  it.each([
    { kind: "click", x: 1190, y: 48 },
    { kind: "wheel", x: 920, y: 63, delta: -600 },
    { kind: "move", x: 687, y: 19 },
    { kind: "drag", x: 10, y: 50, toX: 1780, toY: 50 },
    { kind: "drag", x: 960, y: 1079, toX: 960, toY: 0 },
    { kind: "drag", x: 960, y: 50, toX: 960, toY: 300 },
    { kind: "drag", x: 960, y: 300, toX: 960, toY: 50 },
  ] as const)("blocks automated $kind over Stop without moving or disabling it on a negative 125% display", action => {
    const win = fixture();
    expect(clearComputerUseBannerPath(display, action, area)).toBe(false);
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.getBounds()).toEqual(top);
    expect(win.hide).not.toHaveBeenCalled();
    expect(win.setIgnoreMouseEvents).not.toHaveBeenCalled();
  });

  it("does not move the banner for keyboard input or clear pointer paths", () => {
    const win = fixture();
    expect(clearComputerUseBannerPath(display, { kind: "key", key: "enter" }, area)).toBe(true);
    expect(clearComputerUseBannerPath(display, { kind: "type", text: "流萤" }, area)).toBe(true);
    expect(clearComputerUseBannerPath(display, { kind: "drag", x: 0, y: 10, toX: 1800, toY: 1000 }, area)).toBe(true);
    expect(clearComputerUseBannerPath(display, { kind: "click", x: 1390, y: 50 }, area)).toBe(true);
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it("re-centers a previously displaced visible Stop at the top and stays there on subsequent status refreshes", () => {
    const win = fixture({ ...top, y: 628 });
    const browser = win as unknown as BrowserWindow;
    positionComputerUseBannerWindow(browser, false, area);
    expect(win.getBounds()).toEqual(top);
    expect(clearComputerUseBannerPath(display, { kind: "click", x: 960, y: 50 }, area)).toBe(false);
    positionComputerUseBannerWindow(browser, false, area);
    expect(win.setBounds).toHaveBeenCalledTimes(1);
    expect(win.getBounds()).toEqual(top);
  });

  it("uses monitor-local physical pixels on 150% displays with independently offset DIP origins", () => {
    const workArea = { x: 1920, y: 0, width: 1280, height: 670 };
    const monitor = { left: 1920, top: 0, width: 1920, height: 1080 };
    const win = fixture({ x: 2336, y: 12, width: 448, height: 64 });
    toScreen.mockImplementation((_: unknown, r: Rectangle) => ({
      x: 1920 + (r.x - 1920) * 1.5, y: r.y * 1.5, width: r.width * 1.5, height: r.height * 1.5,
    }));
    expect(clearComputerUseBannerPath(monitor, { kind: "click", x: 1240, y: 100 }, workArea)).toBe(false);
    expect(clearComputerUseBannerPath(monitor, { kind: "click", x: 1240, y: 120 }, workArea)).toBe(true);
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it("refuses to dispatch when Stop lies outside the target work area", () => {
    const win = fixture({ ...top, x: 4000 });
    expect(clearComputerUseBannerPath(display, { kind: "click", x: 960, y: 200 }, area)).toBe(false);
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it("refuses input when the stop banner disappears or its geometry is unknown", () => {
    const action = { kind: "click", x: 960, y: 250 } as const;
    expect(clearComputerUseBannerPath(display, action, area)).toBe(false);
    const win = fixture();
    win.isVisible = () => false;
    expect(clearComputerUseBannerPath(display, action, area)).toBe(false);
    win.isVisible = () => true;
    toScreen.mockImplementationOnce(() => { throw Error("display gone"); });
    expect(clearComputerUseBannerPath(display, action, area)).toBe(false);
    expect(win.setBounds).not.toHaveBeenCalled();
  });
});
