import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureComputerUseConversationGrant } from "./grant-flow";
import { CONVERSATION_GRANT_TTL_MS, ComputerUseLeaseGate, type ForbiddenRunSource } from "./lease-gate";
import type { ApprovalRequest } from "../../../shared/permission-approval";

describe("ensureComputerUseConversationGrant", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prompts once with target app, capabilities, and stop hint, then reuses in same conversation", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const capturedRequests: Omit<ApprovalRequest, "id">[] = [];
    const requestApprovalFn = vi.fn(async (req: Omit<ApprovalRequest, "id">) => {
      capturedRequests.push(req);
      return true;
    });

    const first = await ensureComputerUseConversationGrant({
      gate,
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      targetApp: "Notepad",
      accelerator: "Alt+Shift+X",
      requestApprovalFn,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.prompted).toBe(true);
    expect(requestApprovalFn).toHaveBeenCalledTimes(1);
    expect(capturedRequests[0]).toMatchObject({
      toolId: "computer_use",
      approvalTarget: "Notepad",
      risk: "input-control",
      runId: "run-1",
    });
    expect(capturedRequests[0].toolDescription).toContain("Notepad");
    expect(capturedRequests[0].toolDescription).toContain("点击");
    expect(capturedRequests[0].toolDescription).toContain("Alt+Shift+X");

    // Second task in the same conversation does not prompt again.
    const second = await ensureComputerUseConversationGrant({
      gate,
      conversationId: "conv-1",
      runId: "run-2",
      source: "code",
      targetApp: "Notepad",
      requestApprovalFn,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.prompted).toBe(false);
    expect(second.grant.grantId).toBe(first.grant.grantId);
    expect(requestApprovalFn).toHaveBeenCalledTimes(1);
  });

  it("re-prompts on new conversation, emergency stop, app restart, and 24h expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));

    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, now: () => Date.now() });
    const requestApprovalFn = vi.fn(async () => true);

    await ensureComputerUseConversationGrant({
      gate,
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      targetApp: "Notepad",
      requestApprovalFn,
    });
    expect(requestApprovalFn).toHaveBeenCalledTimes(1);

    // New conversation -> prompts again.
    await ensureComputerUseConversationGrant({
      gate,
      conversationId: "conv-2",
      runId: "run-2",
      source: "work",
      targetApp: "Notepad",
      requestApprovalFn,
    });
    expect(requestApprovalFn).toHaveBeenCalledTimes(2);

    // Emergency stop -> revokes and prompts again.
    gate.revoke("emergency-stop");
    await ensureComputerUseConversationGrant({
      gate,
      conversationId: "conv-1",
      runId: "run-3",
      source: "work",
      targetApp: "Notepad",
      requestApprovalFn,
    });
    expect(requestApprovalFn).toHaveBeenCalledTimes(3);

    // 24h - 1ms -> still granted, no prompt.
    vi.advanceTimersByTime(CONVERSATION_GRANT_TTL_MS - 1);
    const before24h = await ensureComputerUseConversationGrant({
      gate,
      conversationId: "conv-1",
      runId: "run-4",
      source: "work",
      targetApp: "Notepad",
      requestApprovalFn,
    });
    expect(before24h.ok && !before24h.prompted).toBe(true);
    expect(requestApprovalFn).toHaveBeenCalledTimes(3);

    // At 24h -> expired, prompts again.
    vi.advanceTimersByTime(1);
    const at24h = await ensureComputerUseConversationGrant({
      gate,
      conversationId: "conv-1",
      runId: "run-5",
      source: "work",
      targetApp: "Notepad",
      requestApprovalFn,
    });
    expect(at24h.ok && at24h.prompted).toBe(true);
    expect(requestApprovalFn).toHaveBeenCalledTimes(4);

    // App restart (new gate) -> prompts again.
    const restartedGate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, now: () => Date.now() });
    const afterRestart = await ensureComputerUseConversationGrant({
      gate: restartedGate,
      conversationId: "conv-1",
      runId: "run-6",
      source: "work",
      targetApp: "Notepad",
      requestApprovalFn,
    });
    expect(afterRestart.ok && afterRestart.prompted).toBe(true);
    expect(requestApprovalFn).toHaveBeenCalledTimes(5);
  });

  it("never prompts or grants when master switch is off, source is forbidden, or model param is used", async () => {
    const requestApprovalFn = vi.fn(async () => true);

    const disabledGate = new ComputerUseLeaseGate({ enabled: false });
    expect(
      await ensureComputerUseConversationGrant({
        gate: disabledGate,
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        targetApp: "Notepad",
        requestApprovalFn,
      }),
    ).toEqual({ ok: false, reason: "feature-disabled", prompted: false });
    expect(disabledGate.hasConversationGrant("conv-1")).toBe(false);

    const enabledGate = new ComputerUseLeaseGate({ enabled: true });
    for (const source of ["scheduler", "plugin-background", "channels", "chat", "partner-subrun"] satisfies ForbiddenRunSource[]) {
      expect(
        await ensureComputerUseConversationGrant({
          gate: enabledGate,
          conversationId: "conv-1",
          runId: "run-1",
          source,
          targetApp: "Notepad",
          requestApprovalFn,
        }),
      ).toEqual({ ok: false, reason: "untrusted-source", prompted: false });
    }

    expect(
      await ensureComputerUseConversationGrant({
        gate: enabledGate,
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        targetApp: "Notepad",
        fromModelParam: true,
        requestApprovalFn,
      }),
    ).toEqual({ ok: false, reason: "approval-required", prompted: false });

    expect(requestApprovalFn).not.toHaveBeenCalled();
    expect(enabledGate.hasConversationGrant("conv-1")).toBe(false);
  });

  it("does not skip prompt when allow_all or full mode is active, and records no grant if user denies", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true });
    const denyFn = vi.fn(async () => false);

    const denied = await ensureComputerUseConversationGrant({
      gate,
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      targetApp: "Notepad",
      permissionMode: "allow_all",
      toolAccessLevel: "full",
      requestApprovalFn: denyFn,
    });
    expect(denied).toEqual({ ok: false, reason: "approval-required", prompted: true });
    expect(denyFn).toHaveBeenCalledTimes(1);
    expect(gate.hasConversationGrant("conv-1")).toBe(false);
  });
});
