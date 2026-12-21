/** Private Main-only types. Never accept a DesktopWindow or grant from a tool/renderer. */
export interface DesktopWindow {
  pid: number;
  hwnd: number;
  processStart: string;
  title: string;
  app: string;
  windowClass: string;
}
/** Presentation metadata is Main-only; it is not part of the authorized target or native input payload. */
export interface DesktopWindowChoice { window: DesktopWindow; x: number; y: number; iconPath?: string }
export function sameDesktopWindow(candidate: DesktopWindow, previous: DesktopWindow): boolean {
  return candidate.hwnd === previous.hwnd && candidate.pid === previous.pid
    && candidate.processStart === previous.processStart && candidate.app === previous.app
    && candidate.windowClass === previous.windowClass;
}
export class DesktopWindowSelectionChanged extends Error {
  constructor() { super("DESKTOP_WINDOW_SELECTION_CHANGED"); }
}
export type DesktopTarget = DesktopWindow & { driverTag?: number; signal: AbortSignal; validate(): boolean };
export type DesktopAction =
  | { kind: "click"; elementRef: string }
  | { kind: "type"; elementRef: string; text: string }
  | { kind: "key"; elementRef: string; key: string }
  | { kind: "scroll"; direction: "up" | "down"; amount: number }
  | { kind: "move" | "click" | "double_click" | "right_click"; x: number; y: number }
  | { kind: "drag"; x: number; y: number; toX: number; toY: number }
  | { kind: "wheel"; x: number; y: number; delta: number };
/** Main binds a single physical monitor for a run. Never supplied by the model. */
export type DesktopDisplay = Readonly<{ left:number; top:number; width:number; height:number }>;
export type ScreenTarget = { display:DesktopDisplay; signal:AbortSignal; validate():boolean };
export type ScreenAction =
  | Extract<DesktopAction, {x:number; y:number}>
  | { kind:"type"; text:string }
  | { kind:"key"; key:string };
export interface DesktopFrame {
  snapshotId: string;
  nodes: { role: string; name: string; elementRef: string; actions?: readonly "type"[]; x?: number; y?: number }[];
  image?: { png: Buffer; width: number; height: number };
}
export interface DesktopOutcome {
  state: "confirmed" | "delivered" | "unknown" | "background_unavailable" | "foreground_unavailable" | "cancelled";
  verification?: "exact_text_readback";
  reason?: "snapshot_expired" | "snapshot_invalid" | "focus_not_editable" | "action_not_admitted" | "native_guard_rejected" | "banner_path_blocked";
}

export function sensitive(value: string): boolean {
  return /密码|密钥|验证码|付款|支付|转账|提交|发送|清空|永久|删除|移除|管理员|提权|注销|关机|重启|授权|确认|(?:password|passcode|credential|secret|token|wallet|checkout|transfer|payment|purchase|send|delete|submit|remove|erase|publish|install|administrator|elevate|shutdown|restart|log ?out|sign ?in|confirm)|\b(?:pay|otp|pin|buy)\b/i.test(value.normalize("NFKC"));
}
export function permittedText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024
    && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]|[a-z]:[\\/]|\\\\|(?:^|[\\/])(?:\.ssh|\.aws|\.env|\.gnupg|appdata|windows|system32|etc)(?:[\\/]|$)|%[a-z_]+%/iu.test(value.normalize("NFKC"))
    && !sensitive(value);
}
export function permittedTarget(target: DesktopTarget): boolean {
  return !target.signal.aborted && target.validate() && Number.isSafeInteger(target.pid)
    && target.pid > 0 && target.pid !== process.pid && Number.isSafeInteger(target.hwnd) && target.hwnd > 0
    && /^\d+$/.test(target.processStart) && !!target.windowClass && !!target.title.trim() && !!target.app
    && !/firefly|^electron\.exe$/i.test(target.app) && !/ConsoleWindowClass|CASCADIA_HOSTING_WINDOW_CLASS|^#32770$/i.test(target.windowClass)
    && !/^(?:cmd|powershell|pwsh|conhost|wsl|bash|mintty|regedit|taskmgr|mmc|consent|credentialui|explorer|systemsettings|control|wt|windowsterminal|msiexec|logonui|runas|code)\.exe$/i.test(target.app.split(/[\\/]/).pop()!);
}
export function exactKeys(action: object, keys: string[]): boolean {
  return Object.keys(action).length === keys.length && keys.every(k => Object.hasOwn(action, k));
}
