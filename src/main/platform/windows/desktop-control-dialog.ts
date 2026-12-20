import { BrowserWindow, screen, session } from "electron";
import { randomUUID } from "node:crypto";
import type { DesktopWriteMode } from "../../../shared/desktop-control";
import { isDarkUiTheme, normalizeUiTheme } from "../../../shared/ui-theme";
import { uiColorTokens } from "../../../shared/ui-colors";
import { UI_FONT_SIZE_MAX, UI_FONT_SIZE_MIN } from "../../../shared/chat-appearance";

const origin = "https://desktop-choice.invalid";
const partition = "firefly-desktop-control-dialog";
let networkBlocked = false;

type Actor = "流萤" | "三月七";
export interface DesktopDialogRow {
  id: string;
  title: string;
  app: string;
  position: string;
  icon?: string;
}
export type DesktopControlDialog =
  | { kind: "consent"; actor: Actor; mode: DesktopWriteMode; duration: "task" | "day" }
  | { kind: "picker"; actor: Actor; rows: readonly DesktopDialogRow[] };
type Reply = { kind: "allow" } | { kind: "choose"; id: string } | { kind: "cancel" };

// Window titles are supplied by other processes: make them text, not markup or
// accelerators. Drop only invisible direction overrides and non-printing controls.
const visibleText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "�");
const escapeText = (value: string) => visibleText(value).replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const pngIcon = (value: string | undefined) => !!value && value.length <= 12_288
  && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u.test(value);
const rowKey = (row: DesktopDialogRow) => JSON.stringify([row.title, row.app.toLowerCase()]);

