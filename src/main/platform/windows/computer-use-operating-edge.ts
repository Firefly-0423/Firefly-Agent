import { BrowserWindow, screen } from "electron";
import { COMPUTER_USE_OPERATING_COLORS } from "../../../shared/computer-use-operating-palette";

// A decoration only: static HTML, sandboxed, no preload, no IPC, and click-through.
const outlinePage = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;background:transparent;overflow:hidden;pointer-events:none}
.edge{position:fixed;inset:0;pointer-events:none;
background:linear-gradient(68deg,${COMPUTER_USE_OPERATING_COLORS});
mask:
 linear-gradient(to bottom,#0009,#0004 36%,transparent) top/100% 42px no-repeat,
 linear-gradient(to top,#000d,#0006 41%,transparent) bottom/100% 57px no-repeat,
 linear-gradient(to right,#000a,#0004 38%,transparent) left/40px 100% no-repeat,
 linear-gradient(to left,#000a,#0004 38%,transparent) right/40px 100% no-repeat}
</style><div class="edge" aria-hidden="true"></div></html>`;

export function createComputerUseOperatingEdge(getBounds?: () => Electron.Rectangle | undefined) {
  const displayBounds = () => getBounds?.() ?? screen.getPrimaryDisplay().bounds;
  let current: BrowserWindow | null = null;
  let loaded = false;
  let wanted = false;
  let disposed = false;

  function preload(): void {
    if (disposed) return;
    if (current?.isDestroyed()) {
      current = null;
      loaded = false;
    }
    if (!current) {
      const win = new BrowserWindow({
        ...displayBounds(),
        frame: false,
        title: "流萤 · 屏幕操作提示",
        transparent: true,
        backgroundColor: "#00000000",
        focusable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        resizable: false,
        movable: false,
        fullscreenable: false,
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      current = win;
      win.setAlwaysOnTop(true, "screen-saver");
      win.setIgnoreMouseEvents(true);
      if (process.platform === "win32") win.setContentProtection(true);
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", event => event.preventDefault());
      win.once("closed", () => {
        if (current !== win) return;
        current = null;
        loaded = false;
      });
      void win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(outlinePage)).then(() => {
        if (current !== win || win.isDestroyed() || disposed) return;
        loaded = true;
        if (wanted) setVisible(true);
      }).catch(() => {
        if (!win.isDestroyed()) win.destroy();
      });
      return;
    }
  }

  function setVisible(visible: boolean): void {
    if (disposed) return;
    wanted = visible;
    if (!visible) {
      if (current && !current.isDestroyed() && current.isVisible()) current.hide();
      return;
    }
    preload();
    if (current && loaded && !current.isVisible()) {
      current.setBounds(displayBounds());
      current.showInactive();
    }
  }

  function dispose(): void {
    disposed = true;
    wanted = false;
    if (current && !current.isDestroyed()) current.destroy();
    current = null;
    loaded = false;
  }

  return { preload, setVisible, dispose };
}
