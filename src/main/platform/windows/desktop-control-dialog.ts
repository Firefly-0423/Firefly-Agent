import { app, BrowserWindow, screen, session } from "electron";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DesktopWriteMode } from "../../../shared/desktop-control";
import { isDarkUiTheme, normalizeUiTheme } from "../../../shared/ui-theme";
import { uiColorTokens } from "../../../shared/ui-colors";
import { UI_FONT_SIZE_MAX, UI_FONT_SIZE_MIN } from "../../../shared/chat-appearance";
import { suppressExternalNavigation } from "./external-link";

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

const avatarCache = new Map<Actor, string | null>();
function getActorAvatar(actor: Actor): string | undefined {
  if (avatarCache.has(actor)) return avatarCache.get(actor) ?? undefined;
  const fileName = actor === "三月七" ? "三月七-working.png" : "firefly-run-working.png";
  const roots = [
    (() => { try { return app?.getAppPath?.(); } catch { return undefined; } })(),
    process.cwd(),
    path.resolve(__dirname, "..", "..", "..", ".."),
    path.resolve(__dirname, "..", "..", "..", "..", ".."),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  for (const root of roots) {
    const candidate = path.join(root, "src", "renderer", "assets", "run-avatar", fileName);
    try {
      const data = fs.readFileSync(candidate);
      if (data.length > 0 && data.length <= 200_000) {
        const uri = `data:image/png;base64,${data.toString("base64")}`;
        avatarCache.set(actor, uri);
        return uri;
      }
    } catch { /* fallback to next root or monogram */ }
  }
  avatarCache.set(actor, null);
  return undefined;
}

// Match Firefly's PermissionPanel/RunExperience.css, react-root.css and
// ui/controls.css in this scriptless window whose document cannot load the app.
const styles = `
:root[data-ui-theme="firefly-white"] {
  color-scheme: light;
  --ff-popover: #f4f5f8; --ff-surface: #ffffff; --ff-surface-soft: #eef0f5; --ff-border: #e1e4eb;
  --ff-text: #2e3044; --ff-text-secondary: #565870; --ff-text-muted: #6c6e85;
  --ff-bg-hover: #e9ecf2; --ff-action: #2d7a5f; --ff-action-soft: rgba(45, 122, 95, .09); --ff-action-fg: #ffffff;
  --ff-warning: #9a600e; --ff-warning-soft: rgba(154, 96, 14, .09);
  --ff-march-ring: #69a7d8;
  --ff-shadow: 0 18px 44px rgba(24, 28, 42, .16), 0 2px 8px rgba(24, 28, 42, .06);
}
:root[data-ui-theme="firefly-dark"] {
  color-scheme: dark;
  --ff-popover: #2e3033; --ff-surface: #252729; --ff-surface-soft: #35383c; --ff-border: rgba(255, 255, 255, .1);
  --ff-text: #eceef1; --ff-text-secondary: #b6bac2; --ff-text-muted: #9398a3;
  --ff-bg-hover: rgba(255, 255, 255, .065); --ff-action: #10b981; --ff-action-soft: rgba(16, 185, 129, .14); --ff-action-fg: #08120e;
  --ff-warning: #e8c36a; --ff-warning-soft: rgba(232, 195, 106, .12);
  --ff-march-ring: #7ec8ff;
  --ff-shadow: 0 22px 50px rgba(0, 0, 0, .48), 0 2px 10px rgba(0, 0, 0, .28);
}
:root {
  --rb-font-sans: "Noto Sans SC Variable", "Noto Sans SC", "Segoe UI", "Microsoft YaHei", sans-serif;
  --ff-fs-caption: max(12px, calc(var(--ff-ui-font-size, 16px) * .75));
  --ff-fs-ui: max(12px, calc(var(--ff-ui-font-size, 16px) * .8125));
  --ff-fs-body: max(12px, calc(var(--ff-ui-font-size, 16px) * .875));
  --ff-fs-heading: max(14px, calc(var(--ff-ui-font-size, 16px) * 1.125));
  --ff-ctl-h-md: 34px;
  --ff-action-hover: color-mix(in srgb, var(--ff-action) 88%, var(--ff-text));
  font: 400 var(--ff-fs-body)/1.5 var(--rb-font-sans);
}
* { box-sizing: border-box }
body { margin: 0; padding: 6px; background: transparent; color: var(--ff-text); overflow: hidden }
form { height: calc(100dvh - 12px); display: grid; grid-template-rows: auto minmax(0, auto) auto; align-content: space-between;
  padding: 14px 18px 14px; background: var(--ff-popover); border: 1px solid var(--ff-border); border-radius: 16px;
  box-shadow: var(--ff-shadow); overflow: hidden; }
form.picker { grid-template-rows: auto minmax(0, 1fr) auto; align-content: stretch }
header { position: relative }
.chrome { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  app-region: drag; -webkit-app-region: drag; }
.identity { display: flex; align-items: center; gap: 13px; min-width: 0 }
.avatar { position: relative; flex: 0 0 48px; width: 48px; height: 48px; border-radius: 999px;
  display: grid; place-items: center; background: var(--ff-surface);
  box-shadow: 0 0 0 2px var(--ff-action), 0 4px 12px color-mix(in srgb, var(--ff-action) 20%, transparent); }
.actor-march7 .avatar {
  box-shadow: 0 0 0 2px var(--ff-march-ring), 0 0 0 4px color-mix(in srgb, var(--ff-action) 18%, transparent); }
.foreground .avatar {
  box-shadow: 0 0 0 2px var(--ff-warning), 0 4px 12px color-mix(in srgb, var(--ff-warning) 20%, transparent); }
.avatar img { width: 100%; height: 100%; object-fit: cover; border-radius: 999px; display: block }
.avatar-fallback { font-size: 18px; font-weight: 700; color: var(--ff-action) }
.status-dot { position: absolute; right: -1px; bottom: -1px; width: 14px; height: 14px; border-radius: 999px;
  background: var(--ff-action); border: 2.5px solid var(--ff-popover); }
.foreground .status-dot { background: var(--ff-warning) }
.heading-group { min-width: 0 }
.actor-badge { display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px;
  background: var(--ff-action-soft); color: var(--ff-action);
  font: 600 var(--ff-fs-caption)/1.45 var(--rb-font-sans); }
.foreground .actor-badge { background: var(--ff-warning-soft); color: var(--ff-warning) }
h1 { margin: 4px 0 1px; font-size: var(--ff-fs-heading); line-height: 1.3; font-weight: 700; letter-spacing: -.01em }
.subtitle { margin: 0; color: var(--ff-text-secondary); font-size: var(--ff-fs-ui); line-height: 1.45 }
.close { app-region: no-drag; -webkit-app-region: no-drag; flex: 0 0 28px; width: 28px; height: 28px;
  display: grid; place-items: center; padding: 0; border: 0; border-radius: 999px;
  background: transparent; color: var(--ff-text-muted); cursor: pointer; transition: background .12s, color .12s; }
.close svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; }
.close:hover { background: var(--ff-bg-hover); color: var(--ff-text) }
main { min-height: 0; overflow: auto; margin-top: 12px; scrollbar-gutter: stable }
.facts { display: grid; gap: 8px; margin: 0; padding: 11px 13px; border-radius: 12px;
  background: var(--ff-surface); border: 1px solid var(--ff-border); border-left: 3px solid var(--ff-action);
  font: 400 var(--ff-fs-ui)/1.48 var(--rb-font-sans); }
.foreground .facts { border-left-color: var(--ff-warning) }
.fact { display: grid; grid-template-columns: minmax(4.2em, auto) minmax(0, 1fr); gap: 10px; align-items: baseline }
dt { color: var(--ff-text-muted); font-weight: 500 }
dd { margin: 0; color: var(--ff-text); overflow-wrap: anywhere }
.picker-meta { display: flex; justify-content: flex-end; margin: 0 2px 6px;
  color: var(--ff-text-muted); font-size: var(--ff-fs-caption); }
fieldset { padding: 0; border: 0; margin: 0; min-width: 0 }
.sr { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden }
.row { display: grid; grid-template-columns: 18px 36px minmax(0, 1fr); align-items: center; gap: 11px;
  margin-bottom: 6px; padding: 9px 12px; border: 1px solid var(--ff-border); border-radius: 12px;
  background: var(--ff-surface); cursor: pointer; transition: border-color .12s, background .12s, box-shadow .12s; }
.row:hover { border-color: color-mix(in srgb, var(--ff-action) 45%, var(--ff-border)); background: var(--ff-bg-hover) }
.row:has(input:checked) { border-color: var(--ff-action); background: var(--ff-action-soft);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ff-action) 25%, transparent); }
.row input { margin: 0; accent-color: var(--ff-action); width: 16px; height: 16px; cursor: pointer }
.row:focus-within { outline: 2px solid color-mix(in srgb, var(--ff-action) 55%, transparent); outline-offset: -1px }
.icon { width: 36px; height: 36px; display: grid; place-items: center; border-radius: 10px;
  background: var(--ff-surface-soft); font-size: 14px; font-weight: 650; color: var(--ff-text-secondary) }
.icon img { max-width: 24px; max-height: 24px; border-radius: 4px }
.window-title { display: block; white-space: pre-wrap; overflow-wrap: anywhere; font-weight: 650; line-height: 1.38 }
.window-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; color: var(--ff-text-muted);
  font-size: var(--ff-fs-caption); overflow-wrap: anywhere; margin-top: 3px }
.app-pill { display: inline-block; padding: 0 6px; border-radius: 5px; background: var(--ff-surface-soft);
  color: var(--ff-text-secondary); font-weight: 500; line-height: 1.5; }
footer { display: flex; justify-content: flex-end; align-items: center; gap: 8px; flex-wrap: wrap;
  margin-top: 12px; padding-top: 11px; border-top: 1px solid var(--ff-border); }
footer button { min-width: 72px; min-height: var(--ff-ctl-h-md); padding: 6px 15px; border: 1px solid var(--ff-border);
  border-radius: 10px; background: var(--ff-surface); color: var(--ff-text); cursor: pointer;
  font: 550 var(--ff-fs-ui)/1.2 var(--rb-font-sans); transition: background .12s, border-color .12s, opacity .12s; }
footer button:not(.primary):hover { background: var(--ff-bg-hover) }
footer .primary { color: var(--ff-action-fg); background: var(--ff-action); border-color: var(--ff-action) }
footer .primary:hover { background: var(--ff-action-hover) }
button:focus-visible { outline: 2px solid var(--ff-action); outline-offset: 2px }
.picker:not(:has(input:checked)) .primary { opacity: .5 }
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
  const actorClass = dialog.actor === "三月七" ? "actor-march7" : "actor-firefly";
  const avatarUri = getActorAvatar(dialog.actor);
  const avatarHtml = avatarUri
    ? `<img src="${avatarUri}" alt="">`
    : `<span class="avatar-fallback" aria-hidden="true">${dialog.actor === "三月七" ? "三" : "萤"}</span>`;
  const formContent = dialog.kind === "picker" ? (() => {
    const totals = new Map<string, number>();
    const occurrences = new Map<string, number>();
    let iconBytes = 0;
    for (const row of dialog.rows) totals.set(rowKey(row), (totals.get(rowKey(row)) ?? 0) + 1);
    return `<div class="picker-meta">共 ${dialog.rows.length} 个可选窗口</div><fieldset><legend class="sr">可选应用窗口</legend>${dialog.rows.map(row => {
      const key = rowKey(row);
      const ordinal = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, ordinal);
      const total = totals.get(key)!;
      const distinction = total > 1 ? `同名 ${ordinal}/${total} · ${row.position}` : row.position;
      const showIcon = pngIcon(row.icon) && iconBytes + row.icon!.length <= 160_000;
      if (showIcon) iconBytes += row.icon!.length;
      return `<label class="row"><input type="radio" name="target" value="${escapeText(row.id)}" required>
        <span class="icon" aria-hidden="true">${showIcon ? `<img src="${row.icon}" alt="">` : "▣"}</span>
        <span><bdi class="window-title" dir="auto">${escapeText(row.title)}</bdi><span class="window-meta"><span class="app-pill"><bdi dir="auto">${escapeText(row.app)}</bdi></span><span>${escapeText(distinction)}</span></span></span>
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
    <form class="${scope} ${actorClass}" action="${escapeText(endpoint)}" method="get" aria-labelledby="desktop-dialog-title">
      <header><div class="chrome"><div class="identity"><div class="avatar" aria-hidden="true">${avatarHtml}<span class="status-dot"></span></div>
        <div class="heading-group"><span class="actor-badge">${label}</span><h1 id="desktop-dialog-title">${title}</h1><p class="subtitle">${subtitle}</p></div></div>
        <button class="close" type="submit" name="decision" value="cancel" formnovalidate aria-label="${dialog.kind === "consent" ? "关闭授权窗口" : "关闭选窗面板"}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div></header>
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
  lifecycle?: { onFocusLost?: (reason?: string) => void; verifyOsForeground?: () => Promise<boolean> },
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
  const width = Math.max(1, Math.min(dialog.kind === "picker" ? 616 : 488, area.width - 20));
  const preferredHeight = dialog.kind === "picker"
    ? 212 + 62 * Math.max(2, Math.min(dialog.rows.length, 7))
    : (dialog.mode === "foreground" ? 286 : 272) + Math.max(0, font - 16) * 12;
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
    suppressExternalNavigation(win.webContents);
    let done = false;
    let loadedUrl: string | undefined;
    let initialFocusWindowOpen = false;
    let gainedInitialFocus = false;
    let focusLost = false;
    let initialFocusTimer: ReturnType<typeof setTimeout> | undefined;
    let osVerifyTimer: ReturnType<typeof setTimeout> | undefined;
    let focusPollTimer: ReturnType<typeof setInterval> | undefined;
    const markFocusLost = (reason: string) => {
      if (focusLost) return;
      focusLost = true;
      lifecycle?.onFocusLost?.(reason);
    };
    const current = () => !signal.aborted && !host.isDestroyed() && !win.isDestroyed() && isCurrent();
    const finish = (answer: Exclude<Reply, { kind: "cancel" }> | null) => {
      if (done) return;
      clearTimeout(initialFocusTimer);
      initialFocusTimer = undefined;
      clearTimeout(osVerifyTimer);
      osVerifyTimer = undefined;
      clearInterval(focusPollTimer);
      focusPollTimer = undefined;
      if (!gainedInitialFocus) markFocusLost("never_gained_initial_focus");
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
    win.on("focus", () => {
      if (done) return;
      if (initialFocusWindowOpen) {
        gainedInitialFocus = true;
        initialFocusWindowOpen = false;
        clearTimeout(initialFocusTimer);
        initialFocusTimer = undefined;
      } else if (!gainedInitialFocus) {
        markFocusLost("delayed_focus");
      }
    });
    win.on("blur", () => {
      if (!done) markFocusLost("win_blur");
    });
    win.webContents.on("blur", () => {
      if (!done) markFocusLost("webcontents_blur");
    });
    win.webContents.once("render-process-gone", abort);
    win.once("closed", abort);
    host.once("closed", abort);
    signal.addEventListener("abort", abort, { once: true });
    if (!current()) { abort(); return; }
    void win.loadURL(documentUrl).then(() => {
      if (done || !current()) { abort(); return; }
      loadedUrl = win.webContents.getURL();
      if (loadedUrl.startsWith("data:text/html;")) {
        initialFocusWindowOpen = true;
        win.show();
        if (typeof win.isFocused === "function" && win.isFocused()) {
          gainedInitialFocus = true;
          initialFocusWindowOpen = false;
        } else {
          initialFocusTimer = setTimeout(() => {
            initialFocusTimer = undefined;
            if (!done && !gainedInitialFocus) {
              initialFocusWindowOpen = false;
              markFocusLost("initial_focus_timeout");
            }
          }, 150);
          initialFocusTimer.unref?.();
        }
        focusPollTimer = setInterval(() => {
          if (done || !gainedInitialFocus) return;
          if (typeof BrowserWindow.getFocusedWindow === "function" && BrowserWindow.getFocusedWindow() !== win) {
            markFocusLost("focused_window_changed");
          }
        }, 80);
        focusPollTimer.unref?.();
        if (lifecycle?.verifyOsForeground) {
          osVerifyTimer = setTimeout(() => {
            osVerifyTimer = undefined;
            if (done) return;
            void Promise.resolve(lifecycle.verifyOsForeground!()).then(ok => {
              if (!done && !ok) markFocusLost("os_foreground_not_borrowed");
            }, () => {
              if (!done) markFocusLost("os_foreground_not_borrowed");
            });
          }, 80);
          osVerifyTimer.unref?.();
        }
      } else abort();
    }, abort);
  });
}
