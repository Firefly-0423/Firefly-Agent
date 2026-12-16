import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { IPC } from "../../../../shared/ipc-channels";
import { wrapPluginActivationError } from "../../../../shared/plugin-activation-error";
import { notifyPluginOverviewChanged, registerPluginManagementIpc } from "./plugin-management-ipc";
import { PLUGIN_MANAGEMENT_FORBIDDEN } from "./plugin-management-ipc-guard";

const state = vi.hoisted(() => ({ isDev: true }));
vi.mock("../../../base/identity/env", () => ({ get isDev() { return state.isDev; } }));
vi.mock("electron", () => ({ app: { getAppPath: () => "E:\\app" } }));

function fakeHost(url = "http://localhost:5173/react/"): WebContents {
  const mainFrame = { url };
  return {
    isDestroyed: () => false,
    mainFrame,
    send: vi.fn(),
  } as unknown as WebContents;
}

function eventFrom(host: WebContents): IpcMainInvokeEvent {
  return {
    sender: host,
    senderFrame: (host as unknown as { mainFrame: unknown }).mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

describe("notifyPluginOverviewChanged", () => {
  it("does not build an overview when there is no live receiving window", () => {
    const closed = { ...fakeHost(), isDestroyed: () => true } as unknown as WebContents;
    const listCachedPlugins = vi.fn(() => []);
    const listPendingCleanups = vi.fn(() => []);
    notifyPluginOverviewChanged({ listCachedPlugins, listPendingCleanups }, {
      getManagementHost: () => null,
      getPanelHost: () => closed,
    });
    expect(listCachedPlugins).not.toHaveBeenCalled();
    expect(listPendingCleanups).not.toHaveBeenCalled();
    expect(closed.send).not.toHaveBeenCalled();
  });
});

describe("registerPluginManagementIpc", () => {
  let handlers: Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>;
  let chatHost: WebContents;
  let controller: {
    listCachedPlugins: ReturnType<typeof vi.fn>;
    listPlugins: ReturnType<typeof vi.fn>;
    refreshPluginSnapshot: ReturnType<typeof vi.fn>;
    enablePlugin: ReturnType<typeof vi.fn>;
    disablePlugin: ReturnType<typeof vi.fn>;
    grantPermission: ReturnType<typeof vi.fn>;
    revokePermission: ReturnType<typeof vi.fn>;
    setModelRateLimit: ReturnType<typeof vi.fn>;
    importFromPath: ReturnType<typeof vi.fn>;
    uninstallPlugin: ReturnType<typeof vi.fn>;
    openPluginWindow: ReturnType<typeof vi.fn>;
  };
  let selectPluginPackage: ReturnType<typeof vi.fn>;
  let selectPluginFolder: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    handlers = new Map();
    chatHost = fakeHost();
    controller = {
      listCachedPlugins: vi.fn(() => []),
      listPlugins: vi.fn(async () => []),
      refreshPluginSnapshot: vi.fn(async () => {}),
      enablePlugin: vi.fn(async () => ({} as never)),
      disablePlugin: vi.fn(async () => ({} as never)),
      grantPermission: vi.fn(() => ({} as never)),
      revokePermission: vi.fn(() => ({} as never)),
      setModelRateLimit: vi.fn(() => ({} as never)),
      importFromPath: vi.fn(async () => ({ ok: true as const, installation: "committed" as const, activation: "not-requested" as const, plugin: { id: "dev.firefly.a", name: "A", version: "1.0.0" } })),
      uninstallPlugin: vi.fn(async () => ({ ok: true, uninstalled: true, cleanup: { secrets: "kept", data: "kept" } })),
      openPluginWindow: vi.fn(async () => undefined),
    };
    selectPluginPackage = vi.fn(async () => "C:\\pkg.ffplugin");
    selectPluginFolder = vi.fn(async () => "C:\\plugin-dir");
    registerPluginManagementIpc({
      ipc: { handle: (channel, fn) => { handlers.set(channel, fn as never); } },
      hosts: { getManagementHost: () => chatHost, getPanelHost: () => null },
      controller: controller as never,
      selectPluginPackage: selectPluginPackage as never,
      selectPluginFolder: selectPluginFolder as never,
    });
  });

  it("rejects untrusted senders before touching controller or dialogs", async () => {
    const evilEvent = eventFrom(fakeHost("http://localhost:5173/"));
    for (const channel of [
      IPC.PLUGINS_SET_ENABLED,
      IPC.PLUGINS_SET_PERMISSION,
      IPC.PLUGINS_SET_MODEL_RATE_LIMIT,
      IPC.PLUGINS_IMPORT_ZIP,
      IPC.PLUGINS_IMPORT_FOLDER,
      IPC.PLUGINS_UNINSTALL,
    ]) {
      const res = await handlers.get(channel)!(evilEvent, "dev.firefly.a", true);
      expect(res).toEqual({ ok: false, error: PLUGIN_MANAGEMENT_FORBIDDEN });
    }
    expect(controller.enablePlugin).not.toHaveBeenCalled();
    expect(selectPluginPackage).not.toHaveBeenCalled();
    expect(selectPluginFolder).not.toHaveBeenCalled();
  });

  it("returns the plugin's own message when enabling fails with an ordinary error", async () => {
    controller.enablePlugin.mockRejectedValueOnce(wrapPluginActivationError(new Error("activation fails on purpose")));
    const result = await handlers.get(IPC.PLUGINS_SET_ENABLED)!(eventFrom(chatHost), "dev.firefly.a", true, "a".repeat(64));
    expect(result).toMatchObject({ ok: false, error: "插件自身报错：activation fails on purpose" });
  });

  it.each([
    ["spaced Windows path", "cannot read C:\\Users\\Jane Doe\\Secret Dir\\token.json"],
    ["single-segment POSIX path", "cannot read /janedoe"],
    ["home-relative path", "cannot read ~\\Secret Dir\\token.json"],
  ])("does not leak path fragments from a failed enable (%s)", async (_name, message) => {
    controller.enablePlugin.mockRejectedValueOnce(wrapPluginActivationError(new Error(message)));
    const result = (await handlers.get(IPC.PLUGINS_SET_ENABLED)!(eventFrom(chatHost), "dev.firefly.a", true, "a".repeat(64))) as { error: string };
    expect(result.error).toBe("插件自身报错：cannot read <路径>");
    expect(result.error).not.toMatch(/Jane|Doe|Secret|token|janedoe/);
  });

  it("does not echo a raw host error when enabling fails", async () => {
    controller.enablePlugin.mockRejectedValueOnce(new Error("ENOENT C:\\Users\\Jane Doe\\main.mjs"));
    const result = (await handlers.get(IPC.PLUGINS_SET_ENABLED)!(eventFrom(chatHost), "dev.firefly.a", true, "a".repeat(64))) as { error: string };
    expect(result.error).toBe("插件启动失败");
  });

  it("forwards package/folder imports, permissions, rate limit, and selective uninstall options", async () => {
    const trusted = eventFrom(chatHost);

    await handlers.get(IPC.PLUGINS_IMPORT_ZIP)!(trusted);
    expect(selectPluginPackage).toHaveBeenCalledTimes(1);
    expect(controller.importFromPath).toHaveBeenCalledWith("C:\\pkg.ffplugin");

    await handlers.get(IPC.PLUGINS_IMPORT_FOLDER)!(trusted);
    expect(selectPluginFolder).toHaveBeenCalledTimes(1);
    expect(controller.importFromPath).toHaveBeenCalledWith("C:\\plugin-dir");

    await handlers.get(IPC.PLUGINS_SET_PERMISSION)!(trusted, "dev.firefly.a", "secrets", false);
    expect(controller.revokePermission).toHaveBeenCalledWith("dev.firefly.a", "secrets");
    await handlers.get(IPC.PLUGINS_SET_PERMISSION)!(trusted, "dev.firefly.a", "secrets", true);
    expect(controller.grantPermission).toHaveBeenCalledWith("dev.firefly.a", "secrets");

    await handlers.get(IPC.PLUGINS_SET_MODEL_RATE_LIMIT)!(trusted, "dev.firefly.a", 30);
    expect(controller.setModelRateLimit).toHaveBeenCalledWith("dev.firefly.a", 30);

    const uninstallRes = await handlers.get(IPC.PLUGINS_UNINSTALL)!(trusted, "dev.firefly.a", { deleteSecrets: false, deleteData: true });
    expect(controller.uninstallPlugin).toHaveBeenCalledWith("dev.firefly.a", { deleteSecrets: false, deleteData: true });
    expect(uninstallRes).toMatchObject({
      ok: true,
      cleanup: { secrets: "kept", data: "kept" },
    });

    await expect(handlers.get(IPC.PLUGINS_OPEN)!(trusted, "dev.firefly.a")).resolves.toEqual({ ok: true });
    expect(controller.openPluginWindow).toHaveBeenCalledWith("dev.firefly.a");
  });

  describe("local replacement confirmation", () => {
    const replace = {
      current: { name: "Old", version: "1.0.0", origin: "market", enabled: true, native: false, grantedPermissions: [] },
      incoming: { name: "New", version: "2.0.0", origin: "local", native: false, permissions: [], tools: [] },
      addedPermissions: [],
      nativeEscalation: false,
      packageSha256: "a".repeat(64),
    };
    const needsConfirmation = { ok: false as const, installation: "needs-confirmation" as const, error: "replace?", replace };

    it("returns a one-time token with the summary and re-imports the same path only with the confirmed hash", async () => {
      const trusted = eventFrom(chatHost);
      controller.importFromPath.mockResolvedValueOnce(needsConfirmation);

      const asked = await handlers.get(IPC.PLUGINS_IMPORT_ZIP)!(trusted) as { confirmToken: string };
      expect(asked).toMatchObject({ ok: false, installation: "needs-confirmation", replace, confirmToken: expect.any(String) });
      expect(controller.importFromPath).toHaveBeenCalledTimes(1);

      await handlers.get(IPC.PLUGINS_IMPORT_ZIP)!(trusted, asked.confirmToken);
      expect(selectPluginPackage).toHaveBeenCalledTimes(1);
      expect(controller.importFromPath).toHaveBeenLastCalledWith("C:\\pkg.ffplugin", { confirmedReplacement: { sha256: replace.packageSha256 } });

      controller.importFromPath.mockClear();
      const reused = await handlers.get(IPC.PLUGINS_IMPORT_ZIP)!(trusted, asked.confirmToken);
      expect(reused).toMatchObject({ ok: false });
      expect(controller.importFromPath).not.toHaveBeenCalled();
    });

    it("rejects an unknown or malformed token without importing or opening a dialog", async () => {
      const trusted = eventFrom(chatHost);
      for (const token of ["nope", 42, {}]) {
        const res = await handlers.get(IPC.PLUGINS_IMPORT_FOLDER)!(trusted, token);
        expect(res).toMatchObject({ ok: false, error: expect.any(String) });
      }
      expect(controller.importFromPath).not.toHaveBeenCalled();
      expect(selectPluginFolder).not.toHaveBeenCalled();
    });

    it("forgets the older pending confirmation when a newer import asks", async () => {
      const trusted = eventFrom(chatHost);
      controller.importFromPath.mockResolvedValueOnce(needsConfirmation).mockResolvedValueOnce(needsConfirmation);
      const first = await handlers.get(IPC.PLUGINS_IMPORT_ZIP)!(trusted) as { confirmToken: string };
      await handlers.get(IPC.PLUGINS_IMPORT_FOLDER)!(trusted);
      controller.importFromPath.mockClear();

      const res = await handlers.get(IPC.PLUGINS_IMPORT_ZIP)!(trusted, first.confirmToken);
      expect(res).toMatchObject({ ok: false });
      expect(controller.importFromPath).not.toHaveBeenCalled();
    });
  });

  describe("P0-3C digest and re-approval IPC fields", () => {
    it("passes expectedSha256 to controller.enablePlugin and rejects missing or malformed digest", async () => {
      const trusted = eventFrom(chatHost);
      const sha = "b".repeat(64);
      await expect(handlers.get(IPC.PLUGINS_SET_ENABLED)!(trusted, "dev.test.p", true, sha)).resolves.toMatchObject({ ok: true });
      expect(controller.enablePlugin).toHaveBeenCalledWith("dev.test.p", { expectedSha256: sha });

      for (const badSha of [undefined, "", "   ", "abc", "g".repeat(64), 123]) {
        controller.enablePlugin.mockClear();
        await expect(handlers.get(IPC.PLUGINS_SET_ENABLED)!(trusted, "dev.test.p", true, badSha)).resolves.toMatchObject({
          ok: false,
          error: "启用插件必须提供有效的内容摘要，请刷新插件列表后重试",
        });
        expect(controller.enablePlugin).not.toHaveBeenCalled();
      }

      controller.disablePlugin.mockClear();
      await expect(handlers.get(IPC.PLUGINS_SET_ENABLED)!(trusted, "dev.test.p", false)).resolves.toMatchObject({ ok: true });
      expect(controller.disablePlugin).toHaveBeenCalledWith("dev.test.p");
    });

    it("publishes the refreshed display cache even if a cold notification reached the renderer first", async () => {
      const hosts = { getManagementHost: () => chatHost, getPanelHost: () => chatHost };
      const list = [

        {
          id: "dev.test.p",
          name: "P",
          version: "1.0.0",
          sdk: "^1.2.0",
          description: "",
          author: "",
          native: false,
          manifest: { schemaVersion: 1, id: "dev.test.p", name: "P", version: "1.0.0", main: "index.mjs", permissions: [] },
          enabled: false,
          status: "disabled",
          grantedPermissions: [],
          revision: 2,
          modelRateLimit: 10,
          origin: "market",
          sourceKind: "curated-market",
          installDir: "C:\\plugins\\dev.test.p\\1.0.0",
          contentSha256: "c".repeat(64),
          reapprovalRequired: true,
          hasSecrets: false,
          hasDataDir: false,
        },
      ];
      let finishRefresh!: () => void;
      controller.listPlugins.mockImplementationOnce(() => new Promise((resolve) => {
        finishRefresh = () => {
          controller.listCachedPlugins.mockReturnValue(list);
          resolve(list);
        };
      }));
      const listing = handlers.get(IPC.PLUGINS_LIST)!(eventFrom(chatHost));
      notifyPluginOverviewChanged(controller as never, hosts);
      expect(controller.listPlugins).toHaveBeenCalledTimes(1);
      const cached = await handlers.get(IPC.PLUGINS_LIST)!(eventFrom(chatHost), "cached");
      expect(cached).toEqual({ plugins: [], issues: [] });
      expect(controller.listPlugins).toHaveBeenCalledTimes(1);
      expect(chatHost.send).toHaveBeenCalledExactlyOnceWith(IPC.PLUGINS_CHANGED, { plugins: [], issues: [] });
      finishRefresh();
      const res = await listing as { plugins: Array<Record<string, unknown>> };
      expect(res.plugins[0]).toMatchObject({
        contentSha256: "c".repeat(64),
        reapprovalRequired: true,
      });
      expect(chatHost.send).toHaveBeenLastCalledWith(IPC.PLUGINS_CHANGED, res);
      expect(controller.listPlugins).toHaveBeenCalledTimes(1);
    });
  });
});
