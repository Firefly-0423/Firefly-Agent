import type { ComputerUseDriver, DriverResult } from "./driver";
import { SessionDriver } from "./session-driver";

/** Deterministic observation backend; shares the production public contract and input lockout. */
export function createFakeComputerUseDriver(options: { actionResult?: DriverResult<void> } = {}): ComputerUseDriver {
  const result = options.actionResult && structuredClone(options.actionResult);
  return new SessionDriver({
    probe: async () => ({ capabilities: result
      ? ["listApplications", "listWindows", "observe", "click", "typeText", "pressKey", "scroll"]
      : ["listApplications", "listWindows", "observe"], limitations: ["test-double"] }),
    applications: async () => [{ key: "fake-app", name: "Fixture", running: true }],
    windows: async () => [{ key: "fake-window", title: "Fixture" }],
    observe: async () => [{ role: "Button", name: "OK" }],
    close: async () => true,
    simulateAction: result ? () => structuredClone(result) : undefined,
  });
}
