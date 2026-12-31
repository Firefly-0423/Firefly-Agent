import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentTaskModelBudget } from "../../model/context/task-model-budget";
import { execFileSync } from "node:child_process";
import type { ChatMessage, ChatResponse, ToolSpec } from "../../model/providers/types";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { FireflyRunOptions } from "./firefly-agent";

const { invokeLanguageModel, paths } = vi.hoisted(() => ({ invokeLanguageModel: vi.fn(), paths: { userData: "" } }));
vi.mock("electron", () => ({ app: { getPath: () => paths.userData, isPackaged: false, on: () => undefined } }));
vi.mock("../loop/agent-loop-llm", () => ({ callLLM: invokeLanguageModel, summarizeHistory: vi.fn() }));

import { runAgentLoopWithAdapter } from "./agent-loop-adapter";
import { getAgentRunStore } from "../loop/run-store";

beforeEach(() => { paths.userData = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-task-policies-")); invokeLanguageModel.mockReset(); });
afterEach(() => { fs.rmSync(paths.userData, { recursive: true, force: true }); paths.userData = ""; });

function options(runId: string, conversationMode: "work" | "code" | "chat"): FireflyRunOptions {
  return {
    runId, conversationId: "fixture-" + runId, conversationMode, resolvedWorkspaceRoot: paths.userData,
    settings: { provider: "openai", model: "fixture", baseUrl: "http://127.0.0.1:1", apiKey: "", contextWindowTokens: 100_000 },
    messages: [{ role: "user", content: "Check the fixture's text" }], tools: [], timeoutMs: 0,
    toolSystemContent: "", soulSystemBaseContent: "Fixture",
  } as FireflyRunOptions;
}
const reply: ChatResponse = { text: "fixture ready", toolCalls: [], finishReason: "stop", assistantMessage: { role: "assistant", content: "fixture ready" }, raw: {} };

it("the desktop Main entry admits Work/Code but leaves Chat unchanged", async () => {
  const scoped: boolean[] = [];
  invokeLanguageModel.mockImplementation(async () => {
    const budget = currentTaskModelBudget();
    scoped.push(Boolean(budget));
    budget?.reserve({ estimatedInput: 3_000, maxOutput: 800 }).settle({ input: 96, output: 12 });
    return reply;
  });
  for (const mode of ["work", "code", "chat"] as const)
    expect((await runAgentLoopWithAdapter(options("run-" + mode, mode), new AbortController().signal, vi.fn())).reply).toBe("fixture ready");
  expect(scoped).toEqual([true, true, false]);
  const journal = getAgentRunStore(paths.userData);
  expect(journal.get("run-work")?.taskModelBudget).toMatchObject({ charged: 108, attempts: 1 });
  expect(journal.get("run-code")?.taskModelBudget).toMatchObject({ charged: 108, attempts: 1 });
  expect(journal.get("run-chat")?.taskModelBudget).toBeUndefined();
});

it("publishes exactly the active Code parent budget and retires the review hook at loop end", async () => {
  const retire = vi.fn();
  const publish = vi.fn((_budget: NonNullable<ReturnType<typeof currentTaskModelBudget>>) => retire);
  const inspect = vi.fn(() => {
    const budget = currentTaskModelBudget();
    expect(budget).toBe(publish.mock.calls[0]?.[0]);
    expect(retire).not.toHaveBeenCalled();
    return reply;
  });
  invokeLanguageModel.mockImplementationOnce(inspect).mockResolvedValue(reply);
  const candidate = { ...options("review-budget-current", "code"), publishLocalCodeReviewBudget: publish };
  await expect(runAgentLoopWithAdapter(candidate, new AbortController().signal, vi.fn()))
    .resolves.toMatchObject({ terminal: { status: "success" } });
  expect(publish).toHaveBeenCalledOnce();
  expect(inspect).toHaveBeenCalledOnce();
  expect(retire).toHaveBeenCalledOnce();
  await runAgentLoopWithAdapter({ ...options("review-budget-work", "work"), publishLocalCodeReviewBudget: publish },
    new AbortController().signal, vi.fn());
  expect(publish).toHaveBeenCalledOnce();
});

it("same active workspace admits one Work/Code task at a time until the first loop terminates", async () => {
  let finishFirst!: (response: ChatResponse) => void;
  let waitForFirst!: () => void;
  const firstAtModel = new Promise<void>(resolve => { waitForFirst = resolve; });
  invokeLanguageModel.mockImplementationOnce(() => {
    waitForFirst();
    return new Promise<ChatResponse>(resolve => { finishFirst = resolve; });
  }).mockResolvedValue(reply);
  const controller = new AbortController();
  const first = runAgentLoopWithAdapter(options("run-first", "code"), controller.signal, vi.fn());
  await firstAtModel;
  const second = runAgentLoopWithAdapter(options("run-second", "work"), controller.signal, vi.fn());
  try {
    await expect.poll(() => getAgentRunStore(paths.userData).get("run-second")?.status).toBe("running");
    // A ready journal alone doesn't prove the model is held. Give the separate Git
    // inspection enough time to finish while the first model response is withheld.
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(invokeLanguageModel).toHaveBeenCalledTimes(1);
  } finally { finishFirst(reply); await Promise.all([first, second]); }
  expect(invokeLanguageModel).toHaveBeenCalledTimes(2);
});

it("cancelling a queued workspace task records cancellation with no model use and releases the later run", async () => {
  const { repositoryTaskWriteLeases } = await import("../../platform/git/task-write-leases");
  const watch = vi.spyOn(repositoryTaskWriteLeases, "acquire");
  const queued = new AbortController();
  const marker = new AbortController();
  const closeInterruption = vi.fn(async () => undefined), checkpoint = vi.fn(async () => undefined);
  let finish!: (response: ChatResponse) => void;
  let atWire!: () => void;
  const firstAtWire = new Promise<void>(resolve => { atWire = resolve; });
  invokeLanguageModel.mockImplementationOnce(() => {
    atWire();
    return new Promise<ChatResponse>(resolve => { finish = resolve; });
  }).mockResolvedValue(reply);
  const first = runAgentLoopWithAdapter(options("run-keeps-lock", "code"), marker.signal, vi.fn());
  await firstAtWire;
  const second = runAgentLoopWithAdapter({ ...options("run-cancel-queued", "work"),
    transcriptSink: { closeInterruption, checkpoint } as never }, queued.signal, vi.fn());
  // Consume a baseline rejection until the assertion below checks the terminal.
  void second.catch(() => undefined);
  try {
    await expect.poll(() => watch.mock.calls.length).toBe(2);
    expect(getAgentRunStore(paths.userData).get("run-cancel-queued")?.status).toBe("running");
    queued.abort();
    await expect(second).resolves.toMatchObject({ terminal: { status: "cancelled", externalEffectsMayContinue: false } });
    expect(invokeLanguageModel).toHaveBeenCalledTimes(1);
    expect(closeInterruption).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "user_cancel" }));
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(getAgentRunStore(paths.userData).get("run-cancel-queued")?.status).toBe("cancelled");
  } finally { finish(reply); await Promise.allSettled([first, second]); watch.mockRestore(); }
  await expect(runAgentLoopWithAdapter(options("run-after-queue-cancel", "work"), marker.signal, vi.fn()))
    .resolves.toMatchObject({ terminal: { status: "success" } });
  expect(invokeLanguageModel).toHaveBeenCalledTimes(2);
});

