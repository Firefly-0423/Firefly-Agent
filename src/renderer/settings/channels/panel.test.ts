// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, afterEach, test, expect, vi } from "vitest";
import type { QqListenAuthRequirement } from "../../../shared/qq-listen";

beforeEach(() => {
  vi.resetModules();
  const ids = [...readFileSync(resolve(__dirname, "../index.html"), "utf8").matchAll(/id="([^"]+)"/g)].map(match => match[1]);
  document.body.innerHTML = ids.map(id => `<div id="${id}"></div>`).join("");
  for (const suffix of ["enabled", "custom-host", "token"]) {
    const field = document.createElement("input");
    field.id = `channels-qq-${suffix}`;
    if (suffix === "enabled") field.type = "checkbox";
    document.getElementById(field.id)!.replaceWith(field);
  }
  const selector = document.createElement("select");
  selector.id = "channels-qq-listen-mode";
  selector.innerHTML = ["auto", "wsl", "loopback", "custom"].map(value => `<option value="${value}">${value}</option>`).join("");
  document.getElementById(selector.id)!.replaceWith(selector);
});
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

function connect(requirement: QqListenAuthRequirement) {
  const api = {
    channelsGetConfig: vi.fn(async () => ({ qq: { enabled: true, port: 6431, listenMode: "auto" }, wechat: { enabled: false }, feishu: { enabled: false }, qqbot: { enabled: false } })),
    channelsGetStatus: vi.fn(async () => ({})), channelsLogGet: vi.fn(async () => []), channelsContextBindingsGet: vi.fn(async () => []),
    channelsSaveConfig: vi.fn(async (_config: unknown) => ({})), channelsRestart: vi.fn(async () => ({ ok: true })),
    channelsQqResolveAuthRequirement: vi.fn(async (_request: unknown) => requirement),
    onChannelsInstallProgress: () => () => undefined, onChannelsStatusChanged: vi.fn((_receive: (status: unknown) => void) => () => undefined),
    onChannelsWechatQrcode: () => () => undefined, onChannelsWechatLoginDone: () => () => undefined,
  };
  Object.assign(window, { settings: api });
  return api;
}
async function submitQq() {
  const { loadChannelsPanel } = await import("./panel");
  await loadChannelsPanel();
  document.getElementById("channels-qq-save")!.click();
  await new Promise(done => setTimeout(done, 0));
}

test("a missing preload bridge does not poison a subsequent initialization attempt", async () => {
  delete window.settings;
  const module = await import("./panel");
  const { channelsState: state } = await import("./state");
  await expect(module.loadChannelsPanel()).resolves.toEqual(undefined);
  expect(state.initialized).toEqual(false);
  const api = connect({ ok: true, requiresAccessToken: false });
  await module.loadChannelsPanel();
  expect([state.initialized, api.channelsGetConfig.mock.calls.length]).toEqual([true, 1]);
  expect(document.getElementById("channels-overview-summary")!.textContent).toEqual("尚未连接任何渠道");
  expect(document.getElementById("channels-app-status")!.textContent).toEqual("即将推出");
});

test("a required new token is revealed before any config write or restart", async () => {
  const api = connect({ resolvedHost: "172.28.96.1", resolvedMode: "wsl", ok: true, requiresAccessToken: true });
  await submitQq();
  expect(api.channelsQqResolveAuthRequirement.mock.calls).toEqual([[{ customHost: "", listenMode: "auto" }]]);
  const token = document.querySelector<HTMLInputElement>("#channels-qq-token")!.value;
  expect(/^[0-9a-f]{64}$/.test(token)).toBe(true);
  expect(api.channelsSaveConfig.mock.calls).toHaveLength(0);
  expect(api.channelsRestart.mock.calls).toHaveLength(0);
  expect(document.getElementById("channels-qq-feedback")!.textContent).toContain("172.28.96.1");
});

test("a token-free listen address saves the existing mode and port and restarts once", async () => {
  const api = connect({ resolvedHost: "127.0.0.1", resolvedMode: "loopback", ok: true, requiresAccessToken: false });
  await submitQq();
  await vi.waitFor(() => expect(api.channelsRestart).toHaveBeenCalledTimes(1));
  expect(api.channelsSaveConfig).toHaveBeenCalledTimes(1);
  const submitted = api.channelsSaveConfig.mock.calls[0][0] as { qq: Record<string, unknown> };
  expect(submitted.qq).toMatchObject({ port: 6431, listenMode: "auto" });
  expect(submitted.qq.accessToken).toEqual(undefined);
});

