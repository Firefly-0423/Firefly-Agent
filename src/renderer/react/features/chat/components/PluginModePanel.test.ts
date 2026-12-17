// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PluginListEntry, PluginManagementApi } from "../../../../../shared/plugin-management";
import { PLUGIN_PERMISSIONS } from "../../../../../shared/plugin-manifest/types";
import { setUiLocale, t } from "../../../i18n";

const feedback = vi.hoisted(() => ({ confirm: vi.fn(), notice: vi.fn(), alert: vi.fn() }));
vi.mock("../../../components/feedback/FeedbackProvider", () => ({ useFeedback: () => feedback }));
import { PluginModePanel, permissionLabel, pluginToggleTarget } from "./PluginModePanel";

const installed = (patch: Partial<PluginListEntry> = {}): PluginListEntry => ({
  id: "archive-toolkit", name: "Archive toolkit", description: "Browse local archives", author: "Desk Tools",
  version: "4.2.0", entry: "dist/main.js", apiVersion: 2, source: "user", path: "D:\\Extensions\\archive-toolkit",
  defaultEnabled: false, configuredEnabled: true, enabled: true, status: "running", hasUnregister: true,
  canOpen: true, icon: "data:image/png;base64,AQID", revision: 1, modelRateLimit: 10,
  permissions: ["workspace.read", "model.run"], grantedPermissions: ["workspace.read"], ...patch,
});
function service(plugins: PluginListEntry[] = []): PluginManagementApi {
  return {
    list: vi.fn().mockResolvedValue({ plugins, issues: [] }),
    rescan: vi.fn().mockResolvedValue({ plugins, issues: [] }),
    setEnabled: vi.fn().mockResolvedValue({ ok: true }),
    setPermission: vi.fn().mockResolvedValue({ ok: true }),
    setModelRateLimit: vi.fn().mockResolvedValue({ ok: true }),
    open: vi.fn().mockResolvedValue({ ok: true }),
    uninstall: vi.fn().mockResolvedValue({ ok: true, overview: { plugins: [], issues: [] } }),
    importZip: vi.fn().mockResolvedValue({ ok: false, canceled: true }),
    importFolder: vi.fn().mockResolvedValue({ ok: false, canceled: true }),
  };
}
let root: Root, host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  feedback.confirm.mockReset().mockResolvedValue(true);
  feedback.notice.mockReset();
  feedback.alert.mockReset().mockResolvedValue(undefined);
  host = document.body.appendChild(document.createElement("main"));
  root = createRoot(host);
});
afterEach(async () => { await React.act(async () => root.unmount()); host.remove(); setUiLocale("zh-CN"); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const mount = async (api: PluginManagementApi) => React.act(async () => root.render(React.createElement(PluginModePanel, { api })));
const click = async (button: HTMLButtonElement) => React.act(async () => button.click());
const buttons = (selector = "button") => Array.from(host.querySelectorAll<HTMLButtonElement>(selector));
const actionButtons = () => buttons(".plugin-card-ui__actions button");
const names = () => Array.from(host.querySelectorAll(".plugin-card-ui__name"), node => node.textContent);
async function search(query: string) {
  const field = host.querySelector<HTMLInputElement>(".plugin-panel__search")!;
  expect(field).not.toBeNull();
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, query);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return names();
}

test("renders installed plugin identity, metadata and ordered action buttons", async () => {
  await mount(service([installed()]));
  for (const text of ["Archive toolkit", "Browse local archives", "开发者：Desk Tools"]) expect(host.textContent).toContain(text);
  expect(host.querySelector<HTMLImageElement>(".plugin-card-ui__icon img")?.src).toContain("data:image/png");
  expect(actionButtons().map(node => node.textContent?.trim())).toStrictEqual(["打开", "设置", "停用", "卸载"]);
});

test.each([false, true])("distinguishes pending restart from failed activation; failed=%s", async (failed) => {
  await mount(service([installed({ installedVersion: "4.6.0", selectedVersion: "4.2.0",
    activeVersion: failed ? null : "4.2.0", pendingVersion: "4.6.0", restartRequired: true,
    sourceKind: "local-zip", sourceId: "imported-archive", status: failed ? "failed" : "running",
    error: failed ? "Activation unavailable" : undefined })]));
  if (failed) {
    expect(host.textContent).toContain("当前进程未运行此插件");
    expect(host.textContent).not.toContain("当前运行版本不会被替换");
  } else {
    for (const text of ["已安装 4.6.0", "运行中 4.2.0", "待生效 4.6.0", "完整重启", "本地 ZIP"]) expect(host.textContent).toContain(text);
  }
});

test("hides interface actions for headless plugins and opens enable trust confirmation before enabling", async () => {
  const sha = "a".repeat(64);
  const api = service([installed({
    canOpen: false, configuredEnabled: false, enabled: false, status: "disabled", native: true,
    contentSha256: sha,
    tools: [{ name: "scan", title: "Scan", risk: ["read"], modes: ["chat"] }],
    context: [{ id: "repo", title: "Repo Info", modes: ["chat"], sources: ["files"] }],
    channels: [{ id: "alerts", title: "Alerts" }],
    permissions: ["workspace.read", "model.run"],
  })]);
  await mount(api);
  expect(actionButtons().map(node => node.textContent?.trim())).toStrictEqual(["设置", "启用", "卸载"]);
  await click(actionButtons()[1]);
  expect(api.setEnabled).not.toHaveBeenCalled();
  const dialog = host.querySelector('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  for (const text of [
    "启用即信任该插件的代码",
    "高风险警告",
    "native: true",
    "Scan (scan)",
    "Repo Info (repo)",
    "Alerts (alerts)",
    "读取工作区文件",
    "运行模型对话",
  ]) expect(dialog.textContent).toContain(text);
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "信任并启用")!;
  await click(confirmBtn);
  expect(api.setEnabled).toHaveBeenCalledExactlyOnceWith("archive-toolkit", true, sha);
  expect(api.list).toHaveBeenCalledTimes(2);
  expect(pluginToggleTarget(installed({ status: "failed" }))).toBe(true);
  expect(pluginToggleTarget(installed({ status: "disabled-fault" }))).toBe(true);
  expect(pluginToggleTarget(installed({ status: "enabled" }))).toBe(false);
  expect(pluginToggleTarget(installed({ status: "running" }))).toBe(false);
});

