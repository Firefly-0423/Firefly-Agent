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

it("selects normal saved history when an old selection is absent, without consulting a retired temporary probe", async () => {
  const entries = [{ id: "saved" }];
  const apply = vi.fn(), select = vi.fn(), clear = vi.fn();
  const legacyProbe = vi.fn(async () => true);
  const ports = { list: vi.fn(async () => entries), generation: () => 2, active: () => "missing",
    isTemporary: legacyProbe, apply, select, clear };
  await refreshSessionList("chat", true, 2, ports);
  expect(apply).toHaveBeenCalledWith("chat", entries);
  expect(select).toHaveBeenCalledWith("saved", "chat", 2);
  expect(clear).not.toHaveBeenCalled();
  expect(legacyProbe).not.toHaveBeenCalled();
});

it("does not let an obsolete pending-temporary flag block ordinary new session selection", async () => {
  const select = vi.fn(), clear = vi.fn(), apply = vi.fn();
  const legacyFlag = vi.fn(() => true);
  const ports = { list: async () => [{ id: "saved" }], generation: () => 2, active: () => undefined,
    hasPendingTemporary: legacyFlag, apply, select, clear };
  await refreshSessionList("chat", true, undefined, ports);
  expect(apply).toHaveBeenCalled();
  expect(select).toHaveBeenCalledWith("saved", "chat", undefined);
  expect(clear).not.toHaveBeenCalled();
  expect(legacyFlag).not.toHaveBeenCalled();
});

it("discards a late active history response before applying or selecting it", async () => {
  let generation = 2;
  const select = vi.fn(), clear = vi.fn(), apply = vi.fn();
  await refreshSessionList("chat", true, 2, {
    list: async () => { generation++; return [{ id: "saved" }]; },
    generation: () => generation, active: () => "new-session", apply, select, clear,
  });
  expect(apply).not.toHaveBeenCalled();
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
