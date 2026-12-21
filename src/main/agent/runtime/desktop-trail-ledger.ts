import { sensitive } from "../../platform/computer-use/desktop-action";
import type { CuaRouteTier } from "../../platform/computer-use/cua-route-advisor";

export type TrailMode = "foreground" | "background";

export type TrailActionKind =
  | "observe"
  | "select_window"
  | "click"
  | "double_click"
  | "right_click"
  | "type"
  | "key"
  | "scroll"
  | "move"
  | "drag"
  | "wheel"
  | "finish"
  | "apply_private_click";

export type TrailOutcomeState =
  | "observed"
  | "closed"
  | "rejected"
  | "cancelled"
  | "confirmed"
  | "delivered"
  | "unknown"
  | "background_unavailable"
  | "foreground_unavailable";

export interface TrailCoords {
  readonly x: number;
  readonly y: number;
  readonly toX?: number;
  readonly toY?: number;
}

/**
 * Non-sensitive structured receipt for a single desktop control step.
 * Red dot is a receipt, not permission to persist screenshots.
 * Never includes typed text, sensitive key names, elementRef tokens, or images.
 */
export interface DesktopTrailEntry {
  readonly step: number;
  readonly timestamp: number;
  readonly mode: TrailMode;
  readonly actionKind: TrailActionKind;
  readonly coords?: TrailCoords;
  readonly targetRole?: string;
  readonly outcomeState: TrailOutcomeState;
  readonly verification?: "exact_text_readback";
  readonly stalled?: boolean;
}

export interface DesktopTrailSummary {
  readonly runId: string;
  readonly mode: TrailMode;
  readonly routeTier?: CuaRouteTier;
  readonly totalSteps: number;
  readonly lastStep: DesktopTrailEntry;
  readonly entries: readonly DesktopTrailEntry[];
  readonly stalled: boolean;
  readonly unknownCount: number;
}

export interface DesktopTrailEntryInput {
  step: number;
  timestamp?: number;
  mode?: TrailMode;
  actionKind: TrailActionKind;
  coords?: TrailCoords;
  targetRole?: string;
  outcomeState: TrailOutcomeState;
  verification?: "exact_text_readback";
  stalled?: boolean;
}

export interface DesktopReplaySinkRecord {
  readonly step: number;
  readonly timestamp: number;
  readonly mode: TrailMode;
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly expiresAt: number;
}

/**
 * Optional explicitly-enabled local screenshot replay sink.
 * Must enforce localOnly: true and a finite positive ttlMs.
 */
export interface DesktopReplaySink {
  readonly localOnly: true;
  readonly ttlMs: number;
  write(record: DesktopReplaySinkRecord): void | Promise<void>;
}

export interface DesktopReplayFrameInput {
  step: number;
  timestamp?: number;
  mode?: TrailMode;
  png: Buffer;
  width: number;
  height: number;
  /** True for private observation / independent private frames. Always rejected. */
  isPrivate: boolean;
  /** True for frames flagged as containing sensitive content. Always rejected. */
  isSensitive: boolean;
}

export interface DesktopTrailLedgerOptions {
  runId: string;
  mode: TrailMode;
  routeTier?: CuaRouteTier;
  maxEntries?: number;
  now?: () => number;
  /** Disabled by default: zero screenshot persistence unless explicitly enabled with a valid localOnly sink. */
  replay?: {
    enabled: true;
    sink: DesktopReplaySink;
  };
}

const DEFAULT_MAX_ENTRIES = 100;

function sanitizeCoords(coords: TrailCoords | undefined): TrailCoords | undefined {
  if (!coords) return undefined;
  if (!Number.isFinite(coords.x) || !Number.isFinite(coords.y)) return undefined;
  const out: { x: number; y: number; toX?: number; toY?: number } = {
    x: Math.trunc(coords.x),
    y: Math.trunc(coords.y),
  };
  if (typeof coords.toX === "number" && Number.isFinite(coords.toX)) out.toX = Math.trunc(coords.toX);
  if (typeof coords.toY === "number" && Number.isFinite(coords.toY)) out.toY = Math.trunc(coords.toY);
  return Object.freeze(out);
}

function sanitizeRole(role: string | undefined): string | undefined {
  if (typeof role !== "string") return undefined;
  const trimmed = role.trim();
  if (!trimmed || trimmed.length > 64 || sensitive(trimmed)) return undefined;
  return trimmed;
}

