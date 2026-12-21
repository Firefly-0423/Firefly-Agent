import { createHash } from "node:crypto";
import { nativeImage } from "electron";
import type { DesktopAction, DesktopFrame, DesktopOutcome, ScreenAction } from "../../platform/computer-use/desktop-action";

const DEFAULT_THRESHOLD = 3;
const MIN_THRESHOLD = 2;
const MAX_THRESHOLD = 3;
const DEFAULT_GRID_COLS = 24;
const DEFAULT_GRID_ROWS = 16;
const DEFAULT_BLOCK_DELTA_THRESHOLD = 12;
const DEFAULT_MAX_CHANGED_BLOCK_RATIO = 0.03;
const MAX_BG_NODES = 200;
const COORD_BUCKET_PX = 8;

const STATE_CHANGING_KINDS = new Set<string>(["click", "double_click", "right_click", "type", "key", "drag", "wheel", "scroll"]);

export function isStateChangingDesktopAction(action: { kind: string }): boolean {
  return STATE_CHANGING_KINDS.has(action.kind);
}

export interface DesktopStallDetectorOptions {
  /** Consecutive unchanged observations required to trigger stalled. Clamped to 2..3 (default 3). */
  threshold?: number;
  /** Per-block grayscale delta (0..255) above which a block counts as changed (default 12). */
  blockDeltaThreshold?: number;
  /** Maximum ratio of changed blocks (0..1) still treated as noise (cursor/red-dot/spinner) (default 0.03). */
  maxChangedBlockRatio?: number;
  /** Horizontal downsample blocks for foreground signatures (default 24). */
  gridCols?: number;
  /** Vertical downsample blocks for foreground signatures (default 16). */
  gridRows?: number;
}

export type DesktopFrameFingerprint =
  | {
      readonly kind: "foreground";
      readonly width: number;
      readonly height: number;
      readonly cols: number;
      readonly rows: number;
      /** Compact grayscale block signature only; never retains original PNG or bitmap. */
      readonly blocks: Uint8Array;
    }
  | {
      readonly kind: "background";
      readonly nodeCount: number;
      /** SHA-256 of non-sensitive structural descriptors only (no input values or elementRef tokens). */
      readonly digest: string;
    };

export interface DesktopStallCheckInput {
  mode: "foreground" | "background";
  contextKey: string;
  action: DesktopAction | ScreenAction;
  /** Main-process stable structural node identifier (used instead of ephemeral per-frame elementRef). */
  stableTargetId?: string;
  before: DesktopFrame;
  after?: DesktopFrame;
  outcome: DesktopOutcome;
}

export interface DesktopStallCheckResult {
  readonly stalled: boolean;
  readonly consecutiveNoChange: number;
  readonly threshold: number;
  readonly outcomeState: DesktopOutcome["state"];
  readonly stoppedForUnknown: boolean;
  readonly reason?: "repeated_no_change" | "effect_unknown";
}

function clampThreshold(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_THRESHOLD;
  return Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, Math.trunc(value)));
}

/**
 * Downsamples a foreground PNG frame into a compact grayscale block signature.
 * Original decoded pixel buffer is zeroed and discarded immediately; no raw image is retained.
 */
export function fingerprintForegroundFrame(
  frame: DesktopFrame,
  cols = DEFAULT_GRID_COLS,
  rows = DEFAULT_GRID_ROWS,
): DesktopFrameFingerprint | undefined {
  const image = frame.image;
  if (!image || !image.png.length || image.width <= 0 || image.height <= 0) return undefined;
  let bitmap: Buffer | undefined;
  try {
    const decoded = nativeImage.createFromBuffer(image.png);
    if (decoded.isEmpty()) return undefined;
    const size = decoded.getSize();
    if (size.width !== image.width || size.height !== image.height) return undefined;
    bitmap = decoded.toBitmap();
    const expectedLen = size.width * size.height * 4;
    if (bitmap.length !== expectedLen) return undefined;

    const gridCols = Math.max(1, Math.min(cols, size.width));
    const gridRows = Math.max(1, Math.min(rows, size.height));
    const blocks = new Uint8Array(gridCols * gridRows);

    for (let gy = 0; gy < gridRows; gy++) {
      const y0 = Math.floor((gy * size.height) / gridRows);
      const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * size.height) / gridRows));
      for (let gx = 0; gx < gridCols; gx++) {
        const x0 = Math.floor((gx * size.width) / gridCols);
        const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * size.width) / gridCols));
        let sum = 0;
        let count = 0;
        for (let y = y0; y < y1; y++) {
          const rowOffset = y * size.width * 4;
          for (let x = x0; x < x1; x++) {
            const idx = rowOffset + x * 4;
            // Electron nativeImage.toBitmap() uses BGRA byte order.
            const b = bitmap[idx]!;
            const g = bitmap[idx + 1]!;
            const r = bitmap[idx + 2]!;
            sum += 0.299 * r + 0.587 * g + 0.114 * b;
            count++;
          }
        }
        blocks[gy * gridCols + gx] = count > 0 ? Math.round(sum / count) : 0;
      }
    }

    return {
      kind: "foreground",
      width: size.width,
      height: size.height,
      cols: gridCols,
      rows: gridRows,
      blocks,
    };
  } catch {
    return undefined;
  } finally {
    bitmap?.fill(0);
  }
}