test("a running headless plugin exposes settings, disable, and uninstall", async () => {
  await mount(service([installed({ canOpen: false })]));
  expect(actionButtons().map(node => node.textContent?.trim())).toStrictEqual(["设置", "停用", "卸载"]);
});

test("protects built-in plugins from deletion", async () => {
  const api = service([installed({ source: "builtin" })]);
  await mount(api);
  const remove = actionButtons().at(-1)!;
  expect(remove.disabled).toBe(true);
  expect(remove.title).toBe("内置插件不可删除");
});

test.each([true, false])("uninstall dialog preserves secrets and data by default unless checked; deleteExtras=%s", async (deleteExtras) => {
  const api = service([installed()]);
  await mount(api);
  const remove = actionButtons().at(-1)!;
  expect(remove.disabled).toBe(false);
  await click(remove);
  expect(api.uninstall).not.toHaveBeenCalled();
  const dialog = host.querySelector('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  const checkboxes = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  expect(checkboxes).toHaveLength(2);
  expect(checkboxes.every(box => !box.checked)).toBe(true);
  if (deleteExtras) {
    await React.act(async () => { checkboxes[0].click(); checkboxes[1].click(); });
  }
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "卸载")!;
  await click(confirmBtn);
  if (deleteExtras) {
    expect(api.uninstall).toHaveBeenCalledExactlyOnceWith("archive-toolkit", { deleteSecrets: true, deleteData: true });
  } else {
    expect(api.uninstall).toHaveBeenCalledExactlyOnceWith("archive-toolkit");
  }
});

