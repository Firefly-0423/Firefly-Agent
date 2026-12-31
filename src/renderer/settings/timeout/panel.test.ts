// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const deps = vi.hoisted(() => ({ runtime: vi.fn(), status: vi.fn() }));
vi.mock("../shared/save-status", () => ({ setRuntimeSaveStatus: deps.runtime, setSaveStatus: deps.status }));
const getTimeoutSettings = vi.fn(), getGeneral = vi.fn(), saveTimeoutSettings = vi.fn(), saveGeneral = vi.fn();
const input = (id: string) => document.getElementById(id) as HTMLInputElement;
beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); getTimeoutSettings.mockResolvedValue({ userChoiceTimeout: 60000, testTimeout: 15000 }); getGeneral.mockResolvedValue({}); saveTimeoutSettings.mockResolvedValue(undefined); saveGeneral.mockResolvedValue(undefined); Object.assign(window, { settings: { getTimeoutSettings, getGeneral, saveTimeoutSettings, saveGeneral } }); document.body.innerHTML = ["timeout-user-choice", "timeout-test", "model-request-timeout-sec", "max-parallel-tool-calls", "max-tool-rounds", "run-timeout-minutes"].map(id => `<input id="${id}">`).join("") + ["timeout-user-choice-reset-btn", "timeout-test-reset-btn", "model-request-timeout-sec-reset-btn"].map(id => `<button id="${id}"></button>`).join(""); });
afterEach(() => { delete (window as any).settings; });
async function load() { const api = await import("./panel"); await api.loadTimeoutSettings(); return api; }
it("loads units, default chat timeout and runtime defaults", async () => { await load(); expect(["timeout-user-choice", "timeout-test", "model-request-timeout-sec", "max-parallel-tool-calls", "max-tool-rounds", "run-timeout-minutes"].map(id => input(id).value)).toEqual(["60", "15000", "300", "4", "200", "120"]); });
it("loads configured runtime values including unlimited zero", async () => { getTimeoutSettings.mockResolvedValue({ userChoiceTimeout: 120000, testTimeout: 20, chatRequestTimeout: 30000, modelRequestTimeoutSec: 60 }); getGeneral.mockResolvedValue({ maxParallelToolCalls: 8, maxToolRounds: 0, runTimeoutMinutes: 0 }); await load(); expect(input("model-request-timeout-sec").value).toBe("30"); expect(input("max-tool-rounds").value).toBe("0"); });
it("saves runtime settings with seconds converted to milliseconds", async () => { const api = await load(); input("timeout-user-choice").value = "10"; input("model-request-timeout-sec").value = "25"; expect(await api.saveTimeoutSettings(false)).toBe(true); expect(saveTimeoutSettings).toHaveBeenCalledWith({ userChoiceTimeout: 10000, chatRequestTimeout: 25000 }); expect(saveGeneral).toHaveBeenCalledWith({ maxParallelToolCalls: 4, maxToolRounds: 200, runTimeoutMinutes: 120 }); expect(deps.runtime).toHaveBeenLastCalledWith("已保存", "is-ok"); });
it.each([["", 200], ["bad", 200], ["-1", 200], ["Infinity", 200], ["0", 0], ["1.9", 1]])("normalizes runtime round limit %j to %s", async (value, expected) => { const api = await load(); input("max-tool-rounds").value = value; input("run-timeout-minutes").value = value; input("max-parallel-tool-calls").value = "bad"; expect(await api.saveTimeoutSettings(false)).toBe(true); expect(saveGeneral).toHaveBeenCalledWith({ maxParallelToolCalls: 4, maxToolRounds: expected, runTimeoutMinutes: expected === 200 ? 120 : expected }); });
it("saves test timeout independently of invalid runtime inputs", async () => { const api = await load(); input("timeout-user-choice").value = "bad"; expect(await api.saveTimeoutSettings(true)).toBe(true); expect(saveTimeoutSettings).toHaveBeenCalledExactlyOnceWith({ testTimeout: 15000 }); expect(saveGeneral).not.toHaveBeenCalled(); expect(deps.status).toHaveBeenLastCalledWith("已保存", "is-ok"); });
it.each([[false, "timeout-user-choice", "询问等待时间"], [false, "model-request-timeout-sec", "模型请求超时"], [true, "timeout-test", "测试超时"]] as const)("rejects invalid %s/%s before persistence", async (test, id, label) => { const api = await load(); input(id).value = "0"; expect(await api.saveTimeoutSettings(test)).toBe(false); expect(saveTimeoutSettings).not.toHaveBeenCalled(); expect(test ? deps.status : deps.runtime).toHaveBeenLastCalledWith("无效输入：" + label, "is-error"); });
it.each([false, true])("reports save errors for test=%s", async test => { const api = await load(); saveTimeoutSettings.mockRejectedValue(Error("disk")); expect(await api.saveTimeoutSettings(test)).toBe(false); expect(test ? deps.status : deps.runtime).toHaveBeenLastCalledWith("保存失败", "is-error"); });
it("reports load failures and restores reset-button defaults", async () => { const api = await load(); getTimeoutSettings.mockRejectedValue(Error("offline")); await api.loadTimeoutSettings(); expect(deps.runtime).toHaveBeenLastCalledWith("读取偏好失败", "is-error"); input("timeout-test").value = "1"; input("timeout-user-choice").value = "1"; input("model-request-timeout-sec").value = "1"; for (const id of ["timeout-test-reset-btn", "timeout-user-choice-reset-btn", "model-request-timeout-sec-reset-btn"]) input(id).click(); expect(input("timeout-test").value).toBe("15000"); expect(input("timeout-user-choice").value).toBe("60"); expect(input("model-request-timeout-sec").value).toBe("300"); });

it.each([9, 10, 600, 601])("主模型等待 %i 秒时严格校验边界", async seconds => {
  const api = await load();
  input("model-request-timeout-sec").value = String(seconds);
  const valid = seconds === 10 || seconds === 600;
  expect(await api.saveTimeoutSettings(false)).toBe(valid);
  if (valid) expect(saveTimeoutSettings).toHaveBeenCalledExactlyOnceWith({ userChoiceTimeout: 60000, chatRequestTimeout: seconds * 1000 });
  else {
    expect(saveTimeoutSettings).not.toHaveBeenCalled();
    expect(saveGeneral).not.toHaveBeenCalled();
  }
});
