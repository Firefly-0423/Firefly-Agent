import { describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc-channels";
import { createPluginsApi, type PluginsIpcRenderer } from "./plugins";

describe("createPluginsApi", () => {
  it("separates the scheduler's cache-only list from the plugin panel's disk refresh", async () => {
    const invoke = vi.fn().mockResolvedValue({ plugins: [] });
    const api = createPluginsApi({ invoke, on: vi.fn(), removeListener: vi.fn() });
    await api.list({ cached: true });
    await api.list();
    expect(invoke.mock.calls).toEqual([[IPC.PLUGINS_LIST, "cached"], [IPC.PLUGINS_LIST]]);
  });

  it("forwards expectedSha256 as the 3rd argument to IPC.PLUGINS_SET_ENABLED when provided", async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true });
    const ipcRenderer: PluginsIpcRenderer = {
      invoke,
      on: vi.fn(),
      removeListener: vi.fn(),
    };
    const api = createPluginsApi(ipcRenderer);
    const sha = "a".repeat(64);

    await api.setEnabled("dev.test.plugin", true, sha);
    expect(invoke).toHaveBeenCalledWith(IPC.PLUGINS_SET_ENABLED, "dev.test.plugin", true, sha);

    invoke.mockClear();
    await api.setEnabled("dev.test.plugin", false);
    expect(invoke).toHaveBeenCalledWith(IPC.PLUGINS_SET_ENABLED, "dev.test.plugin", false);
  });
});

it("only provides local package intake at the executable plugin boundary", () => {
  const bridge = createPluginsApi({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() });
  expect(Object.keys(bridge).filter(name => name.toLowerCase().includes("market"))).toEqual([]);
  expect(typeof bridge.importZip).toBe("function");
  expect(typeof bridge.importFolder).toBe("function");
});