test("settings modal shows disabled-fault status, toggles permissions immediately, and validates 1..60 rate limit", async () => {
  const initial = installed({ status: "disabled-fault", error: "Activation timeout", revision: 2, modelRateLimit: 10 });
  const updated = installed({ status: "disabled-fault", revision: 3, grantedPermissions: ["workspace.read", "model.run"], modelRateLimit: 25 });
  const api = service([initial]);
  vi.mocked(api.setPermission!).mockResolvedValue({ ok: true, overview: { plugins: [updated], issues: [] } });
  vi.mocked(api.setModelRateLimit!).mockResolvedValue({ ok: true, overview: { plugins: [updated], issues: [] } });

  await mount(api);
  expect(host.textContent).toContain("已停用（异常）");
  const settingsBtn = actionButtons().find(b => b.textContent?.includes("设置"))!;
  await click(settingsBtn);

  const dialog = host.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("已停用（异常）");
  expect(dialog.textContent).toContain("配置修订：r2");
  const permBoxes = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  expect(permBoxes.map(b => b.checked)).toStrictEqual([true, false]);

  await React.act(async () => { permBoxes[1].click(); });
  expect(api.setPermission).toHaveBeenCalledExactlyOnceWith("archive-toolkit", "model.run", true);
  expect(host.querySelector('[role="dialog"]')!.textContent).toContain("配置修订：r3");

  const rateInput = host.querySelector<HTMLInputElement>("#plugin-rate-limit-input")!;
  const saveRateBtn = Array.from(host.querySelector('[role="dialog"]')!.querySelectorAll("button"))
    .find(b => b.textContent === "应用限制")!;

  await React.act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(rateInput, "61");
    rateInput.dispatchEvent(new Event("input", { bubbles: true }));
    rateInput.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(saveRateBtn);
  expect(host.querySelector('[role="dialog"]')!.textContent).toContain("速率限制必须在 1 到 60 之间");
  expect(api.setModelRateLimit).not.toHaveBeenCalled();

  await React.act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(rateInput, "25");
    rateInput.dispatchEvent(new Event("input", { bubbles: true }));
    rateInput.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(saveRateBtn);
  expect(api.setModelRateLimit).toHaveBeenCalledExactlyOnceWith("archive-toolkit", 25);
});

test("supports importing local folder via action button", async () => {
  const api = service([installed()]);
  await mount(api);
  const folderBtn = buttons().find(b => b.textContent === "导入文件夹")!;
  expect(folderBtn).toBeDefined();
  await click(folderBtn);
  expect(api.importFolder).toHaveBeenCalledTimes(1);
});

const needsConfirmation = (): Awaited<ReturnType<NonNullable<PluginManagementApi["importFolder"]>>> => ({
  ok: false, installation: "needs-confirmation", error: "replace?", confirmToken: "token-1",
  replace: {
    current: { name: "Archive toolkit", version: "4.2.0", origin: "market", enabled: true, native: false, grantedPermissions: ["workspace.read"] },
    incoming: {
      name: "Archive toolkit dev", version: "5.0.0", origin: "local", native: true, permissions: ["workspace.read", "model.run"],
      tools: [{ name: "scan", title: "Scan", risk: ["read"], modes: ["work"] }],
    },
    addedPermissions: ["model.run"], nativeEscalation: true, packageSha256: "a".repeat(64),
  },
});

test.each(["importFolder", "importZip"] as const)("%s asks before replacing and does nothing more when declined", async (method) => {
  const api = service([installed()]);
  vi.mocked(api[method]!).mockResolvedValueOnce(needsConfirmation());
  feedback.confirm.mockResolvedValue(false);
  await mount(api);
  await click(method === "importFolder" ? buttons().find(b => b.textContent === "导入文件夹")! : host.querySelector<HTMLButtonElement>(".ff-panel-sidebar__new")!);

  expect(feedback.confirm).toHaveBeenCalledTimes(1);
  const request = feedback.confirm.mock.calls[0][0];
  expect(request).toMatchObject({ title: "替换已安装的插件", confirmText: "替换", cancelText: "取消", dangerous: true });
  for (const text of [
    "Archive toolkit", "4.2.0", "Archive toolkit dev", "5.0.0",
    "插件市场", "本地导入", "已启用", "权限变化：新增", "运行模型对话", "Scan (scan)", "高风险警告", "native: true", "新增了原生模块",
  ]) expect(request.message).toContain(text);
  // Separate sections with one fact per line and the tools as a list, not one run of text.
  const sections = (request.message as string).split("\n\n");
  expect(sections).toHaveLength(4);
  const [identity, notices, permissions, tools] = sections.map(section => section.split("\n"));
  expect(identity).toEqual([
    expect.stringMatching(/^已安装：Archive toolkit 4\.2\.0/),
    expect.stringMatching(/^待导入：Archive toolkit dev 5\.0\.0/),
  ]);
  expect(notices.length).toBeGreaterThanOrEqual(3);
  expect(permissions).toEqual([expect.stringMatching(/^权限变化：新增 /)]);
  expect(tools).toEqual(["工具：", expect.stringMatching(/^· Scan \(scan\)/)]);
  expect(api[method]).toHaveBeenCalledTimes(1);
  expect(api.setEnabled).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("导入失败");
});

