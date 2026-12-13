import { app, BrowserWindow, screen } from "electron";
import * as path from "path";
import type { DesktopDisplay, ScreenAction } from "../computer-use/desktop-action";
import { isDev } from "../../base/identity/env";
import { computerUseBannerWindow, setComputerUseBannerWindow } from "./window-state";

export const COMPUTER_USE_BANNER_WIDTH = 448;
export const COMPUTER_USE_BANNER_HEIGHT = 64;

/** Test the entire drag segment, not just its ends. Use a small physical-pixel
 * margin for DIP rounding and the integer interpolation in the native worker. */
function crossesBanner(display: DesktopDisplay, action: Extract<ScreenAction, { x: number }>, bounds: Electron.Rectangle) {
  const rect = screen.dipToScreenRect(null, bounds);
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) || rect.width <= 0 || rect.height <= 0) {
    throw Error("invalid_banner_geometry");
  }
  const dx = action.kind === "drag" ? action.toX - action.x : 0;
  const dy = action.kind === "drag" ? action.toY - action.y : 0;
  let enter = 0, exit = 1;
  for (const [start, delta, origin, length] of [
    [display.left + action.x, dx, rect.x, rect.width],
    [display.top + action.y, dy, rect.y, rect.height],
  ]) {
    const low = origin - 4 - start, high = origin + length + 4 - start;
    if (delta === 0) {
      if (low > 0 || high < 0) return false;
    } else {
      enter = Math.max(enter, Math.min(low / delta, high / delta));
      exit = Math.min(exit, Math.max(low / delta, high / delta));
    }
  }
  return enter <= exit;
}

function insideWorkArea(rect: Electron.Rectangle, area: Electron.Rectangle): boolean {
  return rect.width > 0 && rect.height > 0 && rect.x >= area.x && rect.y >= area.y
    && rect.x + rect.width <= area.x + area.width && rect.y + rect.height <= area.y + area.height;
}

/** Main-only, after converting screenshot coordinates to monitor-local physical
 * pixels. Content protection hides the banner in captures, not from hit testing.
 * Keep Stop fixed and clickable by the user. Never move it to admit model input. */
export function clearComputerUseBannerPath(
  display: DesktopDisplay, action: ScreenAction, workArea?: Electron.Rectangle,
): boolean {
  const win = computerUseBannerWindow;
  try {
    if (!win || win.isDestroyed() || !win.isVisible()) return false;
    if (!("x" in action)) return true;
    const bounds = win.getBounds();
    return insideWorkArea(bounds, workArea ?? screen.getPrimaryDisplay().workArea)
      && !crossesBanner(display, action, bounds);
  } catch { /* Geometry unavailable or the banner closed: do not send pointer input. */ }
  return false;
}

export function positionComputerUseBannerWindow(
  win: BrowserWindow, detailed: boolean, workArea = screen.getPrimaryDisplay().workArea,
): void {
  const width = Math.min(workArea.width, detailed ? 520 : COMPUTER_USE_BANNER_WIDTH);
  const height = Math.min(Math.max(1, workArea.height - 12), detailed ? 76 : COMPUTER_USE_BANNER_HEIGHT);
  const bounds = { x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + 12, width, height };
  const current = win.getBounds();
  if (current.x !== bounds.x || current.y !== bounds.y || current.width !== width || current.height !== height) {
    win.setBounds(bounds);
  }
}

/**
 * Always-on-top screen-edge stop banner for computer-use leases.
 * Non-focusable, hidden from taskbar, shown via showInactive() so it never steals focus.
 */
export function createComputerUseBannerWindowShell(): BrowserWindow {
  if (computerUseBannerWindow && !computerUseBannerWindow.isDestroyed()) {
    return computerUseBannerWindow;
  }

  const { x, y, width } = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    width: COMPUTER_USE_BANNER_WIDTH,
    height: COMPUTER_USE_BANNER_HEIGHT,
    x: x + Math.round((width - COMPUTER_USE_BANNER_WIDTH) / 2),
    y: y + 12,
    resizable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: true,
    frame: false,
    backgroundColor: "#00000000",
    show: false,
    title: "流萤 · 电脑操作状态",
    webPreferences: {
      sandbox: false,
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(app.getAppPath(), "dist", "preload", "preload", "index.js"),
    },
  });

  win.setAlwaysOnTop(true, "screen-saver");
  if (process.platform === "win32") win.setContentProtection(true);

  if (isDev) {
    void win.loadURL("http://localhost:5173/computer-use-banner/");
  } else {
    void win.loadFile(path.join(app.getAppPath(), "dist", "renderer", "computer-use-banner", "index.html"));
  }

  setComputerUseBannerWindow(win);
  win.on("closed", () => setComputerUseBannerWindow(null));
  return win;
}
