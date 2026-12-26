import { expect, it, vi } from "vitest";
import { bindPendingWorkspace } from "./pending-workspace";

it("updates the displayed name only on success and clears a pending choice on either result", async () => {
  const bound = vi.fn(), clear = vi.fn();
  const setWorkspace = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true });
  const host = { store: () => ({ setWorkspace }), bound, clear };
  await bindPendingWorkspace("s", { path: "p", displayName: "Project" }, host);
  expect(bound).not.toHaveBeenCalled();
  expect(clear).toHaveBeenCalledOnce();
  await bindPendingWorkspace("s", { path: "p", displayName: "Project" }, host);
  expect(bound).toHaveBeenCalledWith("Project");
  expect(clear).toHaveBeenCalledTimes(2);
  await bindPendingWorkspace("s", undefined, host);
  expect(setWorkspace).toHaveBeenCalledTimes(2);
});

it("does not retry the bare path and clears each opaque handoff on rejection or transport error", async () => {
  const bound = vi.fn(), clear = vi.fn(), setWorkspace = vi.fn().mockResolvedValueOnce({ok:false}).mockRejectedValueOnce(Error("transport"));
  const host={store:()=>({setWorkspace}),bound,clear};
  const workspace={path:"chosen",displayName:"Show",selectionRef:"opaque-host-ref"};
  await bindPendingWorkspace("s",workspace,host);
  await expect(bindPendingWorkspace("s",workspace,host)).rejects.toThrow("transport");
  expect(setWorkspace.mock.calls).toEqual([["s","chosen","opaque-host-ref"],["s","chosen","opaque-host-ref"]]);
  expect(clear).toHaveBeenCalledTimes(2);expect(bound).not.toHaveBeenCalled();
});
it("an inherited reference must not invoke path SET, and an opaque selection needs a committed id to display success",async()=>{
  const bound=vi.fn(),clear=vi.fn(),setWorkspace=vi.fn().mockResolvedValue({ok:true});
  const host={store:()=>({setWorkspace}),bound,clear};
  await bindPendingWorkspace("s",{path:"display",inheritWorkspaceFrom:{sessionId:"source",bindingId:"committed"}},host);
  expect(setWorkspace).not.toHaveBeenCalled();
  await bindPendingWorkspace("s",{path:"chosen",selectionRef:"opaque"},host);
  expect(setWorkspace).toHaveBeenCalledExactlyOnceWith("s","chosen","opaque");
  expect(bound).not.toHaveBeenCalled();expect(clear).toHaveBeenCalledTimes(2);
});