import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { ComputerUseLeaseGate, TargetWindowIdentity } from "./lease-gate";

const TAKEOVER_BIN = process.platform === "win32" ? "firefly-cua-takeover.exe" : "firefly-cua-takeover";

export type TakeoverReason =
  | "target-click"
  | "target-wheel"
  | "target-key"
  | "target-foreground"
  | "target-moved"
  | "target-minimized"
  | "target-closed"
  | "unknown-landing-point"
  | "unknown-source"
  | "desktop-unavailable"
  | "listener-down";

export type TakeoverSignal =
  | { kind: "mouse-move"; landingHwnd: string | null }
  | { kind: "click" | "wheel"; landingHwnd: string | null; injected?: boolean; isDriverEvent?: boolean }
  | { kind: "key"; focusedHwnd: string | null; injected?: boolean; isDriverEvent?: boolean }
  | { kind: "foreground" | "moved" | "minimized" | "closed"; hwnd: string | null }
  | { kind: "listener-down" };

export interface TakeoverClassification {
  takeover: boolean;
  reason?: TakeoverReason;
}

const VALID_TAKEOVER_REASONS = new Set<TakeoverReason>([
  "target-click",
  "target-wheel",
  "target-key",
  "target-foreground",
  "target-moved",
  "target-minimized",
  "target-closed",
  "unknown-landing-point",
  "unknown-source",
  "desktop-unavailable",
  "listener-down",
]);

