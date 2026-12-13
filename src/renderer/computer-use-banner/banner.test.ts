// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { ComputerUseBannerSnapshot } from "../../shared/computer-use-banner-types";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.replaceChildren();
});

it("keeps the exit warning compact while preserving accessible details and retry", async () => {
  document.body.innerHTML = '<div id="cu-banner"><span id="cu-banner-title"></span><span id="cu-banner-status"></span><p id="cu-banner-detail" hidden></p><button id="cu-banner-stop"></button></div>';
  const requestStop = vi.fn();
  const snapshot: ComputerUseBannerSnapshot = {
    visible: true, status: "stop-unconfirmed", label: "已撤权 · 未确认退出", stopPending: false,
    manualStopHint: "尚未确认 cua-driver.exe 已退出，可在任务管理器中检查。",
  };
  let change: ((value: ComputerUseBannerSnapshot) => void) | undefined;
  vi.stubGlobal("computerUseBanner", { getState: async () => snapshot, requestStop, onStateChanged: (listener: typeof change) => { change = listener; } });
  await import("./banner");
  const title = document.getElementById("cu-banner-title")!;
  const status = document.getElementById("cu-banner-status")!;
  const detail = document.getElementById("cu-banner-detail")!;
  const action = document.getElementById("cu-banner-stop") as HTMLButtonElement;
  expect(title.textContent).toBe("流萤桌面控制");
  expect(status.textContent).toBe(snapshot.label);
  expect(detail.textContent).toBe(snapshot.manualStopHint);
  expect(title.hidden).toBe(true);
  expect(detail.hidden).toBe(true);
  expect(action.getAttribute("aria-describedby")).toBe("cu-banner-detail");
  expect(action.textContent).toBe("重试停止");
  action.click();
  expect(requestStop).toHaveBeenCalledOnce();
  change!({ ...snapshot, stopPending: true });
  expect(action.disabled).toBe(true);
  expect(status.textContent).toBe("正在停止");
  expect(title.hidden).toBe(false);
  expect(action.hasAttribute("aria-describedby")).toBe(false);
  change!({ ...snapshot, status: "stopped", label: "已停止", manualStopHint: undefined });
  expect(detail.hidden).toBe(true);
  expect(action.hidden).toBe(true);
});
it("shows the active capsule only while observing or acting and keeps its stop action connected", async () => {
  document.body.innerHTML = '<div id="cu-banner"><span id="cu-banner-title"></span><span id="cu-banner-status"></span><p id="cu-banner-detail" hidden></p><button id="cu-banner-stop"></button></div>';
  const requestStop = vi.fn();
  const snapshot: ComputerUseBannerSnapshot = { visible: true, status: "acting", label: "正在操作", stopPending: false };
  let change: ((value: ComputerUseBannerSnapshot) => void) | undefined;
  vi.stubGlobal("computerUseBanner", { getState: async () => snapshot, requestStop, onStateChanged: (listener: typeof change) => { change = listener; } });
  await import("./banner");
  const banner = document.getElementById("cu-banner")!;
  const title = document.getElementById("cu-banner-title")!;
  const action = document.getElementById("cu-banner-stop") as HTMLButtonElement;
  expect(banner.dataset.operating).toBe("true");
  expect(title.textContent).toBe("流萤正在操作");
  action.click();
  expect(requestStop).toHaveBeenCalledOnce();
  change!({ ...snapshot, status: "observing", label: "观察中" });
  expect(banner.dataset.operating).toBe("true");
  expect(title.textContent).toBe("流萤正在观察");
  for (const status of ["paused", "waiting-approval", "unknown-result", "stopped", "stop-unconfirmed"] as const) {
    change!({ ...snapshot, status });
    expect(banner.dataset.operating).toBe("false");
    expect(title.textContent).toBe("流萤桌面控制");
  }
  change!({ ...snapshot, stopPending: true });
  expect(banner.dataset.operating).toBe("false");
  expect(action.disabled).toBe(true);
});