it("a budget journal failure before model startup records failure and releases the workspace", async () => {
  const owner = getAgentRunStore(paths.userData);
  const failOnce = vi.spyOn(owner, "recordTaskModelBudget").mockImplementationOnce(() => { throw Error("synthetic journal write failure"); });
  const controller = new AbortController();
  const checkpoint = vi.fn(async () => undefined);
  invokeLanguageModel.mockResolvedValue(reply);
  try {
    await expect(runAgentLoopWithAdapter({ ...options("run-journal-failure", "code"),
      transcriptSink: { checkpoint } as never }, controller.signal, vi.fn()))
      .resolves.toMatchObject({ terminal: { status: "runtime_error", reason: "MEMORY_TASK_TOKEN_BUDGET_UNAVAILABLE",
        errorSource: "context", externalEffectsMayContinue: false } });
    expect(owner.get("run-journal-failure")?.status).toBe("failed");
    expect(invokeLanguageModel).not.toHaveBeenCalled();
    expect(checkpoint).toHaveBeenCalledOnce();
  } finally { failOnce.mockRestore(); }
  await expect(runAgentLoopWithAdapter(options("run-after-journal-failure", "code"), controller.signal, vi.fn()))
    .resolves.toMatchObject({ terminal: { status: "success" } });
  expect(invokeLanguageModel).toHaveBeenCalledOnce();
});

