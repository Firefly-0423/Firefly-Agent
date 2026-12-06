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
  getDriver: () => ComputerUseDriver | null | undefined;
  shortcut: ShortcutRegistrar;
  accelerator?: string;
  banner?: BannerStopHandle;
  now?: () => number;
  onStopped?: (result: EmergencyStopResult) => void;
}

export const DEFAULT_EMERGENCY_STOP_ACCELERATOR = "Alt+Shift+X";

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
  private readonly getDriver: () => ComputerUseDriver | null | undefined;
  private readonly shortcut: ShortcutRegistrar;
  private accelerator: string;
  private banner?: BannerStopHandle;
  private readonly now: () => number;
  private readonly onStopped?: (result: EmergencyStopResult) => void;

  private shortcutRegistered = false;
  private inFlightStop: Promise<EmergencyStopResult> | null = null;

  constructor(options: EmergencyStopControllerOptions) {
    this.gate = options.gate;
    this.getDriver = options.getDriver;
    this.shortcut = options.shortcut;
    this.accelerator = options.accelerator ?? DEFAULT_EMERGENCY_STOP_ACCELERATOR;
    this.banner = options.banner;
    this.now = options.now ?? (() => performance.now());
    this.onStopped = options.onStopped;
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
        // Step 2: Cancel in-flight request.
        await driver.cancel().catch(() => undefined);
        // Step 3: End lease & reap driver process tree. A cleanup that throws is reported as unconfirmed, never as stopped.
        report = await driver.emergencyStop().catch((): StopReport => ({ generation, processExited: false, processTreeReaped: false }));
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
    this.unregisterShortcut();
    await this.trigger("quit");
  }
}