function isValidReplaySink(sink: DesktopReplaySink | undefined): sink is DesktopReplaySink {
  return (
    !!sink &&
    sink.localOnly === true &&
    typeof sink.ttlMs === "number" &&
    Number.isFinite(sink.ttlMs) &&
    sink.ttlMs > 0 &&
    typeof sink.write === "function"
  );
}

function safeInvoke(fn: () => unknown): void {
  try {
    const result = fn();
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Logging/replay failures are strictly contained and must never trigger input retries.
  }
}

export function createDesktopTrailLedger(options: DesktopTrailLedgerOptions) {
  const now = options.now ?? Date.now;
  const maxEntries =
    typeof options.maxEntries === "number" && Number.isInteger(options.maxEntries) && options.maxEntries > 0
      ? options.maxEntries
      : DEFAULT_MAX_ENTRIES;
  const replaySink = options.replay?.enabled === true && isValidReplaySink(options.replay.sink)
    ? options.replay.sink
    : undefined;

  const entries: DesktopTrailEntry[] = [];
  let totalSteps = 0;
  let unknownCount = 0;
  let stalledAny = false;

  const record = (input: DesktopTrailEntryInput): DesktopTrailEntry => {
    const coords = sanitizeCoords(input.coords);
    const targetRole = sanitizeRole(input.targetRole);
    const entry: DesktopTrailEntry = Object.freeze({
      step: Math.max(0, Math.trunc(input.step)),
      timestamp: typeof input.timestamp === "number" && Number.isFinite(input.timestamp) ? input.timestamp : now(),
      mode: input.mode ?? options.mode,
      actionKind: input.actionKind,
      ...(coords ? { coords } : {}),
      ...(targetRole ? { targetRole } : {}),
      outcomeState: input.outcomeState,
      ...(input.verification === "exact_text_readback" ? { verification: "exact_text_readback" as const } : {}),
      ...(input.stalled === true ? { stalled: true } : {}),
    });

    totalSteps += 1;
    if (entry.outcomeState === "unknown") unknownCount += 1;
    if (entry.stalled === true) stalledAny = true;

    entries.push(entry);
    if (entries.length > maxEntries) entries.shift();
    return entry;
  };

  /**
   * Explicitly records a screenshot to the local replay sink if configured.
   * Returns false by default (zero screenshot persistence) and always rejects private/sensitive frames.
   * Any sink error or rejection is safely swallowed without throwing or triggering retries.
   */
  const recordReplayFrame = (frame: DesktopReplayFrameInput): boolean => {
    if (!replaySink) return false;
    if (frame.isPrivate || frame.isSensitive) return false;
    if (!frame.png || frame.png.length === 0 || frame.width <= 0 || frame.height <= 0) return false;
    const timestamp = typeof frame.timestamp === "number" && Number.isFinite(frame.timestamp) ? frame.timestamp : now();
    const recordPayload: DesktopReplaySinkRecord = Object.freeze({
      step: Math.max(0, Math.trunc(frame.step)),
      timestamp,
      mode: frame.mode ?? options.mode,
      png: frame.png,
      width: frame.width,
      height: frame.height,
      expiresAt: timestamp + replaySink.ttlMs,
    });
    safeInvoke(() => replaySink.write(recordPayload));
    return true;
  };

  const summary = (): DesktopTrailSummary | undefined => {
    if (entries.length === 0) return undefined;
    const snapshot = entries.map(e => Object.freeze({ ...e }));
    return Object.freeze({
      runId: options.runId,
      mode: options.mode,
      ...(options.routeTier ? { routeTier: options.routeTier } : {}),
      totalSteps,
      lastStep: snapshot[snapshot.length - 1]!,
      entries: Object.freeze(snapshot),
      stalled: stalledAny,
      unknownCount,
    });
  };

  const emitSummary = (callback?: (summary: DesktopTrailSummary) => void): void => {
    if (!callback) return;
    const current = summary();
    if (!current) return;
    safeInvoke(() => callback(current));
  };

  return {
    record,
    recordReplayFrame,
    summary,
    emitSummary,
    get replayEnabled() {
      return replaySink !== undefined;
    },
    get totalSteps() {
      return totalSteps;
    },
  };
}

export type DesktopTrailLedger = ReturnType<typeof createDesktopTrailLedger>;
