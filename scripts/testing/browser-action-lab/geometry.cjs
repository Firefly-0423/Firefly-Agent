"use strict";
// Fixture coordinates are viewport CSS pixels. Lab guarantees a top-frame page
// at zoom factor 1; Electron content/view bounds are in DIPs, NOT device pixels.
function anchor(box, viewport, view, windowContent, size, hotspot) {
  const numbers = [box.x, box.y, box.width, box.height, viewport.width, viewport.height,
    view.x, view.y, windowContent.x, windowContent.y, size.width, size.height, hotspot.x, hotspot.y];
  if (!numbers.every(Number.isFinite) || box.width <= 0 || box.height <= 0 ||
      viewport.width < size.width || viewport.height < size.height) return null;
  const left = Math.max(0, box.x), top = Math.max(0, box.y);
  const right = Math.min(viewport.width, box.x + box.width), bottom = Math.min(viewport.height, box.y + box.height);
  if (left >= right || top >= bottom) return null;
  // Never clamp to an invented target; if the whole HUD would not fit, omit it.
  const x = Math.round((left + right) / 2 - hotspot.x), y = Math.round((top + bottom) / 2 - hotspot.y);
  if (x < 0 || y < 0 || x + size.width > viewport.width || y + size.height > viewport.height) return null;
  return { x: x + view.x + windowContent.x, y: y + view.y + windowContent.y, ...size };
}
module.exports = { anchor };
