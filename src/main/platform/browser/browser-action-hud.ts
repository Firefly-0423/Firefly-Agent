import { app, BaseWindow, BrowserWindow, session, WebContentsView } from "electron";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { browserMarkerBounds, type BrowserVisualTarget, type Rectangle } from "./browser-action-target";
import type { BrowserHostPort } from "./browser-service";

type Action = "click" | "type";
const SIZE = { width: 88, height: 44 };
const PREVIEW_MEDIA = [".firefly", "browser-action-lab", "media"];
const fallback = (kind: Action) => "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
  kind === "click"
    ? '<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44"><path d="M3 3l12 31 5-12 14-3z" fill="#175b4e" stroke="#fff" stroke-width="2"/><circle cx="5" cy="5" r="4" fill="#89e3c1"/></svg>'
    : '<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44"><path d="M3 2h18v3h-7v25h7v3H3v-3h7V5H3z" fill="#175b4e" stroke="#fff" stroke-width="1.5"/></svg>');
function sprite(kind: Action): { url: string; hotspot: { x: number; y: number } } {
  const result = { url: fallback(kind), hotspot: kind === "click" ? { x: 5, y: 5 } : { x: 12, y: 8 } };
  // The user's ANI assets are private trial inputs, not a redistributable package.
  // Release builds always use built-in original vector glyphs; no user downloads read.
  if (app.isPackaged) return result;
  try {
    const name = kind === "click" ? "link" : "text";
    const root = path.join(app.getAppPath(), ...PREVIEW_MEDIA);
    const file = path.join(root, name + ".png"), metadata = path.join(root, name + ".json");
    if (statSync(file).size > 1_000_000 || statSync(metadata).size > 256) return result;
    const png = readFileSync(file), value = JSON.parse(readFileSync(metadata, "utf8"));
    if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" || !Number.isInteger(value.x)
      || !Number.isInteger(value.y) || value.x < 0 || value.y < 0 || value.x >= 44 || value.y >= 44) return result;
    return { url: "data:image/png;base64," + png.toString("base64"), hotspot: { x: value.x, y: value.y } };
  } catch { return result; }
}
/** Windows-only optional decoration, independent of the browser's guest and existing authority.
 * BaseWindow avoids appearing as a regular BrowserWindow in app-wide broadcasts/dialog selection.
 * Its isolated in-memory view has fixed markup and no preload, tools, navigation or remote content.
 * A post-action receipt never dispatches input or modifies the web page. */
export function createBrowserActionHud() {
  let window: BaseWindow | undefined, markerView: WebContentsView | undefined, contents: Electron.WebContents | undefined, parent: BrowserWindow | undefined;
  let revision = 0, timer: ReturnType<typeof setTimeout> | undefined, last: Rectangle | undefined;
  let ready: Promise<void> | undefined;
  let off = () => {};
  function clear() {
    ++revision; clearTimeout(timer); last = undefined;
    try { if (window && !window.isDestroyed()) window.hide(); } catch { /* decoration is best effort */ }
  }
  function dispose() {
    clear(); off(); off = () => {};
    const view = contents, child = markerView, native = window;
    window = undefined; markerView = undefined; contents = undefined; parent = undefined; ready = undefined;
    try { if (child && native && !native.isDestroyed()) native.contentView.removeChildView(child); } catch {}
    try { if (view && !view.isDestroyed()) view.close({ waitForBeforeUnload: false }); } catch {}
    try { if (native && !native.isDestroyed()) native.destroy(); } catch {}
  }
  async function show(host: BrowserHostPort, target: BrowserVisualTarget, bounds: Rectangle, zoom: number, kind: Action) {
    if (process.platform !== "win32") return;
    try {
      if (!(host instanceof BrowserWindow) || host.isDestroyed() || !host.isFocused() || !host.isVisible() || host.isMinimized()) return;
      const asset = sprite(kind);
      const next = browserMarkerBounds(target, bounds, host.getContentBounds(), zoom, SIZE, asset.hotspot);
      if (!next) { clear(); return; }
      if (parent !== host || !window || window.isDestroyed() || !contents || contents.isDestroyed()) {
        dispose();
        const native = new BaseWindow({ parent: host, show: false, frame: false, transparent: true, focusable: false,
          skipTaskbar: true, hasShadow: false, resizable: false, width: SIZE.width, height: SIZE.height });
        window = native; parent = host;
        native.setIgnoreMouseEvents(true); native.setFocusable(false);
        const isolated = session.fromPartition("firefly-browser-action-hud");
        isolated.setPermissionCheckHandler(() => false);
        isolated.setPermissionRequestHandler((_webContents, _permission, resolve) => resolve(false));
        const view = new WebContentsView({ webPreferences: { session: isolated, sandbox: true, contextIsolation: true,
          nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
          devTools: false, webSecurity: true, disableDialogs: true } });
        markerView = view; contents = view.webContents;
        view.setBackgroundColor("#00000000"); native.contentView.addChildView(view);
        view.setBounds({ x: 0, y: 0, ...SIZE });
        contents.on("will-navigate", event => event.preventDefault());
        contents.on("will-redirect", event => event.preventDefault());
        contents.on("will-attach-webview", event => event.preventDefault());
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
        contents.on("render-process-gone", dispose);
        const listeners = ["blur", "hide", "minimize", "move", "resize"] as const;
        // Use the already-typed host lifecycle port for event unions.
        const events: BrowserHostPort = host;
        listeners.forEach(event => events.on(event, clear)); host.once("closed", dispose);
        off = () => { listeners.forEach(event => events.removeListener(event, clear)); host.removeListener("closed", dispose); };
        ready = contents.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
          '<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src \'none\';img-src data:;style-src \'unsafe-inline\'">'
          + '<style>body{margin:0;display:flex;align-items:center;height:44px;pointer-events:none;background:transparent;overflow:hidden}'
          + 'img{width:44px;height:44px}span{font:600 11px Segoe UI,sans-serif;color:#fff;background:#17483e;border:1px solid #b5f0d6;padding:3px;border-radius:8px}</style>'
          + '<img alt=""><span></span>'));
      }
      const token = ++revision; clearTimeout(timer);
      const native = window, wc = contents;
      const live = () => token === revision && parent === host && !host.isDestroyed() && host.isFocused() && host.isVisible()
        && !host.isMinimized() && !!native && !native.isDestroyed() && !!wc && !wc.isDestroyed();
      await ready;
      if (!live() || !native || !wc) return;
      // Only trusted fixed action labels and our own sprite enter the decoration, not the remote page.
      await wc.executeJavaScript("document.querySelector('img').src=" + JSON.stringify(asset.url)
        + ";document.querySelector('span').textContent=" + JSON.stringify(kind === "click" ? "Click ✔" : "Type ✔") + ";void 0");
      if (!live()) return;
      const previous = last ?? next;
      native.setBounds(previous); native.showInactive();
      // Animate purely visual travel between witnessed targets; no input events or pointer movement.
      for (let step = 1; step <= 7; step++) {
        await new Promise(resolve => setTimeout(resolve, 24));
        if (!live()) return;
        const f = step / 7;
        native.setBounds({ ...next, x: Math.round(previous.x + (next.x - previous.x) * f), y: Math.round(previous.y + (next.y - previous.y) * f) });
      }
      last = next;
      timer = setTimeout(() => { if (live()) native.hide(); }, 750);
    } catch { dispose(); }
  }
  return { show, clear, dispose };
}
