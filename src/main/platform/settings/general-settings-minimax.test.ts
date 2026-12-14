import { describe, expect, it, vi } from "vitest";
import type { GeneralSettings } from "./general-settings";
import { syncVolcanoSearchMcp } from "../../features/settings/general-settings-lifecycle";
const addServer = vi.hoisted(() => vi.fn());
vi.mock("../../agent/mcp/mcp-manager", () => ({ addMcpServer:addServer }));
vi.mock("electron", () => ({ nativeImage: {}, app: { setLoginItemSettings: vi.fn() } }));
vi.mock("../../base/identity/locale-context", () => ({ updateLocaleContext: vi.fn() }));
vi.mock("../windows/window-state", () => ({ setGetCurrentAppIconPath: vi.fn() }));
vi.mock("../windows/broadcast", () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock("../windows/app-icon", () => ({ getAppIconPath: vi.fn() }));
vi.mock("../../model/config/model-settings", () => ({ getPublicModelConfig: vi.fn(), loadModelSettings: vi.fn() }));
vi.mock("../../agent/tools/tool-registration", () => ({ syncBuiltInToolToggles: vi.fn() }));
describe("MiniMax settings use the host tools rather than launching an MCP", () => {
  it("accepts a synthetically configured key without launching or handing it to any MCP", async () => {
    await expect(syncVolcanoSearchMcp({ searchEngine: "minimax", searchMinimaxKey: " synthetic-fixture " } as GeneralSettings))
      .resolves.toEqual({ mcpSyncResult: "host_ready" });
    expect(addServer).not.toHaveBeenCalled();
  });
  it("reports a missing key and leaves unrelated search backends alone", async () => {
    await expect(syncVolcanoSearchMcp({ searchEngine:"minimax",searchMinimaxKey:"" } as GeneralSettings))
      .resolves.toMatchObject({ mcpSyncResult: expect.stringMatching(/^key_invalid:/) });
    await expect(syncVolcanoSearchMcp({ searchEngine:"off",searchMinimaxKey:"synthetic-fixture" } as GeneralSettings))
      .resolves.toEqual({ mcpSyncResult:"no_change" });
    expect(addServer).not.toHaveBeenCalled();
  });
});
