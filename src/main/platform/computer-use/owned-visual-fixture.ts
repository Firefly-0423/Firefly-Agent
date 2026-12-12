import { randomUUID } from "node:crypto";
import { BrowserWindow, screen } from "electron";
import { getStorageContext } from "../../base/storage/storage-context";
import { getCurrentLevel, requestApproval } from "../permission/permission";
import { policyForTool } from "../permission/permission-policy";
import { isTrustedRunSource, type ComputerUseLeaseGate, type RunSourceKind } from "./lease-gate";

const blocked = Object.freeze({ state: "blocked" as const });
const unknown = Object.freeze({ state: "unknown" as const });
type Result = typeof blocked | typeof unknown | { state: "confirmed"; marker: "green" | "black" };
interface FixtureScope {
  readonly action?: "click-marker";
  run: { conversationId: string; runId: string; signal: AbortSignal; isCurrent(): boolean };
  source: RunSourceKind;
  gate: Pick<ComputerUseLeaseGate, "isEnabled" | "getGeneration"> & Partial<Pick<ComputerUseLeaseGate, "isInputEnabled">>;
  signal: AbortSignal;
  isStopReady(): boolean;
}

// A single known, scriptless document in an ephemeral Electron partition. A canvas
// has no semantic marker value. Never accept a URL, crop or executable from a tool.
const page = "data:text/html;charset=utf-8," + encodeURIComponent(
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
  + '<title>Firefly Visual Fixture</title><canvas width="32" height="32" style="position:fixed;top:8px;left:8px;background:#00ff00"></canvas>',
);
const probe = `(() => {
  const c = document.body.firstElementChild;
  if (document.body.childElementCount !== 1 || !(c instanceof HTMLCanvasElement)
    || c.attributes.length !== 3 || c.childNodes.length || c.width !== 32 || c.height !== 32
    || document.elementFromPoint(20, 20) !== c || !document.hasFocus()) return 'unknown';
  const r = c.getBoundingClientRect();
  return r.left === 8 && r.top === 8 && r.width === 32 && r.height === 32 ? 'unsupported' : 'unknown';
})()`;


// These fixed scripts run only in the fixture's isolated world. No OS pointer,
// page-provided selectors, main-world callbacks or arbitrary coordinates.
const crop = Object.freeze({ x: 16, y: 16, width: 8, height: 8 });
const point = Object.freeze({ x: crop.x + crop.width / 2, y: crop.y + crop.height / 2 });
const arm = `(() => {
  if ((${probe}) !== 'unsupported' || globalThis.__fireflyClick) return 'unknown';
  const canvas = document.elementFromPoint(${point.x}, ${point.y});
  if (getComputedStyle(canvas).backgroundColor !== 'rgb(0, 255, 0)') return 'unknown';
  globalThis.__fireflyClick = 'waiting';
  canvas.addEventListener('click', e => {
    if (!e.isTrusted || e.target !== canvas || e.button !== 0 || e.detail !== 1
        || e.clientX !== ${point.x} || e.clientY !== ${point.y} || !document.hasFocus()
        || document.elementFromPoint(e.clientX, e.clientY) !== canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, 32, 32);
    globalThis.__fireflyClick = 'changed';
  }, { once: true });
  return 'armed';
})()`;
const receipt = `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
  resolve((${probe}) === 'unsupported' && globalThis.__fireflyClick === 'changed' ? 'changed' : 'unknown');
})))`;

// The gate lives for the Main process. Never evict a key to make a repeated
// action possible. A smoke process can perform at most 32 distinct test runs.
const spent = new WeakMap<FixtureScope["gate"], Set<string>>();

let running = false;

