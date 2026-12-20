import { expect, it, vi } from "vitest";
import { selectDesktopWindow } from "./desktop-window-picker";
import type { DesktopWindowChoice } from "../computer-use/desktop-action";

const window = { hwnd: 11, pid: 88, processStart: "276", title: "Research & Notes – 继续确认", app: "editor.exe", windowClass: "Editor" };
const candidate = (value = window): DesktopWindowChoice => ({ window: value, x: 30, y: 55, iconPath: "C:\\App\\editor.exe" });

const picker = () => {
  const stop = new AbortController();
  const list = vi.fn(async () => [candidate()]);
  const icon = vi.fn(async () => "data:image/png;base64,abcd");
  const present = vi.fn(async (view: Parameters<Parameters<typeof selectDesktopWindow>[0]["present"]>[0]) =>
    ({ kind: "choose", id: view.rows[0].id } as const));
  return { actor: "三月七" as const, signal: stop.signal, stop, isCurrent: () => true, list, icon, present };
};

it("projects only local title/app/position/icon and returns the rechecked Main-owned window", async () => {
  const f = picker();
  expect(await selectDesktopWindow(f)).toEqual(window);
  expect(f.list).toHaveBeenCalledTimes(2);
  const [view] = f.present.mock.calls[0];
  expect(view.rows).toEqual([{ id: expect.stringMatching(/^[a-f0-9-]+$/), title: window.title, app: window.app,
    position: "左上 (30, 55)", icon: "data:image/png;base64,abcd" }]);
  expect(JSON.stringify(view)).not.toContain("C:\\\\App");
  expect(view.rows[0].id).not.toBe(String(window.hwnd));
});

it.each([
  { ...window, hwnd: 20 }, { ...window, pid: 90 }, { ...window, processStart: "277" },
  { ...window, windowClass: "Different" }, { ...window, app: "other.exe" }, { ...window, title: "Changed document" },
])("rejects a changed or replaced window after selection: $title", async changed => {
  const f = picker();
  f.list.mockResolvedValueOnce([candidate()]).mockResolvedValueOnce([candidate(changed)]);
  await expect(selectDesktopWindow(f)).rejects.toThrow("DESKTOP_WINDOW_SELECTION_CHANGED");
});

it("does not re-enumerate or select anything on cancel, abort or an invented key", async () => {
  for (const outcome of ["cancel", "abort", "invented"]) {
    const f = picker();
    const pending = selectDesktopWindow({ ...f, present: async () => {
      if (outcome === "abort") f.stop.abort();
      if (outcome === "cancel") return null;
      return { kind: "choose", id: "some-other-request" };
    } });
    if (outcome === "invented") await expect(pending).rejects.toThrow("DESKTOP_WINDOW_SELECTION_CHANGED");
    else await expect(pending).resolves.toBeNull();
    expect(f.list).toHaveBeenCalledOnce();
  }
});
