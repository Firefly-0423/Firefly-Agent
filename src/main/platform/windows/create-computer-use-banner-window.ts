import { app, BrowserWindow, screen } from "electron";
import * as path from "path";
import { isDev } from "../../base/identity/env";
import { computerUseBannerWindow, setComputerUseBannerWindow } from "./window-state";

export const COMPUTER_USE_BANNER_WIDTH = 380;
export const COMPUTER_USE_BANNER_HEIGHT = 48;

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

  if (isDev) {
    void win.loadURL("http://localhost:5173/computer-use-banner/");
  } else {
    void win.loadFile(path.join(app.getAppPath(), "dist", "renderer", "computer-use-banner", "index.html"));
  }

  setComputerUseBannerWindow(win);
  win.on("closed", () => setComputerUseBannerWindow(null));
  return win;
}
