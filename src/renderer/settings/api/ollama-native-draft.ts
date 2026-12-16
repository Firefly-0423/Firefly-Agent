import { normalizeOllamaNativeOptions, type OllamaNativeOptions } from "../../../shared/api-endpoint";
import { t } from "../i18n";

export const OLLAMA_NATIVE_DEFAULT_BASE = "http://127.0.0.1:11434";
function controls() {
  return {
    card: document.querySelector<HTMLButtonElement>('[data-value="ollama-native"]'),
    group: document.getElementById("ollama-native-options"),
    ctx: document.querySelector<HTMLInputElement>("#ollama-native-num-ctx"),
    keep: document.querySelector<HTMLInputElement>("#ollama-native-keep-alive"),
  };
}

export function toggleOllamaNativeDraft(local: boolean, protocol: string): void {
  const { card, group, ctx, keep } = controls();
  const active = local && protocol === "ollama-native";
  if (card) { card.hidden = !local; card.disabled = !local; }
  if (group) group.hidden = !active;
  if (ctx) ctx.disabled = !active;
  if (keep) keep.disabled = !active;

}
export function loadOllamaNativeDraft(local: boolean, protocol: string, value?: OllamaNativeOptions): void {
  toggleOllamaNativeDraft(local, protocol);
  const { ctx, keep } = controls();
  if (ctx) ctx.value = value?.numCtx === undefined ? "" : String(value.numCtx);
  if (keep) keep.value = value?.keepAliveSeconds === undefined ? "" : String(value.keepAliveSeconds);
}
export function snapshotOllamaNativeDraft() {
  const { group, ctx, keep } = controls();
  return group && !group.hidden ? [ctx?.value, keep?.value] : undefined;
}
export function validateOllamaNativeDraft(): string | null {
  const { ctx, keep } = controls();
  if ([ctx, keep].some(input => input && !input.disabled &&
    (!input.checkValidity() || Boolean(input.value && !/^[0-9]+$/.test(input.value))))) {
    return t("settings.ollamaNative.invalidOptions");
  }
  try { normalizeOllamaNativeOptions(readOllamaNativeDraft()); return null; }
  catch { return t("settings.ollamaNative.invalidOptions"); }
}
export function readOllamaNativeDraft(): OllamaNativeOptions | undefined {
  const { group, ctx, keep } = controls();
  if (!group || group.hidden) return undefined;
  return {
    ...(ctx?.value ? { numCtx: Number(ctx.value) } : {}),
    ...(keep?.value ? { keepAliveSeconds: Number(keep.value) } : {}),
  };
}