import { describe, expect, it, vi } from "vitest";
import { ComputerUseLeaseGate } from "./lease-gate";
import { ensureDirectControlGrant } from "./direct-control-grant";

const { level } = vi.hoisted(() => ({ level: vi.fn(() => "per-action") }));
vi.mock("../permission/permission", () => ({ getCurrentLevel: level, requestApproval: vi.fn() }));

const first = { appId: "calculator", hwnd: "123", pid: 42, processStartTime: 1800000000000000, windowsSessionId: 1 };
const initial = { conversationId: "conv", runId: "run", source: "work" as const, targetApp: "calculator" as const, target: first };

describe("direct control window approval", () => {
  it("approves once for a live window, then asks again for a different window", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const ask = vi.fn(async () => true);
    const live = vi.fn(async () => first);
    const input = { ...initial, gate, requestApprovalFn: ask, readCurrentWindow: live, isRunActive: () => true };
    expect(await ensureDirectControlGrant(input)).toMatchObject({ ok: true, prompted: true });
    expect(await ensureDirectControlGrant(input)).toMatchObject({ ok: true, prompted: false });
    const next = { ...first, hwnd: "456" };
    live.mockResolvedValue(next);
    expect(await ensureDirectControlGrant({ ...input, target: next })).toMatchObject({ ok: true, prompted: true });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("ignores approval if foreground target changes while the user responds", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const readCurrentWindow = vi.fn(async () => first).mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...first, hwnd: "456" });
    const input = { ...initial, gate, readCurrentWindow, requestApprovalFn: vi.fn(async () => true),
      isRunActive: () => true };
    expect(await ensureDirectControlGrant(input)).toEqual({ ok: false, reason: "window-mismatch", prompted: true });
    expect(gate.getConversationGrant(initial.conversationId)).toBeNull();
  });

  it("cannot create a late grant after emergency stop or for an untrusted source", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const ask = vi.fn(async () => { gate.revoke("emergency-stop"); return true; });
    const input = { ...initial, gate, readCurrentWindow: async () => first, requestApprovalFn: ask, isRunActive: () => true };
    expect(await ensureDirectControlGrant({ ...input, source: "chat" })).toMatchObject({ ok: false, prompted: false });
    expect(await ensureDirectControlGrant(input)).toMatchObject({ ok: false, reason: "stale-generation", prompted: true });
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

function fixture() {
  const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
  return { ...initial, gate, readCurrentWindow: async () => first, isRunActive: () => true,
    requestApprovalFn: vi.fn(async () => true) };
}

describe("one task per desktop approval", () => {
  it("asks again on a new run even for an identical window and forgets the old grant on denial", async () => {
    const input = fixture();
    await ensureDirectControlGrant(input);
    input.requestApprovalFn.mockResolvedValueOnce(false);
    expect(await ensureDirectControlGrant({ ...input, runId: "next" })).toMatchObject({ ok: false, prompted: true });
    expect(input.gate.getConversationGrant("conv")).toBeNull();
  });

  it("revokes on read-only, even when a prior approval exists", async () => {
    const input = fixture();
    await ensureDirectControlGrant(input);
    level.mockReturnValueOnce("read-only");
    expect(await ensureDirectControlGrant(input)).toMatchObject({ ok: false, prompted: false });
    expect(input.gate.getConversationGrant("conv")).toBeNull();
    level.mockReset();
  });

  it("does not honor a late approval after tightening", async () => {
    const input = fixture();
    input.requestApprovalFn.mockImplementationOnce(async () => { level.mockReturnValueOnce("read-only"); return true; });
    expect(await ensureDirectControlGrant(input)).toMatchObject({ ok: false, prompted: true });
    level.mockReset();
  });

  it.each(["chat", "channels", "plugin-background", "scheduler", "partner-subrun"] as const)("never prompts for %s", async source => {
    expect(await ensureDirectControlGrant({ ...fixture(), source })).toMatchObject({ ok: false, prompted: false });
  });

  it.each(["firefly", "unknown", "notepad", ""])("blocks an unexpected app before prompting: %s", async appId => {
    const target = { ...first, appId };
    expect(await ensureDirectControlGrant({ ...fixture(), target, readCurrentWindow: async () => target }))
      .toMatchObject({ ok: false, prompted: false });
  });

  it("rejects focus loss even when a late probe returns the original window", async () => {
    const input = fixture();
    await ensureDirectControlGrant(input);
    expect(await ensureDirectControlGrant({ ...input, readCurrentWindow: async () => {
      input.gate.revoke("target-changed");
      return first;
    } })).toMatchObject({ ok: false, prompted: false });
  });
});

it("waits for foreground restoration only after a positive decision, never on reuse", async () => {
  const input = fixture();
  const readTargetAfterApproval = vi.fn(async () => first);
  const request = { ...input, readTargetAfterApproval };
  input.requestApprovalFn.mockResolvedValueOnce(false);
  expect((await ensureDirectControlGrant(request)).ok).toBe(false);
  expect(readTargetAfterApproval).not.toHaveBeenCalled();
  expect((await ensureDirectControlGrant(request)).ok).toBe(true);
  expect((await ensureDirectControlGrant(request)).ok).toBe(true);
  expect(readTargetAfterApproval).toHaveBeenCalledTimes(1);
});

it("requires the same explicit approval even in full mode and caps reuse at five minutes", async () => {
  let now = 0;
  const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, now: () => now });
  const input = { ...fixture(), gate };
  level.mockReturnValue("full");
  try {
    expect(await ensureDirectControlGrant(input)).toMatchObject({ ok: true, prompted: true });
    now = 299_999;
    expect(await ensureDirectControlGrant(input)).toMatchObject({ ok: true, prompted: false });
    now++;
    expect(await ensureDirectControlGrant(input)).toMatchObject({ ok: true, prompted: true });
    expect(input.requestApprovalFn).toHaveBeenCalledTimes(2);
  } finally {
    level.mockReset();
  }
});