function isUsableBinary(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    const stat = lstatSync(candidate);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveTakeoverListenerPath(options: {
  resourcesDirectory?: string;
  appPath?: string;
} = {}): string | null {
  if (process.platform !== "win32") return null;
  const candidates: string[] = [];
  if (options.resourcesDirectory) {
    candidates.push(path.join(options.resourcesDirectory, "bin", TAKEOVER_BIN));
  }
  if (options.appPath) {
    candidates.push(
      path.join(options.appPath, "resources", "bin", TAKEOVER_BIN),
      path.join(options.appPath, "native", "target", "release", TAKEOVER_BIN),
      path.join(options.appPath, "native", "target", "debug", TAKEOVER_BIN),
    );
  }
  for (const candidate of candidates) {
    if (isUsableBinary(candidate)) return candidate;
  }
  return null;
}

/**
 * Pure classifier mirroring `firefly-cua-takeover.rs` semantics (§4.2).
 */
export function classifyTakeoverSignal(
  signal: TakeoverSignal,
  targetHwnd: string,
): TakeoverClassification {
  switch (signal.kind) {
    case "listener-down":
      return { takeover: true, reason: "listener-down" };
    case "mouse-move":
      return { takeover: false };
    case "click":
    case "wheel": {
      if (signal.injected) {
        return signal.isDriverEvent ? { takeover: false } : { takeover: true, reason: "unknown-source" };
      }
      if (!signal.landingHwnd) {
        return { takeover: true, reason: "unknown-landing-point" };
      }
      if (signal.landingHwnd.toLowerCase() === targetHwnd.toLowerCase()) {
        return { takeover: true, reason: signal.kind === "wheel" ? "target-wheel" : "target-click" };
      }
      return { takeover: false };
    }
    case "key": {
      if (signal.injected) {
        return signal.isDriverEvent ? { takeover: false } : { takeover: true, reason: "unknown-source" };
      }
      if (!signal.focusedHwnd) {
        return { takeover: true, reason: "unknown-landing-point" };
      }
      if (signal.focusedHwnd.toLowerCase() === targetHwnd.toLowerCase()) {
        return { takeover: true, reason: "target-key" };
      }
      return { takeover: false };
    }
    case "foreground":
    case "moved":
    case "minimized":
    case "closed": {
      if (!signal.hwnd || signal.hwnd.toLowerCase() !== targetHwnd.toLowerCase()) {
        return { takeover: false };
      }
      switch (signal.kind) {
        case "foreground":
          return { takeover: true, reason: "target-foreground" };
        case "moved":
          return { takeover: true, reason: "target-moved" };
        case "minimized":
          return { takeover: true, reason: "target-minimized" };
        case "closed":
          return { takeover: true, reason: "target-closed" };
      }
    }
  }
}

export interface TakeoverMonitorOptions {
  gate: ComputerUseLeaseGate;
  binaryPath: string;
  targetHwnd: string;
  driverTag?: string;
  onTakeover?: (reason: TakeoverReason) => void;
  onInvalidateSnapshot?: () => void;
  spawnProcess?: (cmd: string, args: string[]) => ChildProcessWithoutNullStreams;
}

/**
 * Supervises the native target-window takeover listener.
 * On any takeover event or listener failure, immediately revokes the lease and invalidates the snapshot.
 */
export class TakeoverMonitor {
  private child: ChildProcessWithoutNullStreams | null = null;
  private exitObservation: Promise<void> = Promise.resolve();
  private stopped = false;
  private pausedByTakeover = false;
  private freshObservationRequired = false;
  private lastReason: TakeoverReason | null = null;
  private healthy = false;

  constructor(private readonly options: TakeoverMonitorOptions) {}

  isPaused(): boolean {
    return this.pausedByTakeover;
  }

  needsFreshObservation(): boolean {
    return this.freshObservationRequired;
  }

  isHealthy(): boolean {
    return this.healthy;
  }

  getLastReason(): TakeoverReason | null {
    return this.lastReason;
  }

  /**
   * Called after an explicit user resume + fresh observation succeeds.
   */
  markFreshObservationCompleted(): boolean {
    if (!this.healthy || this.stopped) return false;
    this.pausedByTakeover = false;
    this.freshObservationRequired = false;
    return true;
  }

  private triggerTakeover(reason: TakeoverReason): void {
    if (this.stopped || this.pausedByTakeover) return;
    this.pausedByTakeover = true;
    this.freshObservationRequired = true;
    this.healthy = false;
    this.lastReason = reason;
    this.options.onInvalidateSnapshot?.();
    this.options.gate.revoke("target-changed");
    this.options.onTakeover?.(reason);
  }

  async start(readyTimeoutMs = 3_000): Promise<{ ok: boolean; reason?: TakeoverReason }> {
    if (!isUsableBinary(this.options.binaryPath)) {
      this.triggerTakeover("listener-down");
      return { ok: false, reason: "listener-down" };
    }

    const args = ["--hwnd", this.options.targetHwnd];
    if (this.options.driverTag) {
      args.push("--driver-tag", this.options.driverTag);
    }

    const spawnFn =
      this.options.spawnProcess ??
      ((cmd: string, spawnArgs: string[]) =>
        spawn(cmd, spawnArgs, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));

    const child = spawnFn(this.options.binaryPath, args);
    this.child = child;
    this.exitObservation = new Promise(resolve => { child.once("close", () => resolve()); });
    this.stopped = false;

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (res: { ok: boolean; reason?: TakeoverReason }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const timer = setTimeout(() => {
        this.triggerTakeover("listener-down");
        finish({ ok: false, reason: "listener-down" });
      }, readyTimeoutMs);

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (this.stopped) return;
        try {
          const msg = JSON.parse(line) as { type?: string; reason?: string };
          if (msg.type === "ready") {
            this.healthy = true;
            finish({ ok: true });
            return;
          }
          if (msg.type === "takeover") {
            const reason = VALID_TAKEOVER_REASONS.has(msg.reason as TakeoverReason)
              ? (msg.reason as TakeoverReason)
              : "listener-down";
            this.triggerTakeover(reason);
            finish({ ok: false, reason });
            return;
          }
          this.triggerTakeover("listener-down");
          finish({ ok: false, reason: "listener-down" });
        } catch {
          this.triggerTakeover("listener-down");
          finish({ ok: false, reason: "listener-down" });
        }
      });

      child.once("error", () => {
        this.triggerTakeover("listener-down");
        finish({ ok: false, reason: "listener-down" });
      });

      child.once("exit", () => {
        rl.close();
        if (!this.stopped) {
          this.triggerTakeover("listener-down");
          finish({ ok: false, reason: "listener-down" });
        }
      });
    });
  }

  stop(): void {
    this.stopped = true;
    this.healthy = false;
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        // Ignore already-exited child.
      }
      this.child = null;
    }
  }

  async stopAndWait(timeoutMs = 1000): Promise<boolean> {
    this.stop();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.exitObservation.then(() => true), new Promise<false>(resolve => {
        timeout = setTimeout(() => resolve(false), timeoutMs);
      })]);
    } finally { clearTimeout(timeout); }
  }

  /**
   * Creates a `recheckBeforeDelivery` callback for `ComputerUseLeaseGate.dispatchAction`.
   */
  createRecheck(params: {
    getLiveWindow: () => TargetWindowIdentity | null;
    isRunActive: () => boolean;
  }): () => { currentWindow: TargetWindowIdentity | null; isRunActive: boolean; hardFloorBlocked: boolean } {
    return () => ({
      currentWindow: params.getLiveWindow(),
      isRunActive: params.isRunActive(),
      hardFloorBlocked: this.pausedByTakeover || this.freshObservationRequired || !this.healthy,
    });
  }
}
