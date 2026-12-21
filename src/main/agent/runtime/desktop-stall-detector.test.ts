import { describe, expect, it, vi } from "vitest";
import {
  areFingerprintsUnchanged,
  createDesktopStallDetector,
  fingerprintBackgroundFrame,
  fingerprintForegroundFrame,
  isStateChangingDesktopAction,
} from "./desktop-stall-detector";
import type { DesktopFrame } from "../../platform/computer-use/desktop-action";

const W = 48;
const H = 32;

// Mock Electron nativeImage: PNG bytes encode a deterministic synthetic BGRA bitmap.
// Format: first byte = background luminance, remaining optional bytes are pairs of (pixelIndex, value) patches.
const bitmaps = new Map<string, Buffer>();
vi.mock("electron", () => ({
  nativeImage: {
    createFromBuffer: (png: Buffer) => {
      const key = png.toString("hex");
      const bitmap = bitmaps.get(key);
      if (!bitmap) {
        return { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), toBitmap: () => Buffer.alloc(0) };
      }
      return {
        isEmpty: () => false,
        getSize: () => ({ width: W, height: H }),
        toBitmap: () => Buffer.from(bitmap),
      };
    },
  },
}));

let nextPngId = 1;
function makeForegroundFrame(
  snapshotId: string,
  baseGray: number,
  patches: Array<{ x: number; y: number; w: number; h: number; gray: number }> = [],
): DesktopFrame {
  const bitmap = Buffer.alloc(W * H * 4, 255);
  for (let i = 0; i < W * H; i++) {
    const idx = i * 4;
    bitmap[idx] = baseGray;
    bitmap[idx + 1] = baseGray;
    bitmap[idx + 2] = baseGray;
    bitmap[idx + 3] = 255;
  }
  for (const p of patches) {
    for (let y = p.y; y < Math.min(H, p.y + p.h); y++) {
      for (let x = p.x; x < Math.min(W, p.x + p.w); x++) {
        const idx = (y * W + x) * 4;
        bitmap[idx] = p.gray;
        bitmap[idx + 1] = p.gray;
        bitmap[idx + 2] = p.gray;
      }
    }
  }
  const png = Buffer.alloc(4);
  png.writeUInt32BE(nextPngId++, 0);
  bitmaps.set(png.toString("hex"), bitmap);
  return { snapshotId, nodes: [], image: { png, width: W, height: H } };
}

function makeBackgroundFrame(
  snapshotId: string,
  nodes: DesktopFrame["nodes"],
): DesktopFrame {
  return { snapshotId, nodes };
}