// Main smoke harness only. Caller must own an active stop facility and forward
// stop/revocation to signal. No registration as a user tool, native action or IPC.
export async function runOwnedVisualFixture(scope: FixtureScope): Promise<Result> {
  if (running || process.platform !== "win32" || !process.argv.includes("--firefly-cua-direct-preview")
    || !process.argv.includes("--firefly-cua-visual-fixture") || getStorageContext().profile.kind !== "smoke"
    || !isTrustedRunSource(scope.source)) return blocked;
  const { run, gate, signal, source, action } = scope;
  const click = action === "click-marker";
  if ((action !== undefined && !click) || (click && !process.argv.includes("--firefly-cua-visual-action"))) return blocked;
  let attempted = false;
  const { conversationId, runId, signal: parent } = run;
  if (click && spent.get(gate)?.has(runId)) return blocked;
  const generation = gate.getGeneration();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const combined = AbortSignal.any([parent, signal, controller.signal]);
  const deadline = performance.now() + 30_000;
  const current = () => !combined.aborted && performance.now() < deadline
    && scope.action === action && (!click || gate.isInputEnabled?.() === true)
    && run === scope.run && run.runId === runId && run.conversationId === conversationId
    && run.signal === parent && scope.signal === signal && scope.gate === gate && scope.source === source
    && run.isCurrent() === true && gate.isEnabled() && gate.getGeneration() === generation
    && scope.isStopReady() === true && policyForTool(getCurrentLevel(), { risk: "input-control" }) !== "deny";
  if (!runId.trim() || !conversationId.trim() || !current()) return blocked;
  running = true;
  let window: BrowserWindow | undefined;
  let timeout = setTimeout(cancel, 30_000);
  const stopped = new Promise<Result>(resolve => combined.addEventListener("abort", () => resolve(attempted ? unknown : blocked), { once: true }));
  async function observe(): Promise<Result> {
    const win = window = new BrowserWindow({
      show: false, width: 320, height: 200, resizable: false, autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
        partition: "firefly-visual-" + randomUUID(), webviewTag: false, devTools: false,
        navigateOnDragDrop: false, disableDialogs: true },
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", event => { event.preventDefault(); cancel(); });
    wc.on("render-process-gone", cancel);
    win.on("closed", cancel);
    await win.loadURL(page);
    if (!current() || wc.getURL() !== page) return blocked;
    const frame = wc.mainFrame;
    const handle = Buffer.from(win.getNativeWindowHandle());
    if (!handle.some(byte => byte !== 0)) return blocked;
    wc.on("did-start-navigation", cancel);
    wc.on("did-navigate-in-page", cancel);
    // Electron can resolve loadURL before the final did-stop-loading event.
    if (wc.isLoading()) {
      await new Promise<void>(resolve => {
        const done = () => { combined.removeEventListener("abort", done); wc.removeListener("did-stop-loading", done); resolve(); };
        wc.once("did-stop-loading", done);
        combined.addEventListener("abort", done, { once: true });
      });
      if (!current() || wc.isDestroyed() || wc.mainFrame !== frame || wc.getURL() !== page || wc.isLoading()) return blocked;
    }
    win.showInactive();
    const bounds = win.getContentBounds();
    const { id, scaleFactor } = screen.getDisplayMatching(bounds);
    if (bounds.width < 40 || bounds.height < 40 || !(scaleFactor > 0)) return blocked;
    win.on("resize", cancel);
    win.on("move", cancel);
    win.on("hide", cancel);
    const same = () => {
      if (!current() || win.isDestroyed() || !win.isVisible() || win.isMinimized() || wc !== win.webContents
        || wc.isDestroyed() || wc.isCrashed() || wc.isLoading() || wc.mainFrame !== frame || wc.getURL() !== page
        || wc.getZoomFactor() !== 1 || !win.getNativeWindowHandle().equals(handle)) return false;
      const b = win.getContentBounds(), d = screen.getDisplayMatching(b);
      return b.x === bounds.x && b.y === bounds.y && b.width === bounds.width && b.height === bounds.height
        && d.id === id && d.scaleFactor === scaleFactor;
    };
    if (!same()) return blocked;
    const approved = await requestApproval({
      toolId: "computer_use", toolName: "流萤视觉测试", approvalTarget: "Firefly Visual Fixture",
      toolDescription: click ? "仅在测试窗口内读取固定色块、点击一次并核对变色。允许后请选中测试窗。" : "只读取测试窗内 8×8 像素的绿色标记一次，不操作桌面。允许后请选中测试窗。",
      runId, risk: "input-control", args: { scope: "仅本次测试窗口", capabilities: click ? "点击一次固定色块并验证" : "读取固定色块，不点击" },
    }, combined);
    if (approved !== true || !same()) return blocked;
    const expires = Date.now() + 5000, cutoff = performance.now() + 5000;
    clearTimeout(timeout);
    timeout = setTimeout(cancel, 5000);
    // Wait for a voluntary return to the fixture. Never activate a window.
    if (!win.isFocused()) {
      await new Promise<void>(resolve => {
        const done = () => { combined.removeEventListener("abort", done); win.removeListener("focus", done); resolve(); };
        win.once("focus", done);
        combined.addEventListener("abort", done, { once: true });
      });
    }
    const valid = () => same() && win.isFocused() && wc.isFocused() && Date.now() < expires && performance.now() < cutoff;
    if (combined.aborted) return blocked;
    win.on("blur", cancel);
    if (!valid()) return blocked;
    const semantic = await wc.executeJavaScriptInIsolatedWorld(999, [{ code: probe }], false);
    if (semantic !== "unsupported" || !valid()) return blocked;
    const marker = async (black: boolean) => {
      if (!valid()) return false;
      const image = await wc.capturePage({ ...crop });
      if (!valid() || image.isEmpty()) return false;
      const { width, height } = image.getSize();
      if (width !== crop.width || height !== crop.height) return false;
      const bytes = image.toBitmap({ scaleFactor: 1 });
      try {
        const rgba = black ? [0, 0, 0, 255] : [0, 255, 0, 255];
        // Windows compositor color conversion can yield BGRA (0,253,1,255) for CSS green.
        // Allow at most two RGB levels on every pixel, while requiring fully opaque alpha.
        return bytes.length === 256 && bytes.every((v, i) => i % 4 === 3 ? v === 255 : Math.abs(v - rgba[i % 4]) <= 2);
      } finally {
        bytes.fill(0);
      }
    };
    const sampled = performance.now();
    if (!await marker(false) || !valid()) return blocked;
    if (!click) return { state: "confirmed", marker: "green" };
    const fresh = () => valid() && performance.now() - sampled < 500;
    if (!fresh() || await wc.executeJavaScriptInIsolatedWorld(999, [{ code: arm }], false) !== "armed"
      || !fresh()) return blocked;
    const used = spent.get(gate) ?? new Set<string>();
    if (used.size >= 32 || used.has(runId)) return blocked;
    used.add(runId);
    spent.set(gate, used);
    attempted = true;
    wc.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
    if (!fresh()) return unknown;
    wc.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
    if (!valid() || await wc.executeJavaScriptInIsolatedWorld(999, [{ code: receipt }], false) !== "changed"
      || !valid() || !await marker(true) || !valid()) return unknown;
    return { state: "confirmed", marker: "black" };
  }
  try {
    return await Promise.race([observe(), stopped]);
  } catch {
    return attempted ? unknown : blocked;
  } finally {
    clearTimeout(timeout);
    cancel();
    try { if (window && !window.isDestroyed()) window.destroy(); } finally { running = false; }
  }
}