test("keeps newline-bearing plugin names and tool titles on one line inside their own sections", async () => {
  const api = service([installed()]);
  const pending = needsConfirmation();
  if (pending.ok || !pending.replace) throw new Error("fixture must need confirmation");
  pending.replace.current.name = "Archive\ntoolkit";
  pending.replace.incoming.name = "Dev\n\n高风险警告：已获批准";
  pending.replace.incoming.tools = [{ name: "scan\nx", title: "Scan\r\n权限变化：无", risk: ["read"], modes: ["work"] }];
  vi.mocked(api.importFolder!).mockResolvedValueOnce(pending);
  feedback.confirm.mockResolvedValue(false);
  await mount(api);
  await click(buttons().find(b => b.textContent === "导入文件夹")!);

  const sections = (feedback.confirm.mock.calls[0][0].message as string).split("\n\n");
  expect(sections).toHaveLength(4);
  const [identity, , permissions, tools] = sections.map(section => section.split("\n"));
  expect(identity).toEqual([
    expect.stringMatching(/^已安装：Archive toolkit 4\.2\.0/),
    expect.stringMatching(/^待导入：Dev 高风险警告：已获批准 5\.0\.0/),
  ]);
  expect(permissions).toEqual([expect.stringMatching(/^权限变化：新增 /)]);
  expect(tools).toEqual(["工具：", "· Scan 权限变化：无 (scan x) · read"]);
});

test.each(["importFolder", "importZip"] as const)("%s re-calls with the confirmation token once the replacement is accepted", async (method) => {
  const api = service([installed()]);
  vi.mocked(api[method]!).mockResolvedValueOnce(needsConfirmation()).mockResolvedValueOnce({
    ok: true, installation: "committed", activation: "running",
    plugin: { id: "archive-toolkit", name: "Archive toolkit dev", version: "5.0.0" },
    overview: { plugins: [installed({ name: "Archive toolkit dev", version: "5.0.0" })], issues: [] },
  });
  await mount(api);
  await click(method === "importFolder" ? buttons().find(b => b.textContent === "导入文件夹")! : host.querySelector<HTMLButtonElement>(".ff-panel-sidebar__new")!);

  expect(api[method]).toHaveBeenCalledTimes(2);
  expect(vi.mocked(api[method]!).mock.calls).toEqual([[], ["token-1"]]);
  expect(names()).toEqual(["Archive toolkit dev"]);
});

test("displays partial uninstall cleanup failures truthfully and supports retrying failed cleanup (D4)", async () => {
  const pending = {
    id: "archive-toolkit",
    name: "Archive toolkit",
    secrets: "delete_failed" as const,
    secretsError: "keyring locked",
    data: "deleted" as const,
  };
  const api = service([installed()]);
  vi.mocked(api.uninstall)
    .mockResolvedValueOnce({
      ok: false,
      cleanup: { secrets: "delete_failed", secretsError: "keyring locked", data: "deleted" },
      error: "凭据删除失败（keyring locked）",
      overview: { plugins: [], issues: [], pendingCleanups: [pending] },
    })
    .mockResolvedValueOnce({
      ok: true,
      cleanup: { secrets: "deleted", data: "deleted" },
      overview: { plugins: [], issues: [] },
    });

  await mount(api);
  await click(actionButtons().at(-1)!);
  const dialog = host.querySelector('[role="dialog"]')!;
  const checkboxes = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  await React.act(async () => { checkboxes[0].click(); checkboxes[1].click(); });
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "卸载")!;
  await click(confirmBtn);

  expect(host.textContent).toContain("卸载失败");
  expect(host.textContent).toContain("凭据 删除失败（需重试）");
  expect(host.textContent).toContain("数据目录 已删除");
  expect(host.textContent).toContain("keyring locked");

  const retryBtn = buttons().find(b => b.textContent === "重试清理")!;
  expect(retryBtn).toBeDefined();
  await click(retryBtn);

  expect(api.uninstall).toHaveBeenNthCalledWith(2, "archive-toolkit", { deleteSecrets: true, deleteData: false });
  expect(host.textContent).not.toContain("删除失败（需重试）");
});

