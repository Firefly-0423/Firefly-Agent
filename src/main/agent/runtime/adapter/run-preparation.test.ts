import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

const collaborators = vi.hoisted(() => ({
  plan: vi.fn(), layers: vi.fn(), transcript: vi.fn(), create: vi.fn(), lookup: vi.fn(), recover: vi.fn(), recoverWork:vi.fn(), latest:vi.fn(), enabled: vi.fn(),
}));
vi.mock("electron", () => ({ app: { getPath: vi.fn(() => "D:\\isolated-profile") } }));
vi.mock("./plan-lifecycle", () => ({ preparePlanRunContext: collaborators.plan }));
vi.mock("./prompt-builder", async actual => ({
  ...await actual<typeof import("./prompt-builder")>(),
  buildAgentLoopPromptLayers: collaborators.layers,
  materializeAgentLoopStartTranscript: collaborators.transcript,
}));
vi.mock("../../loop/run-store", () => ({ getAgentRunStore: () => ({ create: collaborators.create, get: collaborators.lookup, getLatestWorkCodeRecovery:collaborators.latest }) }));
vi.mock("../../loop/run-recovery", () => ({ prepareAgentRunRecovery: collaborators.recover, prepareWorkCodeRecoveryState:collaborators.recoverWork }));
vi.mock("../../../tooling/registry/tool-registry", () => ({ toolRegistry: { getEnabledTools: collaborators.enabled } }));
import { prepareAgentLoopRun } from "./run-preparation";
import { isTrustedInternalTranscriptMessage } from "../../../model/prompt/internal-transcript";

beforeEach(() => {
  vi.resetAllMocks();
  collaborators.plan.mockResolvedValue({ planState: undefined });
  collaborators.layers.mockReturnValue({ stablePrefix: "Reusable system layer", runtimeContext: "Current workspace", mode: "work" });
  collaborators.transcript.mockImplementation(({ messages }) => [...messages, { role: "user", content: "Prepared runtime facts" }]);
  collaborators.enabled.mockReturnValue([]);
});

const options = () => ({
  runId: "preflight-copper", conversationId: "thread-copper", conversationMode: "work",
  settings: { provider: "custom", baseUrl: "https://model.invalid/v1", model: "test-model", apiKey: "" },
  messages: [{ role: "user", content: "Audit this workspace" }], toolSystemContent: "", soulSystemBaseContent: "Project persona",
});

