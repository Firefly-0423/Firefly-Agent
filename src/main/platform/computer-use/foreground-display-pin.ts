import type { DesktopDisplay } from "./desktop-action";

type DisplayPin = { readonly id: number; readonly primary: boolean; readonly target: DesktopDisplay };
const fields = ["left", "top", "width", "height"] as const;

/** The isolated launcher has already correlated this generation of Electron's
 * display ID with the native Windows device and physical monitor rectangle. */
export function parseForegroundDisplayPin(raw: string): DisplayPin | undefined {
  try {
    const value = JSON.parse(raw) as DisplayPin;
    if (!value || Object.keys(value).length !== 3 || !Number.isSafeInteger(value.id) || typeof value.primary !== "boolean"
      || !value.target || Object.keys(value.target).length !== 4 || !fields.every(key => Number.isSafeInteger(value.target[key]))
      || value.target.width <= 0 || value.target.height <= 0 || value.target.width * value.target.height > 16_777_216) return;
    return Object.freeze({ id: value.id, primary: value.primary, target: Object.freeze({ ...value.target }) });
  } catch { return undefined; }
}

export function findPinnedForegroundDisplay<T extends { id: number }>(pin: DisplayPin | undefined, displays: readonly T[],
  primaryId: number, physical: (value: T) => DesktopDisplay): T | undefined {
  if (!pin || displays.length < 2) return;
  const matches = displays.filter(value => {
    if (value.id !== pin.id || (value.id === primaryId) !== pin.primary) return false;
    const target = physical(value);
    return fields.every(key => target[key] === pin.target[key]);
  });
  return matches.length === 1 ? matches[0] : undefined;
}