it.each([false, true])("starts the queued Code run with only a currently approved plan, edited while waiting=%s", async edited => {
  const { repositoryTaskWriteLeases } = await import("../../platform/git/task-write-leases");
  const workspace = path.join(paths.userData, "calendar-worktree");
  fs.mkdirSync(workspace);
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  const queuedConfig = { ...options("queued-calendar", "code"), resolvedWorkspaceRoot: workspace };
  const conversation = queuedConfig.conversationId!;
  const original = "PLAN_A: Review the current calendar before organizing appointments.";
  const updated = "PLAN_B: Keep current appointments and only collect notes.";
  const plan = await import("../tools/plan-mode");
  const { approveFixturePlan } = await import("../tools/plan-mode.test-support");
  plan.enterPlanDiscussing(conversation, workspace);
  const file = plan.getPlanPath(conversation);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, original);
  plan.markPlanWritten(conversation);
  expect(plan.moveToReview(conversation)).toBe(true);
  expect(approveFixturePlan(conversation, original)).toBe(true);

  const useCalendar: ToolDefinition["execute"] = vi.fn(async () => "calendar tool not needed");
  const modelTool = (id: string, risk: "fs-read" | "fs-write", effectKind: "read" | "mutation"): ToolDefinition => ({
    id, name: id, description: "Ordinary calendar operation", risk, effectKind, enabled: true,
    inputSchema: { type: "object", properties: {} }, execute: useCalendar,
  });
  const calls = [modelTool("read_file", "fs-read", "read"), modelTool("write_file", "fs-write", "mutation")];
  let secondAcquired = false, acquiredCount = 0;
  const acquire = repositoryTaskWriteLeases.acquire.bind(repositoryTaskWriteLeases);
  const watch = vi.spyOn(repositoryTaskWriteLeases, "acquire").mockImplementation((...args) => {
    const started = acquire(...args);
    if (++acquiredCount === 2) void started.then(() => { secondAcquired = true; }, () => undefined);
    return started;
  });

  let reachedFirst!: () => void;
  let releaseFirst!: (response: ChatResponse) => void;
  const firstAtModel = new Promise<void>(resolve => { reachedFirst = resolve; });
  const heldReply = new Promise<ChatResponse>(resolve => { releaseFirst = resolve; });
  invokeLanguageModel.mockImplementationOnce(() => { reachedFirst(); return heldReply; }).mockResolvedValue(reply);
  const controller = new AbortController();
  const first = runAgentLoopWithAdapter({ ...options("first-calendar", "work"), resolvedWorkspaceRoot: workspace }, controller.signal, vi.fn());
  let queued: ReturnType<typeof runAgentLoopWithAdapter> | undefined;
  try {
    await firstAtModel;
    queued = runAgentLoopWithAdapter({ ...queuedConfig, tools: calls }, controller.signal, vi.fn());
    void queued.catch(() => undefined);
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
    expect(secondAcquired).toBe(false);
    expect(invokeLanguageModel).toHaveBeenCalledTimes(1);
    const waiting = getAgentRunStore(paths.userData).get("queued-calendar");
    expect(waiting?.status).toBe("running");
    expect(JSON.stringify(waiting?.messages)).not.toContain(original);
    if (edited) fs.writeFileSync(file, updated);
    releaseFirst(reply);

    await expect(queued).resolves.toMatchObject({ terminal: { status: "success" } });
    expect(secondAcquired).toBe(true);
    expect(invokeLanguageModel).toHaveBeenCalledTimes(2);
    const [, , messages, tools] = invokeLanguageModel.mock.calls[1] as unknown as [unknown, unknown, ChatMessage[], ToolSpec[]];
    const outgoing = JSON.stringify(messages);
    expect(messages).toContainEqual({ role: "user", content: "Check the fixture's text" });
    expect(tools.some(tool => tool.name === "read_file")).toBe(true);
    expect(tools.some(tool => tool.name === "write_file")).toBe(!edited);
    const capabilities = tools.find(tool => tool.name === "delegate_agent")?.parameters?.properties?.capability?.enum;
    expect(capabilities?.includes("coder") ?? false).toBe(!edited);
    const journal = getAgentRunStore(paths.userData).get("queued-calendar");
    if (edited) {
      expect(plan.getPlanState(conversation)).toBe("PLAN_DISCUSSING");
      expect(plan.hasPlanWrittenThisRun(conversation)).toBe(true);
      expect(outgoing).not.toContain(original);
      expect(outgoing).not.toContain(updated);
      expect(outgoing).not.toContain("用户已批准以下实施计划");
      expect(outgoing).toContain("重新预览并批准");
      expect(journal?.request.enabledToolIds).not.toContain("write_file");
      expect(JSON.stringify(journal?.messages)).not.toContain(original);
    } else {
      expect(outgoing).toContain(original);
      expect(outgoing).toContain("用户已批准以下实施计划");
      expect(plan.getPlanState(conversation)).toBe("NORMAL");
      expect(journal?.request.enabledToolIds).toContain("write_file");
    }
    expect(useCalendar).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, "utf8")).toBe(edited ? updated : original);
  } finally {
    releaseFirst(reply);
    controller.abort();
    await Promise.allSettled([first, queued]);
    watch.mockRestore();
    plan.exitPlanMode(conversation);
  }
});