describe("Run preparation persistence boundary", () => {
  it("materializes runtime facts before persisting the final transcript and static prompt identity", async () => {
    const prepared = await prepareAgentLoopRun(options() as never, new AbortController().signal);
    expect(collaborators.transcript.mock.invocationCallOrder[0]).toBeLessThan(collaborators.create.mock.invocationCallOrder[0]);
    expect(collaborators.create).toHaveBeenCalledTimes(1);
    expect(prepared.runId).toEqual("preflight-copper");
    expect(prepared.systemPrompt).toEqual("Reusable system layer");
    expect(prepared.runMessages).toEqual([
      { role: "user", content: "Audit this workspace" }, { role: "user", content: "Prepared runtime facts" },
      expect.objectContaining({ role: "user", visibility: "internal", content: expect.stringMatching(/^\[EFFORT_POLICY\]\nStandard/u),
        internal: expect.objectContaining({ kind: "effort_policy", runId: "preflight-copper" }) }),
    ]);
    expect(isTrustedInternalTranscriptMessage(prepared.runMessages[2])).toBe(true);
    expect(collaborators.create).toHaveBeenCalledWith({
      conversationId: "thread-copper", runId: "preflight-copper", messages: prepared.runMessages,
      request: {
        provider: "custom", model: "test-model", contextWindowTokens: undefined, mode: "work",
        promptFingerprint: createHash("sha256").update(JSON.stringify("Reusable system layer")).digest("hex"),
        toolSchemaFingerprint: createHash("sha256").update("[]").digest("hex"), enabledToolIds: [],
      },
    });
    expect(prepared.agentLoopPromptLayers).toEqual({ stablePrefix: "Reusable system layer", mode: "work" });
  });

  it("prepares an explicitly requested but unavailable March 7 without parent history or normal tools", async () => {
    const prepared = await prepareAgentLoopRun({
      ...options(), executionMode: "work", desktopOperatorRequest: "观察合成灯板",
      messages: [{ role: "user", content: "PRIVATE_PARENT_HISTORY_MARKER" }],
    } as never, new AbortController().signal);
    expect(prepared.runMessages).toStrictEqual([{ role: "user", content: "观察合成灯板" }]);
    expect(prepared.tools).toEqual([]);
    expect(prepared.desktopOperatorBlocked).toBeTruthy();
    expect(JSON.stringify(prepared)).not.toContain("PRIVATE_PARENT_HISTORY_MARKER");
    expect(collaborators.layers).not.toHaveBeenCalled();
    expect(collaborators.create).toHaveBeenCalledWith(expect.objectContaining({
      request: expect.objectContaining({ isolatedDesktopOperator: "march7" }),
    }));
    expect(collaborators.plan).not.toHaveBeenCalled();
  });

  it("reads plan state without mutating a pending PLAN_REVIEW when March 7 is requested in code mode", async () => {
    const prepared = await prepareAgentLoopRun({
      ...options(), conversationMode: "code", executionMode: "work", desktopOperatorRequest: "观察合成灯板",
    } as never, new AbortController().signal);
    expect(prepared.desktopOperatorBlocked).toBeTruthy();
    expect(collaborators.plan).not.toHaveBeenCalled();
  });

  it("rejects an unidentified run before touching plan state or the store", async () => {
    await expect(prepareAgentLoopRun({ ...options(), runId: "" } as never, new AbortController().signal)).rejects.toThrow(
      "[AgentLoopAdapter] options.runId is required. FireflyAgent.runWithEvents must populate it before invoking the adapter.",
    );
    expect(collaborators.plan).not.toHaveBeenCalled();
    expect(collaborators.create).not.toHaveBeenCalled();
  });
});

it("restores only canonical current history and passes a whitelist, never the old provider transcript", async()=>{
 const old={conversationId:"thread-copper",runId:"previous",status:"interrupted",rounds:2,cache:{cacheEpoch:3,epochReason:"run_start"},
   recoveryReason:"timeout",toolCalls:[],state:{todoItems:[{id:"OLD_SECRET_ID",activeForm:"OLD_SECRET_ACTIVE",content:"OLD_SECRET_CONTENT",status:"pending"}],uncertainEffects:[],inboundTaint:{tainted:true,signals:["SECRET"]}},
   messages:[{role:"user",content:"STALE_PRIVATE_HISTORY"}]};
 collaborators.lookup.mockReturnValue(old);
 collaborators.latest.mockReturnValue(old);
 collaborators.recoverWork.mockReturnValue({state:{todoItems:[],uncertainEffects:[]},cache:{cacheEpoch:4,epochReason:"recovery"},recoveryContext:"safe state"});
 const binding={workspaceRoot:"C:\\synthetic",bindingId:"live",boundAt:1,displayName:"synthetic"};
 const prepared=await prepareAgentLoopRun({...options(),executionMode:"work",resumeFromRunId:"previous",resolvedWorkspaceRoot:binding.workspaceRoot,
   transcriptSink:{} as never,memoryRun:{} as never,workspaceAuthority:{binding,directoryCurrent:()=>true,observedDirectoryKey:()=>true},
   workCodeContinuation:{workspaceBindingId:"live",canonicalIncarnation:"fixture-incarnation",canonicalUserEntryId:"user-entry",canonicalUserTurnId:"user",canonicalUserRevision:1,sourceRunId:"previous",current:()=>true,readEvidence:async()=>({toolResults:[],uncertainEffects:[]})}
 } as never,new AbortController().signal);
 expect(prepared.runMessages[0]).toEqual(options().messages[0]);
 expect(JSON.stringify(prepared.runMessages)).not.toContain("STALE_PRIVATE_HISTORY");
 expect(collaborators.recover).not.toHaveBeenCalled();
 const [checkpoint,evidence]=collaborators.recoverWork.mock.calls[0];
 expect(checkpoint).not.toHaveProperty("messages");
 expect(checkpoint.state).not.toHaveProperty("inboundTaint");
 expect(checkpoint.state.todoItems).toEqual([]);
 expect(JSON.stringify(checkpoint)).not.toContain("OLD_SECRET");
 expect(evidence).toEqual({toolResults:[],uncertainEffects:[]});
 expect(collaborators.create).toHaveBeenCalledWith(expect.objectContaining({resumedFromRunId:"previous",request:expect.objectContaining({workCodeRecoveryEligible:true,workspaceBindingId:"live"})}));
});

