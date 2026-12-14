import { expect, it, vi } from "vitest";
import { refreshSessionList } from "./refresh-session-list";

it("ignores stale responses and keeps the selected session when still present", async () => {
  const list = vi.fn(async () => [{ id: "a" }, { id: "b" }]);
  const apply = vi.fn(), select = vi.fn(), clear = vi.fn();
  const host = { list, generation: () => 2, active: () => "b", apply, select, clear };
  await refreshSessionList("chat", true, 1, host);
  expect(apply).not.toHaveBeenCalled();
  await refreshSessionList("chat", true, 2, host);
  expect(select).toHaveBeenCalledWith("b", "chat", 2);
  expect(clear).not.toHaveBeenCalled();
});

it("clears the selected session only when selection was requested and the list is empty", async () => {
  const apply = vi.fn(), select = vi.fn(), clear = vi.fn();
  const host = { list: vi.fn(async () => []), generation: () => 0, active: () => undefined, apply, select, clear };
  await refreshSessionList("work", false, undefined, host);
  expect(clear).not.toHaveBeenCalled();
  await refreshSessionList("work", true, undefined, host);
  expect(clear).toHaveBeenCalledWith("work");
});

it("preserves the active temporary chat during store refresh without adding it to history", async () => {
  const entries = [{ id: "saved" }];
  const apply = vi.fn(), select = vi.fn(), clear = vi.fn();
  await refreshSessionList("chat", true, 2, {
    list: vi.fn(async () => entries),
    generation: () => 2,
    active: () => "temporary",
    isTemporary: async (id: string) => id === "temporary",
    apply, select, clear,
  });
  expect(apply).toHaveBeenCalledWith("chat", entries);
  expect(select).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it("does not restore stale history if the user switches during the temporary-chat check", async () => {
  let active = "temporary";
  const select = vi.fn(), clear = vi.fn();
  await refreshSessionList("chat", true, 2, {
    list: async () => [{ id: "saved" }],
    generation: () => 2,
    active: () => active,
    isTemporary: async () => { active = "new-session"; return false; },
    apply: vi.fn(), select, clear,
  });
  expect(select).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it("does not auto-select saved history while the first temporary message is pending", async () => {
  const select = vi.fn(), clear = vi.fn(), apply = vi.fn();
  await refreshSessionList("chat", true, undefined, {
    list: async () => [{ id: "saved" }],
    generation: () => 2, active: () => undefined,
    hasPendingTemporary: () => true,
    apply, select, clear,
  });
  expect(apply).toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it("discards a passive history response if selection changes while fetching the list", async () => {
  let generation = 2;
  const select = vi.fn(), clear = vi.fn(), apply = vi.fn();
  await refreshSessionList("chat", true, undefined, {
    list: async () => { generation++; return [{ id: "saved" }]; },
    generation: () => generation, active: () => undefined,
    apply, select, clear,
  });
  expect(apply).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});