describe("desktop-stall-detector", () => {
  it("classifies only state-changing actions", () => {
    expect(isStateChangingDesktopAction({ kind: "click" })).toBe(true);
    expect(isStateChangingDesktopAction({ kind: "double_click" })).toBe(true);
    expect(isStateChangingDesktopAction({ kind: "right_click" })).toBe(true);
    expect(isStateChangingDesktopAction({ kind: "type" })).toBe(true);
    expect(isStateChangingDesktopAction({ kind: "key" })).toBe(true);
    expect(isStateChangingDesktopAction({ kind: "drag" })).toBe(true);
    expect(isStateChangingDesktopAction({ kind: "wheel" })).toBe(true);
    expect(isStateChangingDesktopAction({ kind: "scroll" })).toBe(true);
    expect(isStateChangingDesktopAction({ kind: "observe" })).toBe(false);
    expect(isStateChangingDesktopAction({ kind: "move" })).toBe(false);
    expect(isStateChangingDesktopAction({ kind: "select_window" })).toBe(false);
    expect(isStateChangingDesktopAction({ kind: "finish" })).toBe(false);
  });

  it("clamps threshold to 2..3 with default 3", () => {
    expect(createDesktopStallDetector().threshold).toBe(3);
    expect(createDesktopStallDetector({ threshold: 1 }).threshold).toBe(2);
    expect(createDesktopStallDetector({ threshold: 2 }).threshold).toBe(2);
    expect(createDesktopStallDetector({ threshold: 3 }).threshold).toBe(3);
    expect(createDesktopStallDetector({ threshold: 9 }).threshold).toBe(3);
  });

  it("triggers stalled after 3 consecutive unchanged foreground frames while ignoring small noise (cursor/red-dot)", () => {
    const detector = createDesktopStallDetector({ threshold: 3 });
    const ctx = "0:0:48:32";
    const action = { kind: "click" as const, x: 10, y: 10 };

    // Small 2x2 patch simulates blinking cursor / red dot receipt circle (~1 block out of 384).
    const f1 = makeForegroundFrame("f1", 100);
    const f2 = makeForegroundFrame("f2", 100, [{ x: 10, y: 10, w: 2, h: 2, gray: 240 }]);
    const f3 = makeForegroundFrame("f3", 100, [{ x: 10, y: 10, w: 2, h: 2, gray: 40 }]);
    const f4 = makeForegroundFrame("f4", 100);

    const r1 = detector.record({ mode: "foreground", contextKey: ctx, action, before: f1, after: f2, outcome: { state: "delivered" } });
    expect(r1).toMatchObject({ stalled: false, consecutiveNoChange: 1, outcomeState: "delivered" });
    expect(r1.outcomeState).not.toBe("confirmed");

    const r2 = detector.record({ mode: "foreground", contextKey: ctx, action, before: f2, after: f3, outcome: { state: "delivered" } });
    expect(r2).toMatchObject({ stalled: false, consecutiveNoChange: 2 });

    const r3 = detector.record({ mode: "foreground", contextKey: ctx, action, before: f3, after: f4, outcome: { state: "delivered" } });
    expect(r3).toMatchObject({
      stalled: true,
      consecutiveNoChange: 3,
      threshold: 3,
      outcomeState: "delivered",
      stoppedForUnknown: false,
      reason: "repeated_no_change",
    });
  });

  it("does not retain raw PNG buffers inside foreground fingerprints", () => {
    const frame = makeForegroundFrame("raw-check", 120);
    const fp = fingerprintForegroundFrame(frame);
    expect(fp?.kind).toBe("foreground");
    if (fp?.kind === "foreground") {
      expect(fp.blocks).toBeInstanceOf(Uint8Array);
      expect(Object.keys(fp)).not.toContain("png");
      expect(Object.keys(fp)).not.toContain("image");
      expect(fp.blocks.length).toBeLessThanOrEqual(24 * 16);
    }
  });

  it("resets consecutive count when a substantial visual change occurs", () => {
    const detector = createDesktopStallDetector({ threshold: 2 });
    const ctx = "0:0:48:32";
    const action = { kind: "click" as const, x: 20, y: 15 };

    const sameA = makeForegroundFrame("a", 80);
    const sameB = makeForegroundFrame("b", 80);
    const changed = makeForegroundFrame("c", 80, [{ x: 0, y: 0, w: 24, h: 16, gray: 220 }]);

    expect(detector.record({ mode: "foreground", contextKey: ctx, action, before: sameA, after: sameB, outcome: { state: "delivered" } }).consecutiveNoChange).toBe(1);
    const afterChange = detector.record({ mode: "foreground", contextKey: ctx, action, before: sameB, after: changed, outcome: { state: "delivered" } });
    expect(afterChange.stalled).toBe(false);
    expect(afterChange.consecutiveNoChange).toBe(0);
  });

  it("uses non-sensitive structural signatures for background frames (ignores name/value and elementRef tokens)", () => {
    const before = makeBackgroundFrame("bg1", [
      { role: "edit", name: "super-secret-password-123", elementRef: "token-aaa", actions: ["type"], x: 10, y: 20 },
      { role: "button", name: "Submit", elementRef: "token-bbb", x: 50, y: 20 },
    ]);
    const sameStructureDifferentSecrets = makeBackgroundFrame("bg2", [
      { role: "edit", name: "different-secret-999", elementRef: "token-zzz", actions: ["type"], x: 10, y: 20 },
      { role: "button", name: "OK", elementRef: "token-yyy", x: 50, y: 20 },
    ]);
    const changedStructure = makeBackgroundFrame("bg3", [
      { role: "edit", name: "x", elementRef: "token-1", actions: ["type"], x: 10, y: 20 },
      { role: "button", name: "y", elementRef: "token-2", x: 50, y: 20 },
      { role: "dialog", name: "z", elementRef: "token-3", x: 20, y: 30 },
    ]);

    const fp1 = fingerprintBackgroundFrame(before);
    const fp2 = fingerprintBackgroundFrame(sameStructureDifferentSecrets);
    const fp3 = fingerprintBackgroundFrame(changedStructure);

    expect(JSON.stringify(fp1)).not.toContain("super-secret-password-123");
    expect(JSON.stringify(fp1)).not.toContain("token-aaa");
    expect(areFingerprintsUnchanged(fp1, fp2)).toBe(true);
    expect(areFingerprintsUnchanged(fp1, fp3)).toBe(false);
  });

  it("stops immediately on unknown and never reports stalled", () => {
    const detector = createDesktopStallDetector({ threshold: 2 });
    const ctx = "12:89:111";
    const action = { kind: "click" as const, elementRef: "btn-1" };
    const frame = makeBackgroundFrame("bg1", [{ role: "button", name: "Go", elementRef: "btn-1" }]);

    const unknownResult = detector.record({ mode: "background", contextKey: ctx, action, before: frame, outcome: { state: "unknown" } });
    expect(unknownResult).toMatchObject({
      stalled: false,
      outcomeState: "unknown",
      stoppedForUnknown: true,
      reason: "effect_unknown",
    });
    expect(detector.halted).toBe(true);

    const afterUnknown = detector.record({ mode: "background", contextKey: ctx, action, before: frame, after: frame, outcome: { state: "delivered" } });
    expect(afterUnknown.stoppedForUnknown).toBe(true);
    expect(afterUnknown.stalled).toBe(false);
  });

  it("does not advance stall counter on move or different target", () => {
    const detector = createDesktopStallDetector({ threshold: 2 });
    const ctx = "0:0:48:32";
    const f1 = makeForegroundFrame("m1", 90);
    const f2 = makeForegroundFrame("m2", 90);

    expect(detector.record({ mode: "foreground", contextKey: ctx, action: { kind: "move", x: 1, y: 1 }, before: f1, after: f2, outcome: { state: "delivered" } }).consecutiveNoChange).toBe(0);
    expect(detector.record({ mode: "foreground", contextKey: ctx, action: { kind: "click", x: 4, y: 4 }, before: f1, after: f2, outcome: { state: "delivered" } }).consecutiveNoChange).toBe(1);
    // Different coordinate bucket resets the consecutive count to 1 for the new target.
    expect(detector.record({ mode: "foreground", contextKey: ctx, action: { kind: "click", x: 40, y: 24 }, before: f1, after: f2, outcome: { state: "delivered" } }).consecutiveNoChange).toBe(1);
  });

  it("returns non-stalled when foreground image cannot be decoded", () => {
    const detector = createDesktopStallDetector({ threshold: 2 });
    const bad: DesktopFrame = { snapshotId: "bad", nodes: [], image: { png: Buffer.from("not-registered"), width: W, height: H } };
    const res = detector.record({
      mode: "foreground",
      contextKey: "0:0:48:32",
      action: { kind: "click", x: 5, y: 5 },
      before: bad,
      after: bad,
      outcome: { state: "delivered" },
    });
    expect(res.stalled).toBe(false);
    expect(res.consecutiveNoChange).toBe(0);
  });
});