it("rejects non-desktop restoration without the current owner before plan or model state can be touched",async()=>{
 collaborators.lookup.mockReturnValue({conversationId:"thread-copper",runId:"previous",status:"interrupted",messages:[]});
 await expect(prepareAgentLoopRun({...options(),resumeFromRunId:"previous"} as never,new AbortController().signal)).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
 expect(collaborators.plan).not.toHaveBeenCalled();
 expect(collaborators.recover).not.toHaveBeenCalled();
 expect(collaborators.create).not.toHaveBeenCalled();
});

it("preserves only statuses from a canonical visible and matched notebook, never old labels, IDs, or activeForm",async()=>{
 const old={conversationId:"thread-copper",runId:"previous",status:"interrupted",rounds:2,cache:{cacheEpoch:3,epochReason:"run_start"},
   toolCalls:[],state:{todoItems:[{id:"PRIVATE_FILE_PATH",content:"PRIVATE_ATTACHMENT_TEXT",activeForm:"PRIVATE_ACTIVE",status:"in_progress"}],uncertainEffects:[]}};
 collaborators.lookup.mockReturnValue(old);collaborators.latest.mockReturnValue(old);
 collaborators.recoverWork.mockImplementation(checkpoint=>({state:{todoItems:checkpoint.state.todoItems,uncertainEffects:[]},cache:{cacheEpoch:4,epochReason:"recovery"},recoveryContext:"verified progress"}));
 const binding={workspaceRoot:"C:\\synthetic",bindingId:"live",boundAt:1,displayName:"synthetic"};
 const evidence={toolResults:[{conversationId:"thread-copper",runId:"previous",assistantEntryId:"actual-assistant",toolCallId:"todo-pair",toolName:"update_todo",outcome:"success"}],uncertainEffects:[]};
 const base={...options(),executionMode:"work",resumeFromRunId:"previous",resolvedWorkspaceRoot:binding.workspaceRoot,
   transcriptSink:{} as never,memoryRun:{} as never,workspaceAuthority:{binding,directoryCurrent:()=>true,observedDirectoryKey:()=>true},
   workCodeContinuation:{workspaceBindingId:"live",canonicalIncarnation:"fixture-incarnation",canonicalUserEntryId:"user-entry",canonicalUserTurnId:"user",canonicalUserRevision:1,sourceRunId:"previous",current:()=>true,readEvidence:async()=>evidence}};
 const call={role:"assistant",toolCalls:[{id:"todo-pair",name:"update_todo",arguments:'{"todos":[]}' }]};
 const result={role:"tool",toolCallId:"todo-pair",content:JSON.stringify({outcome:"success",output:JSON.stringify({items:old.state.todoItems})})};
 const current=await prepareAgentLoopRun({...base,messages:[call,result,...options().messages]} as never,new AbortController().signal);
 expect(current.initialState?.todoItems).toMatchObject([{id:"recovery-step-1",status:"in_progress"}]);
 expect(JSON.stringify(current.initialState)).not.toContain("PRIVATE_");
 const withdrawn=await prepareAgentLoopRun(base as never,new AbortController().signal);
 expect(withdrawn.initialState?.todoItems).toEqual([]);
});