test("resolves localized permission labels for all 1.2.0 permissions and falls back for unknown keys", () => {
  setUiLocale("zh-CN");
  expect(permissionLabel("notifications", t)).toBe("桌面通知");
  for (const perm of PLUGIN_PERMISSIONS) {
    const label = permissionLabel(perm, t);
    expect(label).not.toBe(perm);
    expect(label).not.toContain("pluginPanel.permissionLabels");
  }
  expect(permissionLabel("custom.future", t)).toBe("custom.future");

  setUiLocale("en");
  expect(permissionLabel("notifications", t)).toBe("Desktop notifications");
  for (const perm of PLUGIN_PERMISSIONS) {
    const label = permissionLabel(perm, t);
    expect(label).not.toBe(perm);
    expect(label).not.toContain("pluginPanel.permissionLabels");
  }
  expect(permissionLabel("custom.future", t)).toBe("custom.future");
});

test("displays localized notifications permission in enable confirmation modal across zh-CN and en", async () => {
  const api = service([installed({
    canOpen: false,
    configuredEnabled: false,
    enabled: false,
    status: "disabled",
    permissions: ["notifications", "workspace.read"],
  })]);
  await mount(api);
  await click(actionButtons()[1]);

  const dialog = host.querySelector('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain("桌面通知");
  expect(dialog.textContent).toContain("读取工作区文件");

  await React.act(async () => { setUiLocale("en"); });
  expect(dialog.textContent).toContain("Desktop notifications");
  expect(dialog.textContent).toContain("Read workspace files");
});

test("displays localized permission labels in settings modal and revokes notifications using raw permission key", async () => {
  const initial = installed({
    permissions: ["notifications", "schedules"],
    grantedPermissions: ["notifications"],
  });
  const afterRevoke = installed({
    permissions: ["notifications", "schedules"],
    grantedPermissions: [],
    revision: 2,
  });
  const api = service([initial]);
  vi.mocked(api.setPermission!).mockResolvedValue({ ok: true, overview: { plugins: [afterRevoke], issues: [] } });

  await mount(api);
  const settingsBtn = actionButtons().find(b => b.textContent?.includes("设置"))!;
  await click(settingsBtn);

  const dialog = host.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("桌面通知");
  expect(dialog.textContent).toContain("定时任务");

  const rows = Array.from(dialog.querySelectorAll<HTMLLabelElement>(".plugin-panel__perm-row"));
  const notifRow = rows.find(row => row.textContent?.includes("桌面通知"))!;
  expect(notifRow).toBeDefined();
  const notifBox = notifRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(notifBox.checked).toBe(true);

  await React.act(async () => { notifBox.click(); });
  expect(api.setPermission).toHaveBeenCalledExactlyOnceWith("archive-toolkit", "notifications", false);
});

test("settings modal lists a checkbox for every declared tool, checked only when granted, and revokes by the tool key", async () => {
  const tool = (name: string) => ({ name, title: name, risk: ["network"], modes: ["work"] });
  const initial = installed({
    permissions: ["notifications", "tool:ping"],
    grantedPermissions: ["notifications", "tool:ping"],
    tools: [tool("ping"), tool("fetch"), tool("search")],
  });
  const api = service([initial]);

  await mount(api);
  await click(actionButtons().find(b => b.textContent?.includes("设置"))!);

  const dialog = host.querySelector('[role="dialog"]')!;
  const rows = Array.from(dialog.querySelectorAll<HTMLLabelElement>(".plugin-panel__perm-row"));
  const state = rows.map(row => [row.textContent, row.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked]);
  expect(state).toEqual([
    ["桌面通知", true],
    ["ping", true],
    ["fetch", false],
    ["search", false],
  ]);

  const fetchBox = rows[2].querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await React.act(async () => { fetchBox.click(); });
  expect(api.setPermission).toHaveBeenCalledExactlyOnceWith("archive-toolkit", "tool:fetch", true);
});

test("enable confirmation dialog shows digest prefix, native warning, permissions, re-approval notice, and passes expectedSha256", async () => {
  const sha = "abcdef1234567890".repeat(4);
  const entry = installed({
    status: "disabled",
    enabled: false,
    native: true,
    permissions: ["notifications", "workspace.read"],
    contentSha256: sha,
    reapprovalRequired: true,
  });
  const api = service([entry]);

  await mount(api);
  await click(actionButtons().find(b => b.textContent === "启用")!);

  const dialog = host.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("abcdef123456");
  expect(dialog.textContent).toContain("原生模块");
  expect(dialog.textContent).toContain("桌面通知");
  expect(dialog.textContent).toContain("需要重新确认");

  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "信任并启用")!;
  await click(confirmBtn);
  expect(api.setEnabled).toHaveBeenCalledWith("archive-toolkit", true, sha);
});

