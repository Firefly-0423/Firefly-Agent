import { describe, expect, it, vi } from "vitest";
import { createDirectControlAuthority } from "./create-direct-control-authority";
import type { VerifiedForegroundTarget } from "../../../platform/computer-use/observe-target";
import { ComputerUseLeaseGate } from "../../../platform/computer-use/lease-gate";
import type { ToolContext } from "../../../tooling/registry/tool-context";
import { getToolRunScope } from "../../../tooling/registry/tool-context";
import { COMPUTER_USE_DIRECT_ID, createDirectControlTool, directControlCallScope } from "../../tools/computer-use-direct-tool";
import { parseDirectControlAction } from "../../../platform/computer-use/direct-control-action";

vi.mock("../../../platform/permission/permission", async importOriginal => ({
  ...await importOriginal<object>(),
  requestApproval: vi.fn(async () => true),
  getCurrentLevel: () => "per-action",
}));

describe("direct control tool to guarded helper", () => {
  for (const appId of ["notepad", "calculator"] as const) {
    it(`uses only the guarded ${appId} adapter and does not replay a used call`, async () => {
      const packageFamilyName = appId === "calculator" ? "Microsoft.WindowsCalculator_8wekyb3d8bbwe"
        : "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
      const verifiedApp = { appId, identityVerified: true, packageFamilyName };
      const target: VerifiedForegroundTarget = {
        hwnd: "123", pid: 5, processStartTime: 1700000000000000, windowsSessionId: 1,
        appId, verifiedAppId: appId, verifiedApp,
      };
      const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
      const invoke = vi.fn(async () => ({ state: "delivered" as const }));
      const close = vi.fn(async () => {});
      const prepare = vi.fn(async () => ({ invoke, close }));
      const backend = { isAvailable: () => true, stopAll: async () => true, prepare };
      const stop = vi.fn();
      const authority = createDirectControlAuthority({ gate, backend, readTarget: async () => target,
        isInputReady: () => true, startSafety: async () => ({ stop, isHealthy: () => true }) });
      const actionArgs = appId === "calculator" ? { app: appId, kind: "press", key: "7" }
        : { app: appId, kind: "type", text: "流萤" };
      const controller = new AbortController();
      const ctx: ToolContext = {
        userQuery: "synthetic", caller: "firefly", mode: "work", conversationId: "conv", runId: "run",
        signal: controller.signal, revalidateToolPermission: () => true,
        authorizedToolCall: { toolId: COMPUTER_USE_DIRECT_ID, approvalRequired: true, args: actionArgs },
      };
      const request = { action: parseDirectControlAction(actionArgs)!, conversationId: "conv", runId: "run", mode: "work" as const,
        signal: controller.signal, runScope: getToolRunScope(ctx), callScope: directControlCallScope(actionArgs) };
      const tool = createDirectControlTool(authority);
      await expect(tool.execute(actionArgs, ctx)).rejects.toMatchObject({ category: "permission_denied" });
      expect(await authority.authorize(request, () => true)).toBe(true);
      await expect(tool.execute(actionArgs, ctx)).resolves.toBe('{"state":"delivered"}');
      expect(prepare.mock.calls).toHaveLength(1);
      expect(invoke).toHaveBeenCalledOnce();
      expect(await authority.authorize(request, () => true)).toBe(false);
      await expect(tool.execute(actionArgs, ctx)).rejects.toMatchObject({ category: "permission_denied" });
      expect(invoke).toHaveBeenCalledOnce();
      controller.abort();
      expect(stop).toHaveBeenCalledOnce();
    });
  }
  it("does not invoke a prepared backend when the approved runtime signal changes", async () => {
    const appId = "calculator";
    const target: VerifiedForegroundTarget = {
      hwnd: "123", pid: 5, processStartTime: 1700000000000000, windowsSessionId: 1,
      appId, verifiedAppId: appId,
      verifiedApp: { appId, identityVerified: true, packageFamilyName: "Microsoft.WindowsCalculator_8wekyb3d8bbwe" },
    };
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    let current = true;
    const invoke = vi.fn(async () => ({ state: "delivered" as const }));
    const close = vi.fn(async () => {});
    const prepare = vi.fn(async () => { current = false; return { invoke, close }; });
    const stop = vi.fn();
    const backend = { isAvailable: () => true, stopAll: async () => true, prepare };
    const authority = createDirectControlAuthority({
      gate, backend, readTarget: async () => target, isInputReady: () => true,
      startSafety: async () => ({ stop, isHealthy: () => true }),
    });
    const controller = new AbortController();
    const request = {
      action: { app: "calculator", kind: "press", key: "7" } as const, conversationId: "conv",
      runId: "run", mode: "work" as const, signal: controller.signal, runScope: {}, callScope: {},
    };
    expect(await authority.authorize(request, () => current)).toBe(true);
    expect(await authority.execute({ ...request, action: { ...request.action, key: "8" } })).toBe("not-delivered");
    expect(prepare).not.toHaveBeenCalled();
    expect(await authority.execute(request)).toBe("not-delivered");
    expect(prepare).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    controller.abort();
    expect(stop).toHaveBeenCalledOnce();
  });
});

