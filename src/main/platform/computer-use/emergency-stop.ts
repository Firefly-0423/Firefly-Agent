import type { ComputerUseDriver, StopReport } from "./driver";
import type { ComputerUseLeaseGate, GateRevocationReason } from "./lease-gate";

export type EmergencyStopSource = "shortcut" | "banner" | "quit" | "lock-screen" | "session-switch" | "driver-error" | "settings";

export interface ShortcutRegistrar {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface BannerStopHandle {
  isAlive(): boolean;
  setStoppedConfirmed(report: StopReport): void;
  setStopping?(): void;
  setStopManualRequired?(processName: string): void;
}

export interface EmergencyStopResult {
  source: EmergencyStopSource;
  generation: number;
  report: StopReport;
  revokeDurationMs: number;
  processExitDurationMs: number;
}

export interface EmergencyStopControllerOptions {
  gate: ComputerUseLeaseGate;
  getDriver: () => Pick<ComputerUseDriver, "cancel" | "emergencyStop"> | null | undefined;
  shortcut: ShortcutRegistrar;
  accelerator?: string;
  banner?: BannerStopHandle;
  now?: () => number;
  onStopped?: (result: EmergencyStopResult) => void;
  onRecovered?: (result: EmergencyStopResult) => void;
  /**
   * How long Main keeps terminating and watching an unconfirmed process tree before
   * instructing the user to end it manually. Default 10s covers transient Windows handle
   * rundown while surfacing genuinely stuck processes promptly.
   */
  recoveryTimeoutMs?: number;
  recoveryPollIntervalMs?: number;
  defaultProcessName?: string;
}

export const DEFAULT_EMERGENCY_STOP_ACCELERATOR = "Alt+Shift+X";
export const DEFAULT_STOP_RECOVERY_TIMEOUT_MS = 10_000;
export const DEFAULT_STOP_RECOVERY_POLL_MS = 250;

function mapSourceToRevocationReason(source: EmergencyStopSource): GateRevocationReason {
  switch (source) {
    case "quit":
      return "app-quit";
    case "lock-screen":
      return "lock-screen";
    case "session-switch":
      return "session-switch";
    case "driver-error":
      return "driver-error";
    case "settings":
      return "settings-tightened";
    case "shortcut":
    case "banner":
      return "emergency-stop";
  }
}

/**
 * Single Main-process emergency stop path shared by globalShortcut, stop banner,
 * power/session events, and app shutdown coordinator.
 */
export class ComputerUseEmergencyStopController {
  private readonly gate: ComputerUseLeaseGate;
  private readonly getDriver: () => Pick<ComputerUseDriver, "cancel" | "emergencyStop"> | null | undefined;
  private readonly shortcut: ShortcutRegistrar;
  private accelerator: string;
  private banner?: BannerStopHandle;
  private readonly now: () => number;
  private readonly onStopped?: (result: EmergencyStopResult) => void;
  private readonly onRecovered?: (result: EmergencyStopResult) => void;
  private readonly recoveryTimeoutMs: number;
  private readonly recoveryPollIntervalMs: number;
  private readonly defaultProcessName: string;

  private shortcutRegistered = false;
  private inFlightStop: Promise<EmergencyStopResult> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryInFlight = false;
  private disposed = false;

  constructor(options: EmergencyStopControllerOptions) {
    this.gate = options.gate;
    this.getDriver = options.getDriver;
    this.shortcut = options.shortcut;
    this.accelerator = options.accelerator ?? DEFAULT_EMERGENCY_STOP_ACCELERATOR;
    this.banner = options.banner;
    this.now = options.now ?? (() => performance.now());
    this.onStopped = options.onStopped;
    this.onRecovered = options.onRecovered;
    this.recoveryTimeoutMs = options.recoveryTimeoutMs ?? DEFAULT_STOP_RECOVERY_TIMEOUT_MS;
    this.recoveryPollIntervalMs = options.recoveryPollIntervalMs ?? DEFAULT_STOP_RECOVERY_POLL_MS;
    this.defaultProcessName = options.defaultProcessName ?? "cua-driver.exe";
  }