/**
 * Computes a structural fingerprint of a background UIA element tree.
 * Excludes node names/values and elementRef tokens so no sensitive input is retained or compared.
 */
export function fingerprintBackgroundFrame(frame: DesktopFrame): DesktopFrameFingerprint {
  const hash = createHash("sha256");
  const total = frame.nodes.length;
  hash.update(`count:${total}\n`);
  const limit = Math.min(total, MAX_BG_NODES);
  for (let i = 0; i < limit; i++) {
    const node = frame.nodes[i]!;
    const role = typeof node.role === "string" ? node.role.toLowerCase().slice(0, 64) : "";
    const actions = Array.isArray(node.actions) ? [...node.actions].sort().join(",") : "";
    const qx = typeof node.x === "number" && Number.isFinite(node.x) ? Math.round(node.x / COORD_BUCKET_PX) : "";
    const qy = typeof node.y === "number" && Number.isFinite(node.y) ? Math.round(node.y / COORD_BUCKET_PX) : "";
    hash.update(`${role}|${actions}|${qx},${qy}\n`);
  }
  return {
    kind: "background",
    nodeCount: total,
    digest: hash.digest("hex"),
  };
}

export function areFingerprintsUnchanged(
  before: DesktopFrameFingerprint,
  after: DesktopFrameFingerprint,
  blockDeltaThreshold = DEFAULT_BLOCK_DELTA_THRESHOLD,
  maxChangedBlockRatio = DEFAULT_MAX_CHANGED_BLOCK_RATIO,
): boolean {
  if (before.kind !== after.kind) return false;
  if (before.kind === "background" && after.kind === "background") {
    return before.nodeCount === after.nodeCount && before.digest === after.digest;
  }
  if (before.kind === "foreground" && after.kind === "foreground") {
    if (
      before.width !== after.width ||
      before.height !== after.height ||
      before.cols !== after.cols ||
      before.rows !== after.rows ||
      before.blocks.length !== after.blocks.length ||
      before.blocks.length === 0
    ) {
      return false;
    }
    let changed = 0;
    const total = before.blocks.length;
    for (let i = 0; i < total; i++) {
      if (Math.abs(before.blocks[i]! - after.blocks[i]!) > blockDeltaThreshold) {
        changed++;
      }
    }
    return changed / total <= maxChangedBlockRatio;
  }
  return false;
}

function buildTargetKey(
  mode: "foreground" | "background",
  contextKey: string,
  action: DesktopAction | ScreenAction,
  stableTargetId?: string,
): string {
  const hash = createHash("sha256");
  hash.update(`${mode}|${contextKey}|${action.kind}|`);
  if (stableTargetId) {
    hash.update(`stable:${stableTargetId}`);
  } else if ("elementRef" in action) {
    // Hash elementRef so raw token is never kept in detector state.
    hash.update(`ref:${action.elementRef}`);
  } else if (action.kind === "scroll") {
    hash.update(`scroll:${action.direction}`);
  } else if ("x" in action && "y" in action) {
    const bx = Math.round(action.x / COORD_BUCKET_PX);
    const by = Math.round(action.y / COORD_BUCKET_PX);
    if (action.kind === "drag") {
      const tx = Math.round(action.toX / COORD_BUCKET_PX);
      const ty = Math.round(action.toY / COORD_BUCKET_PX);
      hash.update(`drag:${bx},${by}->${tx},${ty}`);
    } else if (action.kind === "wheel") {
      hash.update(`wheel:${bx},${by}:${Math.sign(action.delta)}`);
    } else {
      hash.update(`pt:${bx},${by}`);
    }
  } else if (action.kind === "key") {
    // Hash key name so sensitive plaintext is never retained.
    hash.update(`key:${action.key.toLowerCase()}`);
  } else if (action.kind === "type") {
    // Never include typed text content in the target key.
    hash.update("type");
  }
  return hash.digest("hex");
}

