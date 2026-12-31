// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  document.body.replaceChildren();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.settings;
  delete window.user;
  document.body.replaceChildren();
});

function input(id: string): HTMLInputElement {
  const element = document.createElement("input");
  element.id = id;
  document.body.append(element);
  return element;
}

it("旧邮箱输入框不再隐式保存授权码",async()=>{
 const old=input("email-smtp-pass");const saveGeneral=vi.fn();
 Object.assign(window,{settings:{saveGeneral}});
 await import("./email/panel");
 old.dispatchEvent(new Event("change"));await vi.advanceTimersByTimeAsync(1000);
 expect(saveGeneral).not.toHaveBeenCalled();
});

it("does not accidentally write a retired AMap credential if an old control is present", async()=>{
  const key=input("amap-key");const saveGeneral=vi.fn(async()=>({}));
  Object.assign(window,{settings:{getGeneral:async()=>({}),saveGeneral}});await import("./search/panel");
  key.value="synthetic-weather-fixture";key.dispatchEvent(new Event("input"));key.dispatchEvent(new Event("change"));
  await vi.advanceTimersByTimeAsync(800);
  expect(saveGeneral).not.toHaveBeenCalled();
});

it("saves the trimmed default city on change and blur through the shared guarded binding", async () => {
  const city = input("user-default-city");
  const saveProfile = vi.fn(async () => ({}));
  Object.assign(window, { user: { getAvatar: async () => null, getProfile: async () => ({}), saveProfile } });
  await import("./user/panel");
  city.value = " fixture-city ";
  city.dispatchEvent(new Event("change"));
  city.dispatchEvent(new Event("blur"));
  expect(saveProfile.mock.calls).toEqual([
    [{ defaultCity: "fixture-city" }],
    [{ defaultCity: "fixture-city" }],
  ]);
});

it("loads optional panels safely with absent controls and bridges", async () => {
  delete window.settings;
  delete window.user;
  await expect(import("./email/panel")).resolves.toBeDefined();
  await expect(import("./search/panel")).resolves.toBeDefined();
  await expect(import("./user/panel")).resolves.toBeDefined();
});