// Match Firefly's PermissionPanel/RunExperience.css, react-root.css and
// ui/controls.css in this scriptless window whose document cannot load the app.
const styles = `
:root[data-ui-theme="pearl-white"] {
  color-scheme: light;
  --ff-popover: #f1f2f6; --ff-surface: #fafbfc; --ff-border: #dfe1e8;
  --ff-text: #3d3e55; --ff-text-secondary: #5b5c75; --ff-text-muted: #6a6b81;
  --ff-bg-hover: #e6e8ee; --ff-action: #2d7a5f; --ff-action-fg: #ffffff;
  --ff-warning: #7a4f0e;
}
:root[data-ui-theme="firefly-dark"] {
  color-scheme: dark;
  --ff-popover: #353535; --ff-surface: #2b2b2b; --ff-border: rgba(255, 255, 255, .1);
  --ff-text: #e6e6e6; --ff-text-secondary: #b4b4b4; --ff-text-muted: #9a9a9a;
  --ff-bg-hover: rgba(255, 255, 255, .06); --ff-action: #10b981; --ff-action-fg: #0a0a0a;
  --ff-warning: #e8c36a;
}
:root {
  --rb-font-sans: "Noto Sans SC Variable", "Noto Sans SC", "Segoe UI", "Microsoft YaHei", sans-serif;
  --ff-fs-caption: max(12px, calc(var(--ff-ui-font-size, 16px) * .75));
  --ff-fs-ui: max(12px, calc(var(--ff-ui-font-size, 16px) * .8125));
  --ff-fs-body: max(12px, calc(var(--ff-ui-font-size, 16px) * .875));
  --ff-fs-heading: max(12px, calc(var(--ff-ui-font-size, 16px) * 1.125));
  --ff-ctl-h-md: 32px;
  --ff-action-hover: color-mix(in srgb, var(--ff-action) 88%, var(--ff-text));
  font: 400 var(--ff-fs-body)/1.5 var(--rb-font-sans);
}
* { box-sizing: border-box }
body { margin: 0; background: transparent; color: var(--ff-text) }
form { height: 100dvh; display: grid; grid-template-rows: auto minmax(0, auto) auto; align-content: center;
  padding: 10px 16px 12px; background: var(--ff-popover); border: 1px solid var(--ff-border); border-radius: 12px; }
form.picker { grid-template-rows: auto minmax(0, 1fr) auto; align-content: stretch }
.chrome { height: 26px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  app-region: drag; -webkit-app-region: drag; }
.mode { display: flex; align-items: center; gap: 7px; color: var(--ff-text-secondary);
  font: 500 var(--ff-fs-caption)/1.4 var(--rb-font-sans); }
.mode svg { width: 16px; height: 16px; fill: none; stroke: var(--ff-action); stroke-width: 1.7;
  stroke-linecap: round; stroke-linejoin: round; }
.foreground .mode svg { stroke: var(--ff-warning) }
.close { app-region: no-drag; -webkit-app-region: no-drag; width: 26px; height: 26px; display: grid; place-items: center;
  padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--ff-text-secondary); cursor: pointer; }
.close svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; }
.close:hover { background: var(--ff-bg-hover) }
h1 { margin: 5px 0 2px; font-size: var(--ff-fs-heading); line-height: 1.35; font-weight: 650 }
p { margin: 0; color: var(--ff-text-secondary) }
main { min-height: 0; overflow: auto; margin-top: 10px; scrollbar-gutter: stable }
.facts { display: grid; gap: 4px; margin: 0; font: 400 var(--ff-fs-ui)/1.45 var(--rb-font-sans) }
.fact { display: grid; grid-template-columns: minmax(3.4em, auto) minmax(0, 1fr); gap: 8px }
dt { color: var(--ff-text-muted) }
dd { margin: 0; color: var(--ff-text); overflow-wrap: anywhere }
fieldset { padding: 0; border: 0; margin: 0; min-width: 0 }
.sr { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden }
.row { display: grid; grid-template-columns: 16px 32px minmax(0, 1fr); align-items: center; gap: 9px;
  margin-bottom: 5px; padding: 7px 10px; border: 1px solid var(--ff-border); border-radius: 12px;
  background: var(--ff-surface); cursor: pointer; }
.row:hover, .row:has(input:checked) { border-color: var(--ff-action); background: var(--ff-bg-hover) }
.row input { margin: 0; accent-color: var(--ff-action); width: 15px; height: 15px }
.row:focus-within { outline: 1px solid var(--ff-action); outline-offset: -1px }
.icon { width: 30px; height: 30px; display: grid; place-items: center; border-radius: 8px;
  background: var(--ff-popover); font-weight: 650; color: var(--ff-text-secondary) }
.icon img { max-width: 22px; max-height: 22px }
.window-title { display: block; white-space: pre-wrap; overflow-wrap: anywhere; font-weight: 600 }
.window-meta { display: block; color: var(--ff-text-muted); font-size: var(--ff-fs-caption); overflow-wrap: anywhere; margin-top: 2px }
footer { display: flex; justify-content: end; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px }
footer button { min-width: 64px; min-height: var(--ff-ctl-h-md); padding: 6px 12px; border: 1px solid var(--ff-border);
  border-radius: 12px; background: var(--ff-surface); color: var(--ff-text); cursor: pointer;
  font: 500 var(--ff-fs-ui)/1.2 var(--rb-font-sans) }
footer button:not(.primary):hover { background: var(--ff-bg-hover) }
footer .primary { color: var(--ff-action-fg); background: var(--ff-action); border-color: var(--ff-action) }
footer .primary:hover { background: var(--ff-action-hover) }
button:focus-visible { outline: 1px solid var(--ff-action); outline-offset: 2px }
.picker:not(:has(input:checked)) .primary { opacity: .55 }
`;

interface DesktopDialogAppearance { uiTheme?: unknown; uiColors?: unknown; uiFontSize?: unknown }