it.each([
 ["model_interrupted","model_interrupted"],["timeout","timeout"],["max_rounds","max_rounds"],["stopped",undefined]
] as const)("actual ordinary adapter preserves terminal checkpoint and Code plan for %s (without mistaking its quiesce for user stop)",async (kind,expected)=>{
 const {ConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
 const {createTranscriptSink}=await import("../loop/transcript-sink");
 const plan=await import("../tools/plan-mode"),{approveFixturePlan}=await import("../tools/plan-mode.test-support");
 const runId="continuation-"+kind, cfg=options(runId,"code"),conversationId=cfg.conversationId!,root=paths.userData;
 const store=new ConversationTranscriptStore(root),owner=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:root});
 const controller=new AbortController(),binding={workspaceRoot:root,bindingId:"trusted-owner",boundAt:1,displayName:"fixture"};
 const authority={binding,directoryCurrent:()=>true,observedDirectoryKey:()=>true};
 const planText="- Review synthetic fixture";
 try{
   expect(plan.enterPlanDiscussing(conversationId,root,authority).ok).toBe(true);
   const file=plan.getPlanPath(conversationId);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,planText);
   plan.markPlanWritten(conversationId);expect(plan.moveToReview(conversationId)).toBe(true);
   expect(approveFixturePlan(conversationId,planText)).toBe(true);
   await store.append(conversationId,{id:"user",runId,turnId:"user",revision:1,kind:"user",payload:{text:"synthetic"}});
   const sink=createTranscriptSink({store,conversationId,runId,assistantTurnId:"answer"});
   const owned={...cfg,executionMode:"work" as const,workspaceAuthority:authority,transcriptSink:sink,
     memoryRun:{bindSink:(s:unknown)=>s} as never,workCodeContinuation:{workspaceBindingId:binding.bindingId,
       canonicalIncarnation:store.workspaceSessionIncarnation(conversationId,false)!,canonicalUserEntryId:"user",canonicalUserTurnId:"user",canonicalUserRevision:1,current:()=>!controller.signal.aborted},
     ...(kind==="timeout"?{runTimeoutMs:20}:{}),...(kind==="max_rounds"?{maxToolRounds:1}:{})};
   if(kind==="model_interrupted")invokeLanguageModel.mockRejectedValue(Object.assign(Error("E_MODEL_CONNECTION_LOST"),{code:"E_MODEL_CONNECTION_LOST"}));
   else if(kind==="timeout")invokeLanguageModel.mockImplementation(async(_vendor,_layers,_messages,_tools,_config,signal:AbortSignal)=>new Promise((resolve,reject)=>{
     if(signal.aborted){reject(signal.reason);return;}
     const timer=setTimeout(()=>resolve(reply),1000);signal.addEventListener("abort",()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
   }));
   else if(kind==="stopped")invokeLanguageModel.mockImplementation(async(_vendor,_layers,_messages,_tools,_config,signal:AbortSignal)=>{controller.abort();throw signal.reason;});
   else{
     const call={id:"todo-once",name:"update_todo",arguments:JSON.stringify({todos:[{id:"pending",content:"Inspect fixture",status:"pending"}]})};
     invokeLanguageModel.mockResolvedValue({text:"",toolCalls:[call],finishReason:"tool_calls",assistantMessage:{role:"assistant",toolCalls:[call]},raw:{}});
   }
   await runAgentLoopWithAdapter(owned,controller.signal,vi.fn());
   const journal=getAgentRunStore(root),saved=journal.get(runId)!;
   if(expected){
     expect(saved).toMatchObject({status:"interrupted",recoveryReason:expected});
     expect(journal.getLatestWorkCodeRecovery(conversationId,"code")?.runId).toBe(runId);
     expect(plan.getPlanState(conversationId)).toBe("EXECUTING");
   }else{
     expect(saved.status).toBe("cancelled");
     expect(saved.recoveryReason).toBeUndefined();
     expect(journal.getLatestWorkCodeRecovery(conversationId,"code")).toBeNull();
     expect(plan.getPlanState(conversationId)).toBe("NORMAL");
   }
 }finally{controller.abort();plan.exitPlanMode(conversationId);owner.close();}
});
