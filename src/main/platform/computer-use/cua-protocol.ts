import { exactKeys, permittedText, type DesktopAction, type DesktopOutcome, type DesktopTarget } from "./desktop-action";
import { isDeepStrictEqual } from "node:util";
import mapping from "./cua-v0.73.1.json";
import { DriverFault } from "./session-driver";

export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const MAX_ITEMS = 250;
export const REQUEST_TIMEOUT_MS = 10_000;
export const CUA_ARGS = ["mcp", "--direct", "--embedded", "--text-only"];

function semanticSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(semanticSchema);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => !((key === "description" || key === "title") && typeof child === "string"))
    .map(([key, child]) => [key, semanticSchema(child)]));
  return value;
}
export function validateCatalog(tools: { name: string; inputSchema: unknown }[]): string[] {
  const accepted: string[] = [];
  for (const expected of mapping.tools) {
    const actual = tools.find(tool => tool.name === expected.name);
    if (actual && isDeepStrictEqual(semanticSchema(actual.inputSchema), expected.inputSchema)) accepted.push(expected.name);
    else if (expected.critical) throw new DriverFault("protocol-error");
  }
  return accepted;
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DriverFault("protocol-error");
  return value as Record<string, unknown>;
}
export function text(value: unknown, max = 512): string {
  if (typeof value !== "string" || value.length > max) throw new DriverFault("protocol-error");
  return value;
}
export function items(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw new DriverFault("protocol-error");
  return value.map(record);
}
export function integer(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new DriverFault("protocol-error");
  return value as number;
}
/** Do not serialize image/resource blocks into text, including mixed results. */
export function structuredResult(result: unknown): Record<string, unknown> {
  const envelope = record(result);
  if (envelope.isError || !Array.isArray(envelope.content)
    || envelope.content.some(block => record(block).type !== "text")) throw new DriverFault("protocol-error");
  for (const block of envelope.content) text(record(block).text, 256_000);
  // Text is deliberately not forwarded: it can contain paths, tokens and diagnostics.
  return record(envelope.structuredContent);
}

export interface BackgroundCommand {
  name: "scroll" | "click" | "type_text" | "press_key";
  arguments: Record<string, unknown> & { scope: "window"; delivery_mode: "background" };
}

/** 0.73.1 ae2bd1d0: scroll.rs enters a raise-and-restore UIA branch on *any*
 * element token. The only allowed scroll here is a window-targeted WM_VSCROLL.
 * Never spread caller fields into the native request. */
export function backgroundCommand(target: DesktopTarget, action: DesktopAction, node?: Record<string, unknown>): BackgroundCommand | undefined {
  const base = { pid: target.pid, window_id: target.hwnd, scope: "window", delivery_mode: "background" } as const;
  const chromium = /^Chrome_WidgetWin_\d+$/.test(target.windowClass);
  const wpf = /^HwndWrapper/i.test(target.windowClass);
  if (action.kind === "scroll") {
    if (chromium || !exactKeys(action, ["kind","direction","amount"]) || (action.direction !== "up" && action.direction !== "down")
      || !Number.isInteger(action.amount) || action.amount < 1 || action.amount > 10) return;
    return { name: "scroll", arguments: { ...base, direction: action.direction, amount: action.amount, by: "line" } };
  }
  if (!node || typeof node.element_token !== "string" || !/^s[0-9a-f]{8}:\d+$/.test(node.element_token)) return;
  const bound = { ...base, element_token: node.element_token };
  // Only this Chromium click shape has a proven PostMessage-only route. Do not invoke
  // arbitrary UIA providers that may activate their application's window.
  if (action.kind === "click" && chromium && node.role === "Button" && node.label
    && exactKeys(action, ["kind","elementRef"])) {
    return { name: "click", arguments: { ...bound, button: "left", count: 1 } };
  }
  if (chromium || node.in_web_content || node.role !== "Edit" || node.is_password !== false) return;
  if (action.kind === "type" && exactKeys(action, ["kind","elementRef","text"]) && permittedText(action.text)) {
    // An Edit role alone is not proof of a writable ValuePattern. An indexed
    // WPF field must advertise it; don't rely on a WM_CHAR fallback on WPF.
    if (wpf && (!Array.isArray(node.actions) || !node.actions.includes("set_value"))) return;
    return { name: "type_text", arguments: { ...bound, text: action.text } };
  }
  if (action.kind === "key" && exactKeys(action, ["kind","elementRef","key"])
    && ["left","right","up","down","home","end","pageup","pagedown"].includes(action.key)) {
    return { name: "press_key", arguments: { ...bound, key: action.key } };
  }
}

export function backgroundOutcome(command: BackgroundCommand, reply: unknown): DesktopOutcome {
  const envelope = record(reply);
  const data = envelope.structuredContent ? record(envelope.structuredContent) : {};
  if (data.code === "background_unavailable" || data.effect === "refused") return { state: "background_unavailable" };
  if (envelope.isError || !Array.isArray(envelope.content) || envelope.content.some(b => record(b).type !== "text")) return { state: "unknown" };
  const {name, arguments: args} = command;
  if (name === "scroll") {
    const expected = "✅ Scrolled pid " + args.pid + " " + args.direction + " via " + args.amount + "× SB_LINE" + String(args.direction).toUpperCase() + " message(s).";
    if (envelope.content.length === 1 && record(envelope.content[0]).text === expected) return { state: "delivered" };
  }
  if (name === "type_text" && data.path === "ax" && data.effect === "confirmed" && data.verified === true && data.verify === "confirmed") {
    return { state: "confirmed", verification: "exact_text_readback" };
  }
  if ((data.effect === "unverifiable" || data.effect === "confirmed") && (data.path === "ax" || data.path === "key_events"
    || (name === "click" && data.path === "post_message"))) return { state: "delivered" };
  return { state: "unknown" };
}
