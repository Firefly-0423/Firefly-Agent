import { describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc-channels";
import { createPluginsApi, type PluginsIpcRenderer } from "./plugins";

describe("createPluginsApi", () => {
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