  private clearRecoveryWatch(): void {
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private startRecoveryWatch(
    source: EmergencyStopSource,
    generation: number,
    revokedAt: number,
    initialReport: StopReport,
  ): void {
    this.clearRecoveryWatch();
    if (this.disposed) return;

    let lastProcessName = initialReport.remainingProcessName ?? this.defaultProcessName;
    const startedWatchAt = this.now();

    const scheduleNext = () => {
      if (this.disposed) return;
      this.recoveryTimer = setTimeout(() => {
        this.recoveryTimer = null;
        void tick();
      }, this.recoveryPollIntervalMs);
    };

    const tick = async () => {
      if (this.disposed || this.recoveryInFlight) return;
      this.recoveryInFlight = true;
      try {
        const driver = this.getDriver();
        if (!driver) {
          const confirmed: StopReport = { generation, processExited: true, processTreeReaped: true };
          this.banner?.setStoppedConfirmed(confirmed);
          this.onRecovered?.({
            source,
            generation,
            report: confirmed,
            revokeDurationMs: 0,
            processExitDurationMs: Math.max(0, this.now() - revokedAt),
          });
          return;
        }
        const report = await driver.emergencyStop().catch(
          (): StopReport => ({ generation, processExited: false, processTreeReaped: false, remainingProcessName: lastProcessName }),
        );
        if (report.remainingProcessName) {
          lastProcessName = report.remainingProcessName;
        }
        if (report.processExited && report.processTreeReaped) {
          this.banner?.setStoppedConfirmed(report);
          this.onRecovered?.({
            source,
            generation,
            report,
            revokeDurationMs: 0,
            processExitDurationMs: Math.max(0, this.now() - revokedAt),
          });
          return;
        }
        if (this.now() - startedWatchAt >= this.recoveryTimeoutMs) {
          this.banner?.setStopManualRequired?.(lastProcessName);
          return;
        }
        scheduleNext();
      } finally {
        this.recoveryInFlight = false;
      }
    };

    if (this.recoveryTimeoutMs <= 0) {
      this.banner?.setStopManualRequired?.(lastProcessName);
      return;
    }
    scheduleNext();
  }

  attachBanner(banner: BannerStopHandle): void {
    this.banner = banner;
  }

  registerShortcut(accelerator = this.accelerator): boolean {
    if (this.shortcutRegistered) {
      try {
        this.shortcut.unregister(this.accelerator);
      } catch {
        // Ignore unregister failures when replacing shortcut.
      }
      this.shortcutRegistered = false;
    }
    this.accelerator = accelerator;
    if (!accelerator.trim()) {
      return false;
    }
    try {
      this.shortcutRegistered = this.shortcut.register(accelerator, () => {
        void this.trigger("shortcut");
      });
    } catch {
      this.shortcutRegistered = false;
    }
    return this.shortcutRegistered;
  }

  unregisterShortcut(): void {
    if (!this.shortcutRegistered) return;
    try {
      this.shortcut.unregister(this.accelerator);
    } catch {
      // Ignore unregister failures during teardown.
    } finally {
      this.shortcutRegistered = false;
    }
  }

  isShortcutRegistered(): boolean {
    return this.shortcutRegistered;
  }

  isBannerAlive(): boolean {
    return Boolean(this.banner?.isAlive());
  }

  /**
   * §4.2 / §4.3: If emergency shortcut registration fails or the stop banner is not alive,
   * input permission cannot be granted.
   */
  isInputAvailable(): boolean {
    return this.gate.isEnabled() && this.gate.isInputEnabled() && this.shortcutRegistered && this.isBannerAlive();
  }

  /**
   * Unified stop sequence:
   * 1. Close gate (bump generation & end lease) synchronously
   * 2. Cancel in-flight request
   * 3. Reap driver process tree via emergencyStop()
   * 4. Confirm stopped state to banner only after driver confirms no further dispatch
   */
  trigger(source: EmergencyStopSource): Promise<EmergencyStopResult> {
    if (this.inFlightStop) {
      return this.inFlightStop;
    }
    this.clearRecoveryWatch();
    const startedAt = this.now();
    const reason = mapSourceToRevocationReason(source);

    // Step 1: Close gate synchronously (bumps generation and ends active lease).
    const generation = this.gate.revoke(reason);
    const revokedAt = this.now();
    this.banner?.setStopping?.();

    const run = (async (): Promise<EmergencyStopResult> => {
      const driver = this.getDriver();
      let report: StopReport = { generation, processExited: true, processTreeReaped: true };
      if (driver) {
        // Step 2 & 3: Cancel in-flight request and immediately reap driver process tree without waiting ~2s for MCP stdio EOF.
        const cancelPromise = driver.cancel().catch(() => undefined);
        report = await driver.emergencyStop().catch((): StopReport => ({ generation, processExited: false, processTreeReaped: false }));
        await cancelPromise;
      }
      const exitedAt = this.now();
      const result: EmergencyStopResult = {
        source,
        generation,
        report,
        revokeDurationMs: Math.max(0, revokedAt - startedAt),
        processExitDurationMs: Math.max(0, exitedAt - revokedAt),
      };
      // Step 4: Only after driver confirms no further dispatch does banner show 已停止.
      this.banner?.setStoppedConfirmed(report);
      this.onStopped?.(result);
      if ((!report.processExited || !report.processTreeReaped) && source !== "quit" && !this.disposed) {
        this.startRecoveryWatch(source, generation, revokedAt, report);
      }
      return result;
    })().finally(() => {
      if (this.inFlightStop === run) {
        this.inFlightStop = null;
      }
    });

    this.inFlightStop = run;
    return run;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearRecoveryWatch();
    this.unregisterShortcut();
    await this.trigger("quit");
  }
}