import { authorizeOperatorPlan, proposeDesktopSteps } from "../../tools/desktop-operator";

it("accepts only a bounded calculator request sourced from the parent user", () => {
  expect(proposeDesktopSteps("calculator 1+2")).toHaveLength(5);
  for (const query of ["click here", "calculator 1+2; send", "calculator 1+2+3", "calculator 12345+2", "calculator 1/0"]) {
    expect(proposeDesktopSteps(query)).toBeNull();
  }
});
it.each(["ok","abort","switch","unknown","worker","code","expire"])("guards Work operator: %s", async variant => {
  const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
  const controller = new AbortController();
  const appId = "calculator";
  const target = { hwnd: "123", pid: 5, processStartTime: 1700000000000000, windowsSessionId: 1,
    appId, verifiedAppId: appId, verifiedApp: { appId, identityVerified: true, packageFamilyName: "Microsoft.WindowsCalculator_8wekyb3d8bbwe" } } as const;
  let live: VerifiedForegroundTarget = target;
  const keys: string[] = [];
  let clock = 0;
  const authority = createDirectControlAuthority({
    gate, backend: { isAvailable: () => true, stopAll: async () => true, prepare: async action => ({
      close: async () => {}, invoke: async () => {
        if (action.kind === "press") keys.push(action.key);
        if (variant === "abort") controller.abort();
        if (variant === "switch") live = { ...target, hwnd: "124" };
        if (variant === "expire") clock += 31000;
        if (variant === "unknown") throw new Error("ambiguous");
        return { state: "delivered" as const };
      },
    }) }, readTarget: async () => live, isInputReady: () => true,
    startSafety: async () => ({ stop: () => {}, isHealthy: () => true }),
  });
  const args = { app: "calculator", kind: "calculate" };
  const ctx: ToolContext = {
    userQuery: "calculator 1+2", caller: "firefly", mode: variant === "code" ? "code" : "work", conversationId: "conv", runId: "run",
    signal: controller.signal, revalidateToolPermission: () => true,
    authorizedToolCall: { toolId: COMPUTER_USE_DIRECT_ID, approvalRequired: true, args },
  };
  const tool = createDirectControlTool(authority);
  try {
    const propose = async () => '["clear","left","add","right","equals"]';
    const accepted = await authorizeOperatorPlan(args, ctx, authority, () => true, propose, () => clock);
    if (variant === "code") expect(accepted).toBe(false);
    if (variant === "worker") Object.assign(ctx, { execution: { scope: { agentId: "worker" } } });
    if (variant === "ok") {
      const summary = await tool.execute(args, ctx);
      expect(keys).toEqual(["clear","1","add","2","equals"]);
      expect(JSON.parse(summary)).toMatchObject({ state:"delivered", collapsed:true, total:5 });
      expect(summary).not.toContain("calculator 1+2");
    } else {
      await expect(tool.execute(args, ctx)).rejects.toMatchObject({ retryable: false,
        effectState: ["worker","code"].includes(variant) ? "not_applied" : "unknown" });
      expect(keys).toHaveLength(["worker","code"].includes(variant) ? 0 : 1);
    }
    if (["expire", "switch", "unknown"].includes(variant)) {
      live = target;
      // A new single-key call has fresh args and a fresh call scope but the same Main run.
      const single = { app: "calculator", kind: "press", key: "7" } as const;
      expect(await authority.authorize({ action: single, conversationId: "conv", runId: "run", mode: "work",
        signal: controller.signal, runScope: getToolRunScope(ctx), callScope: directControlCallScope(single) }, () => true)).toBe(false);
      expect(gate.getConversationGrant("conv")).toBeNull();
      expect(keys).toHaveLength(1);
    }
    if (variant === "unknown") expect(await authorizeOperatorPlan({ ...args }, ctx, authority, () => true, propose)).toBe(false);
    await expect(tool.execute(args, ctx)).rejects.toMatchObject({ retryable: false });
  } finally { controller.abort(); }
});

it.each([null,"[]",'["clear","left","divide","right","equals"]','["clear","left","add","right","equals","send"]',
  '{"command":"click"}', "x".repeat(129)])("denies mismatched or unavailable child plans before any approval", async raw => {
  const ctx: ToolContext = { caller:"firefly", mode:"work", userQuery:"calculator 1+2", runId:"run",
    conversationId:"conv", signal:new AbortController().signal };
  const authority = { authorize: vi.fn(), execute: vi.fn(), stopUncertainRun: vi.fn(), isTrustedRun: () => true, isAvailable: () => true };
  const args = { app:"calculator", kind:"calculate" };
  const proposal = vi.fn(async () => raw);
  expect(await authorizeOperatorPlan(args, ctx, authority, () => true, proposal)).toBe(false);
  expect(proposal).toHaveBeenCalledExactlyOnceWith("add");
  expect(authority.authorize).not.toHaveBeenCalled();
  expect(authority.execute).not.toHaveBeenCalled();
});
