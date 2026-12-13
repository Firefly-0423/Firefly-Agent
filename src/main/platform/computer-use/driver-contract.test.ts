import { afterEach, describe, expect, it } from "vitest";
import { createFakeComputerUseDriver } from "./fake-driver";
import { createCuaDriverForTesting } from "./cua-driver";
import type { ComputerUseDriver, DriverResult } from "./driver";
import path from "node:path";

export function value<T>(result: DriverResult<T>): T {
  expect(result.state).toBe("confirmed");
  if (result.state !== "confirmed") throw Error("Expected confirmed result");
  return result.value;
}

const drivers: ComputerUseDriver[] = [];
afterEach(async () => { await Promise.all(drivers.splice(0).map(driver => driver.close())); });
for (const [name, factory] of [
  ["fake", () => createFakeComputerUseDriver()],
  ["stdio", () => createCuaDriverForTesting({ command: process.execPath,
    args: [path.join(__dirname, "fixtures/server.cjs"), "normal"] })],
] as const) {
  describe(`${name} ComputerUseDriver contract`, () => {
    function create() { const driver = factory(); drivers.push(driver); return driver; }
    it("enumerates opaque refs, binds one window and projects bounded observation", async () => {
      const driver = create();
      expect(value(await driver.probe()).capabilities).toContain("observe");
      const apps = value(await driver.listApplications());
      const windows = value(await driver.listWindows());
      expect(apps).toHaveLength(1);
      expect(Object.keys(apps[0]).sort()).toEqual(["appRef", "name", "running"]);
      expect(windows).toHaveLength(1);
      expect(Object.keys(windows[0]).sort()).toEqual(["title", "windowRef"]);
      const session = value(await driver.open({ windowRef: windows[0].windowRef }));
      const observation = value(await driver.observe(session));
      expect(observation.nodes).toHaveLength(1);
      expect(observation.nodes[0]).toMatchObject({ role: "Button", name: "OK" });
      expect(JSON.stringify(observation)).not.toMatch(/native-secret|window_id|element_token|s00000001|raw-secret/);
    });
    it("rejects unknown windows, closed sessions and old generation snapshots", async () => {
      const driver = create();
      expect(await driver.open({ windowRef: "invented" })).toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
      const windows = value(await driver.listWindows());
      const session = value(await driver.open({ windowRef: windows[0].windowRef }));
      const observation = value(await driver.observe(session));
      await driver.close();
      expect(await driver.observe(session)).toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
      expect(await driver.click({ ...session, snapshotId: observation.snapshotId,
        elementRef: observation.nodes[0].elementRef!, permit: { id: "old", generation: session.generation } }))
        .toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
      const fresh = value(await driver.listWindows());
      const reopened = value(await driver.open({ windowRef: fresh[0].windowRef }));
      expect(reopened.generation).toBeGreaterThan(session.generation);
    });
    it("pre-aborted observation never creates a snapshot and emergency stop invalidates the session", async () => {
      const driver = create();
      const windows = value(await driver.listWindows());
      const session = value(await driver.open({ windowRef: windows[0].windowRef }));
      const controller = new AbortController(); controller.abort();
      expect(await driver.observe(session, controller.signal)).toEqual({ state: "rejected-not-delivered", reason: "cancelled" });
      expect(await driver.emergencyStop()).toMatchObject({ processExited: true });
      expect(await driver.observe(session)).toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
    });
    it("keeps the selected window usable across repeated enumeration", async () => {
      const driver = create();
      const first = value(await driver.listWindows());
      const selected = value(await driver.open({ windowRef: first[0].windowRef }));
      const second = value(await driver.listWindows());
      expect(second).toEqual(first);
      expect(value(await driver.observe(selected)).nodes[0].name).toBe("OK");
      expect(value(await driver.open({ windowRef: first[0].windowRef })).generation).toBe(selected.generation);
    });
  });
}

describe("fake action outcomes", () => {
  it.each([
    { state: "rejected-not-delivered", reason: "invalid-input" },
    { state: "delivered" },
    { state: "confirmed", value: undefined },
    { state: "unknown", reason: "disconnected" },
  ] as const)("simulates $state and consumes the single-use snapshot", async outcome => {
    const driver = createFakeComputerUseDriver({ actionResult: outcome }); drivers.push(driver);
    const windows = value(await driver.listWindows());
    const session = value(await driver.open({ windowRef: windows[0].windowRef }));
    const observation = value(await driver.observe(session));
    const target = { ...session, snapshotId: observation.snapshotId, elementRef: observation.nodes[0].elementRef!,
      permit: { id: "test-permit", generation: session.generation } };
    expect(await driver.click(target)).toEqual(outcome);
    expect(await driver.click(target)).toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
  });
});
