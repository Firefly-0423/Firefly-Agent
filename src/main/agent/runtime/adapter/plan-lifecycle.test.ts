import { beforeEach, describe, expect, it, vi } from "vitest";

const services = vi.hoisted(() => ({
  userPlanning:vi.fn(),assertRun:vi.fn(),assertTarget:vi.fn(),state: vi.fn(), supplement: vi.fn(), approved: vi.fn(), reopen: vi.fn(), release: vi.fn(), read: vi.fn(),
}));
vi.mock("fs", () => ({ promises: { readFile: services.read } }));
vi.mock("../../tools/plan-mode", () => ({
  isUserPlanning:services.userPlanning,assertPlanForRun:services.assertRun,assertPlanTarget:services.assertTarget,
  getPlanState: services.state, supplementPlan: services.supplement, getApprovedPlan: services.approved,
  reopenChangedPlan: services.reopen, completeExecution: services.release,
}));
import { completePlanRun, preparePlanRunContext } from "./plan-lifecycle";

beforeEach(() => {
  vi.resetAllMocks();
  services.approved.mockReturnValue({ review: { planPath: "D:\\workspace\\approved.md" }, content: " \n- Verify cancellation\n " });
  services.release.mockReturnValue("D:\\workspace\\approved.md");
});

describe("Plan state at run boundaries", () => {
  it("ignores saved plan state and never publishes completion for Chat", async () => {
    services.state.mockReturnValue("EXECUTING");
    const send = vi.fn();
    expect(await preparePlanRunContext({ mode: "chat", threadId: "old-plan" })).toEqual({ planState: undefined });
    completePlanRun({ mode: "chat", threadId: "old-plan", runId: "r", runStatus: "completed",
      planState: "EXECUTING", signal: new AbortController().signal, send });
    expect(services.state).not.toHaveBeenCalled();
    expect(services.read).not.toHaveBeenCalled();
    expect(services.release).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("reopens review before capturing the discussion state", async () => {
    services.state.mockReturnValueOnce("PLAN_REVIEW").mockReturnValueOnce("PLAN_DISCUSSING");
    services.supplement.mockReturnValue(true);
    expect(await preparePlanRunContext({ mode: "code", threadId: "planning-thread" })).toEqual({
      planState: "PLAN_DISCUSSING", planFact: "[PLAN_STATE]\nPLAN_DISCUSSING\n收到追加修改，原版本不视为批准。\n只讨论和读取；草稿未批准，不可派写入工作。按现有计划入口送审。",
    });
    expect(services.read).not.toHaveBeenCalled();
    expect(services.supplement).toHaveBeenCalledExactlyOnceWith("planning-thread");
    expect(services.state.mock.invocationCallOrder[0]).toBeLessThan(services.supplement.mock.invocationCallOrder[0]);
    expect(services.supplement.mock.invocationCallOrder[0]).toBeLessThan(services.state.mock.invocationCallOrder[1]);
  });

  it("publishes completion after releasing an execution prepared for this run", () => {
    const send = vi.fn();
    completePlanRun({ mode: "code", threadId: "planning-thread", runId: "execution-violet", planState: "EXECUTING", runStatus: "completed", signal: new AbortController().signal, send });
    expect(services.release).toHaveBeenCalledExactlyOnceWith("planning-thread");
    expect(services.release.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: "CUSTOM", name: "firefly.plan.completed", threadId: "planning-thread", runId: "execution-violet",
      value: { planPath: "D:\\workspace\\approved.md", runStatus: "completed" },
    });
  });

  it.each(["failed", "cancelled", "halted", "aborted"] as const)("releases execution without a completion notice for %s", state => {
    const send = vi.fn();
    completePlanRun({ mode: "code", threadId: "planning-thread", runId: "execution-violet", planState: "EXECUTING",
      runStatus: state === "aborted" ? "completed" : state, signal: state === "aborted" ? AbortSignal.abort() : new AbortController().signal, send });
    expect(services.release).toHaveBeenCalledExactlyOnceWith("planning-thread");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["NORMAL", "PLAN_DISCUSSING", undefined, "PLAN_REVIEW"] as const)("does not consume a later approval when prepared in %s", planState => {
    const send = vi.fn();
    completePlanRun({ planState, mode: "code", threadId: "planning-thread", runId: "execution-violet", runStatus: "completed", signal: new AbortController().signal, send });
    expect(services.release).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not append older approval text if the state changed while reading it", async () => {
    services.state.mockReturnValueOnce("EXECUTING").mockReturnValueOnce("EXECUTING").mockReturnValue("NORMAL");
    services.read.mockResolvedValue("Earlier local fixture.");
    expect(await preparePlanRunContext({ mode: "code", threadId: "planning-thread" })).toEqual({ planState: "NORMAL" });
    expect(services.read).toHaveBeenCalledOnce();
  });

  it("awaits and trims the approved plan when preparing an executing run", async () => {
    services.state.mockReturnValue("EXECUTING");
    services.read.mockResolvedValue(" \n- Verify cancellation\n ");
    const approved=services.approved();
    const prepared=await preparePlanRunContext({ mode: "code", threadId: "planning-thread" });
    expect(prepared.approvedPlan).toBe(approved);
    expect(prepared).toEqual({
      planState: "EXECUTING", approvedPlan:approved,planContextBlock: "[PLAN_CONTEXT]\n用户已批准以下实施计划。请严格按计划清单顺序执行，用 update_todo 维护任务进度：\n\n- Verify cancellation",
      planFact: "[PLAN_STATE]\nEXECUTING\n按已批准计划推进，原有文件权限和逐项审批仍然生效。\n[PLAN_CONTEXT]\n用户已批准以下实施计划。请严格按计划清单顺序执行，用 update_todo 维护任务进度：\n\n- Verify cancellation",
    });
    expect(services.read).toHaveBeenCalledExactlyOnceWith("D:\\workspace\\approved.md", "utf8");
  });
});

it("retains an executing plan only when Main has classified the ordinary task as recoverable",()=>{
 const send=vi.fn();
 completePlanRun({mode:"code",threadId:"planning-thread",runId:"execution-violet",planState:"EXECUTING",
  runStatus:"failed",signal:new AbortController().signal,canResumeOrdinaryTask:true,send});
 expect(services.release).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();
});

it("only offers workspace FIREFLY.md workflow lookup in an explicitly requested planning discussion; does not read it",async()=>{
  services.state.mockReturnValue("PLAN_DISCUSSING");services.userPlanning.mockReturnValue(true);
  expect((await preparePlanRunContext({mode:"code",threadId:"t"})).planFact).toContain("FIREFLY.md");
  services.userPlanning.mockReturnValue(false);
  expect((await preparePlanRunContext({mode:"code",threadId:"t"})).planFact).not.toContain("FIREFLY.md");
  expect(services.read).not.toHaveBeenCalled();
});