function resolveAppearance(input: DesktopDialogAppearance) {
  const theme = normalizeUiTheme(input.uiTheme);
  const font = typeof input.uiFontSize === "number" && Number.isFinite(input.uiFontSize)
    ? Math.max(UI_FONT_SIZE_MIN, Math.min(UI_FONT_SIZE_MAX, Math.round(input.uiFontSize))) : 16;
  const colors = uiColorTokens(input.uiColors, isDarkUiTheme(theme) ? "dark" : "light");
  const keys = ["--ff-surface", "--ff-border", "--ff-text", "--ff-text-muted", "--ff-bg-hover",
    "--ff-action", "--ff-action-fg", "--ff-action-hover"] as const;
  const declarations = [`--ff-ui-font-size:${font}px`];
  for (const key of keys) if (/^#[0-9a-f]{6}$/u.test(colors[key])) declarations.push(`${key}:${colors[key]}`);
  if (/^#[0-9a-f]{6}$/u.test(colors["--rb-card-bg"])) declarations.push(`--ff-popover:${colors["--rb-card-bg"]}`);
  if (/^#[0-9a-f]{6}$/u.test(colors["--ff-text"])) declarations.push(`--ff-text-secondary:${colors["--ff-text"]}`);
  if (colors["color-scheme"] === "light" || colors["color-scheme"] === "dark") declarations.push(`color-scheme:${colors["color-scheme"]}`);
  return { theme, font, style: declarations.join(";") };
}

function displayText(dialog: DesktopControlDialog) {
  if (dialog.kind === "picker") return {
    label: `${dialog.actor} · 后台控制`, title: "选择目标窗口",
    subtitle: "选中一个窗口，再确认。只操作这个窗口，不接管前台。",
  };
  const front = dialog.mode === "foreground";
  return {
    label: `${dialog.actor} · ${front ? "前台控制" : "后台控制"}`,
    title: front ? "允许前台操作？" : "允许后台操作？",
    subtitle: front ? "流萤会使用实际鼠标和键盘，可能看到屏幕上的其他应用。"
      : "下一步由你选择窗口。只操作这个窗口，不接管鼠标。",
  };
}

export function desktopDialogHtml(dialog: DesktopControlDialog, endpoint: string, appearance: DesktopDialogAppearance = {}): string {
  const { theme, style } = resolveAppearance(appearance);
  const { label, title, subtitle } = displayText(dialog);
  const scope = dialog.kind === "picker" ? "picker" : dialog.mode;
  const formContent = dialog.kind === "picker" ? (() => {
    const totals = new Map<string, number>();
    const occurrences = new Map<string, number>();
    let iconBytes = 0;
    for (const row of dialog.rows) totals.set(rowKey(row), (totals.get(rowKey(row)) ?? 0) + 1);
    return `<fieldset><legend class="sr">可选应用窗口</legend>${dialog.rows.map(row => {
      const key = rowKey(row);
      const ordinal = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, ordinal);
      const total = totals.get(key)!;
      const distinction = total > 1 ? `同名 ${ordinal}/${total} · ${row.position}` : row.position;
      const showIcon = pngIcon(row.icon) && iconBytes + row.icon!.length <= 160_000;
      if (showIcon) iconBytes += row.icon!.length;
      return `<label class="row"><input type="radio" name="target" value="${escapeText(row.id)}" required>
        <span class="icon" aria-hidden="true">${showIcon ? `<img src="${row.icon}" alt="">` : "▣"}</span>
        <span><bdi class="window-title" dir="auto">${escapeText(row.title)}</bdi><span class="window-meta"><bdi dir="auto">${escapeText(row.app)}</bdi> · ${escapeText(distinction)}</span></span>
      </label>`;
    }).join("")}</fieldset>`;
  })() : (() => {
    const front = dialog.mode === "foreground";
    const scoped = dialog.duration === "task";
    const facts = [
      ["发给模型", front ? "一个显示器的整屏截图" : "所选窗口的必要界面信息，不发送整屏截图"],
      ["授权期限", scoped ? "仅当前任务；不改变流萤的前台设置" : "24 小时，不逐步询问；可随时停止或在设置撤销授权"],
    ];
    return `<dl class="facts">${facts.map(([name, value]) => `<div class="fact"><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
  })();
  const action = dialog.kind === "picker" ? "choose" : "allow";
  const confirm = dialog.kind === "picker" ? "确认目标窗口" : dialog.duration === "task" ? "仅允许本次" : "允许 24 小时";
  return `<!doctype html><html lang="zh-CN" data-ui-theme="${theme}" style="${style}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="referrer" content="no-referrer">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action ${origin}; base-uri 'none'">
    <title>${label}</title><style>${styles}</style>
    <form class="${scope}" action="${escapeText(endpoint)}" method="get" aria-labelledby="desktop-dialog-title">
      <header><div class="chrome"><span class="mode"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M3 8h18m-9 10v2m-4 0h8"/></svg>${label}</span>
        <button class="close" type="submit" name="decision" value="cancel" formnovalidate aria-label="${dialog.kind === "consent" ? "关闭授权窗口" : "关闭选窗面板"}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div>
        <h1 id="desktop-dialog-title">${title}</h1><p>${subtitle}</p></header>
      <main>${formContent}</main>
      <footer><button type="submit" name="decision" value="cancel" formnovalidate autofocus>取消</button>
        <button class="primary" type="submit" name="decision" value="${action}">${confirm}</button></footer>
    </form></html>`;
}

export function desktopDialogResponse(dialog: DesktopControlDialog, endpoint: string, candidate: string): Reply | undefined {
  let url: URL;
  try { url = new URL(candidate); } catch { return; }
  if (url.origin + url.pathname !== endpoint || url.username || url.password || url.hash) return;
  const params = url.searchParams;
  const kind = params.get("decision"), target = params.get("target");
  if (params.getAll("decision").length !== 1 || params.getAll("target").length > 1
      || [...params.keys()].some(key => key !== "decision" && key !== "target")) return;
  if (kind === "cancel") return { kind };
  if (dialog.kind === "consent" && kind === "allow" && target === null) return { kind };
  if (dialog.kind === "picker" && kind === "choose" && dialog.rows.some(row => row.id === target))
    return { kind, id: target! };
}

/** Local modal with scripting, IPC, navigation and network disabled. A form's
 * attempted navigation is only a receipt for this exact live Main-owned window. */
export function openDesktopControlDialog(
  host: BrowserWindow, dialog: DesktopControlDialog, signal: AbortSignal, isCurrent: () => boolean,
  appearance: DesktopDialogAppearance = {},
): Promise<Exclude<Reply, { kind: "cancel" }> | null> {
  if (signal.aborted || host.isDestroyed() || !isCurrent()) return Promise.resolve(null);
  if (!networkBlocked) {
    session.fromPartition(partition).webRequest.onBeforeRequest(
      { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_request, answer) => answer({ cancel: true }),
    );
    networkBlocked = true;
  }
  const endpoint = `${origin}/${randomUUID()}`;
  const documentUrl = "data:text/html;charset=utf-8;base64," + Buffer.from(desktopDialogHtml(dialog, endpoint, appearance), "utf8").toString("base64");
  const hostArea = host.getBounds();
  const area = screen.getDisplayMatching(hostArea).workArea;
  const font = resolveAppearance(appearance).font;
  const width = Math.max(1, Math.min(dialog.kind === "picker" ? 592 : 468, area.width - 20));
  const preferredHeight = dialog.kind === "picker"
    ? 185 + 54 * Math.max(2, Math.min(dialog.rows.length, 7))
    : (dialog.mode === "foreground" ? 258 : 242) + Math.max(0, font - 16) * 12;
  const height = Math.max(1, Math.min(preferredHeight, area.height - 20));
  const x = Math.round(Math.max(area.x, Math.min(hostArea.x + (hostArea.width - width) / 2, area.x + area.width - width)));
  const y = Math.round(Math.max(area.y, Math.min(hostArea.y + (hostArea.height - height) / 2, area.y + area.height - height)));
  return new Promise(resolve => {
    const win = new BrowserWindow({
      parent: host, modal: true, show: false, skipTaskbar: true, autoHideMenuBar: true,
      x, y, width, height, frame: false, transparent: true, resizable: false, hasShadow: true,
      fullscreenable: false, maximizable: false, minimizable: false,
      title: displayText(dialog).label, backgroundColor: "#00000000",
      webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
        javascript: false, devTools: false, webviewTag: false },
    });
    let done = false;
    let loadedUrl: string | undefined;
    const current = () => !signal.aborted && !host.isDestroyed() && !win.isDestroyed() && isCurrent();
    const finish = (answer: Exclude<Reply, { kind: "cancel" }> | null) => {
      if (done) return;
      const accepted = answer && current();
      done = true;
      signal.removeEventListener("abort", abort);
      host.removeListener("closed", abort);
      if (!win.isDestroyed()) win.destroy();
      resolve(accepted ? answer : null);
    };
    const abort = () => finish(null);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-redirect", event => event.preventDefault());
    win.webContents.on("will-navigate", event => {
      event.preventDefault();
      if (done || !current() || !win.isVisible() || !loadedUrl || win.webContents.getURL() !== loadedUrl) return;
      const answer = desktopDialogResponse(dialog, endpoint, event.url);
      if (answer) finish(answer.kind === "cancel" ? null : answer);
    });
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape") { event.preventDefault(); abort(); }
    });
    win.webContents.once("render-process-gone", abort);
    win.once("closed", abort);
    host.once("closed", abort);
    signal.addEventListener("abort", abort, { once: true });
    if (!current()) { abort(); return; }
    void win.loadURL(documentUrl).then(() => {
      if (done || !current()) { abort(); return; }
      loadedUrl = win.webContents.getURL();
      if (loadedUrl.startsWith("data:text/html;")) win.show();
      else abort();
    }, abort);
  });
}