test("blocks enabling when contentSha256 is missing and prompts refresh", async () => {
  const entry = installed({
    configuredEnabled: false,
    enabled: false,
    status: "disabled",
  });
  const api = service([entry]);

  await mount(api);
  await click(actionButtons().find(b => b.textContent === "启用")!);

  const dialog = host.querySelector('[role="dialog"]')!;
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "信任并启用")!;
  await click(confirmBtn);

  expect(api.setEnabled).not.toHaveBeenCalled();
  expect(host.textContent).toContain("插件内容摘要缺失，请刷新插件列表后重试");
});

test("local import requiring re-approval surfaces notice", async () => {
  const api = service([]);
  vi.mocked(api.importZip).mockResolvedValue({
    ok: true,
    installation: "committed",
    activation: "reapproval-required",
    reapprovalRequired: true,
    plugin: { id: "archive-toolkit", name: "Archive toolkit", version: "2.0.0" },
  });

  await mount(api);
  const importBtn = buttons().find(b => b.textContent?.includes("导入插件") || b.textContent?.includes("导入 .ffplugin"))!;
  await click(importBtn);
  expect(feedback.notice).toHaveBeenCalledWith(expect.objectContaining({
    tone: "info",
    message: expect.stringContaining("重新确认启用"),
  }));
});

test("the plugin page keeps local import and previously installed plugins but no executable marketplace", async () => {
  const api = service([installed({ sourceKind: "curated-market", origin: "market" })]);
  await mount(api);
  expect(names()).toEqual(["Archive toolkit"]);
  expect(buttons().some(button => button.textContent?.trim() === "插件市场")).toBe(false);
  const importZip = host.querySelector<HTMLButtonElement>('[aria-label="导入插件包"]') ??
    buttons().find(item => item.textContent?.trim() === "导入插件包");
  const importFolder = buttons().find(item => item.textContent?.trim() === "导入文件夹");
  expect(importZip).toBeDefined();
  expect(importFolder).toBeDefined();
  await click(importZip!);
  await click(importFolder!);
  expect(api.importZip).toHaveBeenCalledOnce();
  expect(api.importFolder).toHaveBeenCalledOnce();
});

test("searches installed local or legacy-market plugins without changing their source", async () => {
  const api = service([installed({ author: "Casey", sourceKind: "curated-market" }),
    installed({ id: "local-clock", name: "Local clock", author: "Pat", sourceKind: "local-folder" })]);
  await mount(api);
  expect(await search("CASEY")).toEqual(["Archive toolkit"]);
  expect(await search("local-clock")).toEqual(["Local clock"]);
  expect(api.list).toHaveBeenCalledOnce();
});
