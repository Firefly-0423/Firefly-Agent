/** Main-only transient visual receipt. It never changes DOM action eligibility. */
export type BrowserVisualTarget = Readonly<{
  x: number; y: number; width: number; height: number; viewportWidth: number; viewportHeight: number;
}>;
export function parseBrowserVisualTarget(input: unknown): BrowserVisualTarget | undefined {
  if (!input || typeof input !== "object") return;
  const { x, y, width, height, viewportWidth, viewportHeight } = input as BrowserVisualTarget;
  if (![x, y, width, height, viewportWidth, viewportHeight].every(n => typeof n === "number" && Number.isFinite(n))
    || x < 0 || y < 0 || width <= 0 || height <= 0 || viewportWidth <= 0 || viewportHeight <= 0
    || viewportWidth > 100_000 || viewportHeight > 100_000 || x + width > viewportWidth || y + height > viewportHeight) return;
  return Object.freeze({ x, y, width, height, viewportWidth, viewportHeight });
}
export type Rectangle = { x: number; y: number; width: number; height: number };
/** CSS pixels -> Electron DIPs. If zoom/viewport or complete containment cannot be proven, omit the visual. */
export function browserMarkerBounds(target: BrowserVisualTarget, view: Rectangle, host: Pick<Rectangle, "x" | "y">, zoom: number,
  size: { width: number; height: number }, hotspot: { x: number; y: number }): Rectangle | undefined {
  if (!Number.isFinite(zoom) || zoom <= 0 || zoom > 5
    || Math.abs(target.viewportWidth * zoom - view.width) > 32
    || Math.abs(target.viewportHeight * zoom - view.height) > 32) return;
  const x = Math.round((target.x + target.width / 2) * zoom - hotspot.x);
  const y = Math.round((target.y + target.height / 2) * zoom - hotspot.y);
  if (x < 0 || y < 0 || x + size.width > Math.min(view.width, target.viewportWidth * zoom)
    || y + size.height > Math.min(view.height, target.viewportHeight * zoom)) return;
  return { x: host.x + view.x + x, y: host.y + view.y + y, ...size };
}