export function createDesktopStallDetector(options: DesktopStallDetectorOptions = {}) {
  const threshold = clampThreshold(options.threshold);
  const blockDeltaThreshold =
    typeof options.blockDeltaThreshold === "number" && options.blockDeltaThreshold >= 0
      ? options.blockDeltaThreshold
      : DEFAULT_BLOCK_DELTA_THRESHOLD;
  const maxChangedBlockRatio =
    typeof options.maxChangedBlockRatio === "number" && options.maxChangedBlockRatio >= 0 && options.maxChangedBlockRatio <= 1
      ? options.maxChangedBlockRatio
      : DEFAULT_MAX_CHANGED_BLOCK_RATIO;
  const gridCols = options.gridCols ?? DEFAULT_GRID_COLS;
  const gridRows = options.gridRows ?? DEFAULT_GRID_ROWS;

  let lastTargetKey: string | undefined;
  let consecutive = 0;
  let halted = false;

  const reset = () => {
    lastTargetKey = undefined;
    consecutive = 0;
    halted = false;
  };

  const record = (input: DesktopStallCheckInput): DesktopStallCheckResult => {
    // Unknown effect must stop immediately; never classify as stalled or allow retry.
    if (input.outcome.state === "unknown") {
      halted = true;
      lastTargetKey = undefined;
      consecutive = 0;
      return {
        stalled: false,
        consecutiveNoChange: 0,
        threshold,
        outcomeState: "unknown",
        stoppedForUnknown: true,
        reason: "effect_unknown",
      };
    }

    if (halted) {
      return {
        stalled: false,
        consecutiveNoChange: 0,
        threshold,
        outcomeState: input.outcome.state,
        stoppedForUnknown: true,
        reason: "effect_unknown",
      };
    }

    // Pure observe / move / select_window / finish never advance stall state.
    if (!isStateChangingDesktopAction(input.action)) {
      return {
        stalled: false,
        consecutiveNoChange: consecutive,
        threshold,
        outcomeState: input.outcome.state,
        stoppedForUnknown: false,
      };
    }

    // Only delivered / confirmed outcomes with a fresh post-action observation are evaluated.
    // Note: delivered is never promoted to confirmed.
    if ((input.outcome.state !== "delivered" && input.outcome.state !== "confirmed") || !input.after) {
      return {
        stalled: false,
        consecutiveNoChange: consecutive,
        threshold,
        outcomeState: input.outcome.state,
        stoppedForUnknown: false,
      };
    }

    const beforeFp =
      input.mode === "foreground"
        ? fingerprintForegroundFrame(input.before, gridCols, gridRows)
        : fingerprintBackgroundFrame(input.before);
    const afterFp =
      input.mode === "foreground"
        ? fingerprintForegroundFrame(input.after, gridCols, gridRows)
        : fingerprintBackgroundFrame(input.after);

    if (!beforeFp || !afterFp) {
      return {
        stalled: false,
        consecutiveNoChange: consecutive,
        threshold,
        outcomeState: input.outcome.state,
        stoppedForUnknown: false,
      };
    }

    const unchanged = areFingerprintsUnchanged(beforeFp, afterFp, blockDeltaThreshold, maxChangedBlockRatio);
    if (!unchanged) {
      lastTargetKey = undefined;
      consecutive = 0;
      return {
        stalled: false,
        consecutiveNoChange: 0,
        threshold,
        outcomeState: input.outcome.state,
        stoppedForUnknown: false,
      };
    }

    const targetKey = buildTargetKey(input.mode, input.contextKey, input.action, input.stableTargetId);
    if (lastTargetKey === targetKey) {
      consecutive += 1;
    } else {
      lastTargetKey = targetKey;
      consecutive = 1;
    }

    const stalled = consecutive >= threshold;
    return {
      stalled,
      consecutiveNoChange: consecutive,
      threshold,
      outcomeState: input.outcome.state,
      stoppedForUnknown: false,
      ...(stalled ? { reason: "repeated_no_change" as const } : {}),
    };
  };

  return {
    record,
    reset,
    get threshold() {
      return threshold;
    },
    get consecutiveNoChange() {
      return consecutive;
    },
    get halted() {
      return halted;
    },
  };
}

export type DesktopStallDetector = ReturnType<typeof createDesktopStallDetector>;