test("listen resolution failure explains WSL requirements and blocks persistence", async () => {
  const api = connect({ error: "未检测到 Windows WSL 虚拟网卡 IPv4 地址", ok: false, requiresAccessToken: false });
  await submitQq();
  expect(api.channelsQqResolveAuthRequirement.mock.calls).toHaveLength(1);
  expect(api.channelsSaveConfig.mock.calls).toHaveLength(0);
  expect(document.querySelector("#channels-qq-feedback")!.textContent).toContain("WSL");
});

test("keeps the replacement field collapsed and uses a newer startup status over the initial config read", async () => {
  document.body.innerHTML = readFileSync(resolve(__dirname, "../index.html"), "utf8");
  const api = connect({ ok: true, requiresAccessToken: false });
  const fixture = await api.channelsGetConfig();
  let finish!: (value: typeof fixture) => void;
  api.channelsGetConfig.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { loadChannelsPanel } = await import("./panel");
  const loading = loadChannelsPanel();
  const emit = api.onChannelsStatusChanged.mock.calls[0]?.[0];
  expect(emit).toBeTypeOf("function");
  emit!({ inboundSharedSecret: { phase: "configured" } });
  finish(fixture);
  await loading;
  const editor = document.querySelector<HTMLElement>("#channels-shared-secret-editor")!;
  const input = document.querySelector<HTMLInputElement>("#channels-shared-secret")!;
  const status = document.querySelector<HTMLElement>("#channels-shared-secret-status")!;
  expect(editor.hidden).toBe(true);
  expect(input.value).toBe("");
  expect(status.dataset.configured).toBe("true");
  document.querySelector<HTMLButtonElement>("#channels-shared-secret-edit")!.click();
  expect(editor.hidden).toBe(false);
  expect(document.activeElement).toBe(input);
  input.value = "fixture-not-saved";
  document.querySelector<HTMLButtonElement>("#channels-shared-secret-cancel")!.click();
  expect(editor.hidden).toBe(true);
  expect(input.value).toBe("");
  expect(api.channelsSaveConfig).not.toHaveBeenCalled();
});

test("clears only after confirmation, and saves a typed replacement without exposing it again", async () => {
  document.body.innerHTML = readFileSync(resolve(__dirname, "../index.html"), "utf8");
  const api = connect({ ok: true, requiresAccessToken: false });
  const fixture = await api.channelsGetConfig();
  api.channelsGetConfig.mockResolvedValue({ ...fixture, hasSharedSecret: true } as typeof fixture);
  const { loadChannelsPanel } = await import("./panel");
  await loadChannelsPanel();
  const clear = document.querySelector<HTMLButtonElement>("#channels-shared-secret-clear")!;
  clear.click();
  expect(api.channelsSaveConfig).not.toHaveBeenCalled();
  document.querySelector<HTMLButtonElement>("#ff-modal-cancel")!.click();
  await Promise.resolve();
  expect(api.channelsSaveConfig).not.toHaveBeenCalled();
  clear.click();
  document.querySelector<HTMLButtonElement>("#ff-modal-confirm")!.click();
  await vi.waitFor(() => expect(clear.hidden).toBe(true));
  expect(api.channelsSaveConfig).toHaveBeenCalledExactlyOnceWith({ sharedSecret: "" });
  document.querySelector<HTMLButtonElement>("#channels-shared-secret-edit")!.click();
  const input = document.querySelector<HTMLInputElement>("#channels-shared-secret")!;
  const editor = document.querySelector<HTMLFormElement>("#channels-shared-secret-editor")!;
  api.channelsSaveConfig.mockResolvedValueOnce({ hasSharedSecret: true });
  input.value = "replacement-fixture";
  editor.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(editor.hidden).toBe(true));
  expect(api.channelsSaveConfig).toHaveBeenLastCalledWith({ sharedSecret: "replacement-fixture" });
  expect(input.value).toBe("");
  expect(clear.hidden).toBe(false);
});

test("a failed credential-state read offers a retry without rebinding channel listeners", async () => {
  document.body.innerHTML = readFileSync(resolve(__dirname, "../index.html"), "utf8");
  const api = connect({ ok: true, requiresAccessToken: false });
  const value = await api.channelsGetConfig();
  api.channelsGetConfig.mockRejectedValueOnce(new Error("fixture read failure"))
    .mockResolvedValueOnce({ ...value, hasSharedSecret: true } as typeof value);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { loadChannelsPanel } = await import("./panel");
  await loadChannelsPanel();
  const edit = document.querySelector<HTMLButtonElement>("#channels-shared-secret-edit")!;
  const status = document.querySelector<HTMLElement>("#channels-shared-secret-status")!;
  expect(status.textContent).toBe("读取失败");
  expect(edit.textContent).toBe("重试");
  edit.click();
  await vi.waitFor(() => expect(status.dataset.configured).toBe("true"));
  expect(api.onChannelsStatusChanged).toHaveBeenCalledTimes(1);
});
