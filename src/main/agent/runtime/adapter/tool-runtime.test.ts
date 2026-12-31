import { createInteractiveExecutionExclusion } from "../../../base/lifecycle/interactive-execution-exclusion";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { getById, checkPermission, getCurrentLevel, createAgentExecutor, taskStore, toolOutputStore } = vi.hoisted(() => ({
  getById: vi.fn(),
  checkPermission: vi.fn(),
  getCurrentLevel: vi.fn(() => "read-only"),
  createAgentExecutor: vi.fn((_input: Parameters<typeof import("../persistent-agent-runtime").createAgentExecutor>[0]) => vi.fn()),
  taskStore: vi.fn(),
  toolOutputStore: vi.fn(),
}));

vi.mock("../../../tooling/registry/tool-registry", async original => ({
  ...await original<typeof import("../../../tooling/registry/tool-registry")>(), toolRegistry: { getById },
}));
vi.mock("../../../platform/permission/permission", () => ({ checkPermission, getCurrentLevel }));
vi.mock("../persistent-agent-runtime", () => ({ createAgentExecutor }));
vi.mock("../../../model/config/model-settings", () => ({ loadModelSettings: () => ({ modelProfiles: [], agentModelProfiles: {} }) }));
vi.mock("../../tasks/task-session-store", () => ({ getTaskSessionStore: taskStore }));
vi.mock("../../loop/tool-output/file-tool-output-store", () => ({ FileToolOutputStore: toolOutputStore }));
vi.mock("./event-mapper", () => ({ sendTaskLifecycleAsAgui: vi.fn() }));
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: vi.fn(() => "E:\\synthetic-firefly-runtime") } }));

import * as cuaRouting from "../../../platform/computer-use/cua-route-advisor";
const stream = vi.hoisted(() => vi.fn());
vi.mock("../../../model/providers", async original => ({
  ...await original<typeof import("../../../model/providers")>(), streamChatWithSdk: stream,
}));
vi.mock("../../../base/storage/token-usage-store", () => ({
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordRequest: vi.fn(),
}));

import { runAgentLoop } from "../../loop/agent-loop";
import type { TranscriptSink } from "../../loop/transcript-sink";
import type { ChatRequest, VendorConfig } from "../../../model/providers/types";
import { getAdapterForConfig } from "../../../model/providers";
import { prepareModelCall } from "../../../model/providers/prepared-model-call";
import { CUSTOM_ENDPOINT_PROVIDERS } from "../../../../shared/custom-endpoint-state";
import { createBrowserWorkspaceTool } from "../../tools/browser-workspace-tool";
import { prepareToolRuntime } from "./tool-runtime";
import { createDesktopControlTool } from "../desktop-control-tool";
import { createDesktopControlOwner } from "../desktop-control-owner";
import type { DesktopRunAccess } from "../desktop-control-owner";
import { enterPlanDiscussing, markPlanWritten, moveToReview, resetPlanSessionsForTest } from "../../tools/plan-mode";
import { approveFixturePlan } from "../../tools/plan-mode.test-support";

const testRead = { id: "read_file", name: "Read", description: "Read fixture", enabled: true,
  risk: "fs-read", effectKind: "read", inputSchema: { type: "object", properties: {} }, execute: async () => "" };
const testWrite = { id: "write_file", name: "Write", description: "Write fixture", enabled: true,
  risk: "fs-write", effectKind: "mutation", inputSchema: { type: "object", properties: {} }, execute: async () => "" };

function prepareRuntime(mode: "code" | "chat" | "work" = "code", permissionMode: "normal" | "allow_all" = "normal", identity: { runId?: string } = { runId: "run-synthetic" }) {
  return prepareToolRuntime({
    options: { conversationId: "plan-runtime", conversationMode: mode, permissionMode,
      settings: { provider: "synthetic", baseUrl: "", model: "model", apiKey: "" },
      messages: [{ role: "user", content: "Inspect synthetic plan" }] } as never,
    signal: new AbortController().signal,
    prepared: { threadId: "plan-runtime", runId: identity.runId, systemPrompt: "system",
      vendorConfig: {}, tools: [testRead, testWrite], runStore: {} } as never,
    sendBaseEvent: vi.fn(),
  });
}

describe("harness tool runtime", () => {
  beforeEach(() => {
    getById.mockReset();
    getCurrentLevel.mockReset();
    getCurrentLevel.mockReturnValue("read-only");
    resetPlanSessionsForTest();
    checkPermission.mockReset();
    createAgentExecutor.mockClear();
    checkPermission.mockResolvedValue({ allowed: true });
    getById.mockReturnValue({
      id: "read_file",
      name: "Read File",
      description: "reads a file",
      risk: "safe",
    });
  });


  it.each([
    { label: "ordinary Work with old preview enabled", explicit: false, mode: "foreground", legacy: true, current: true, backgroundAvailable: true, admitted: true },
    { label: "addressed March 7 with Firefly foreground and no preview flags", explicit: true, mode: "foreground", legacy: false, current: true, backgroundAvailable: true, admitted: true },
    { label: "addressed March 7 in existing background mode", explicit: true, mode: "background", legacy: false, current: true, backgroundAvailable: true, admitted: true },
    { label: "unavailable March 7", explicit: true, mode: "readonly", legacy: false, current: true, backgroundAvailable: true, admitted: false },
    { label: "March 7 without a background driver despite available foreground", explicit: true, mode: "foreground", legacy: false, current: true, backgroundAvailable: false, admitted: false },
    { label: "stale March 7", explicit: true, mode: "foreground", legacy: false, current: false, backgroundAvailable: true, admitted: false },
  ] as const)("only sends $label down its authorized desktop path", async ({ explicit, mode, legacy, current, backgroundAvailable, admitted }) => {
    getCurrentLevel.mockReturnValue("per-action");
    const execute = vi.fn(async (_access: DesktopRunAccess) => ({ state: "observed" }));
    const tool = createDesktopControlTool({
      selectedMode: (lane: string) => lane === "march7" && mode !== "readonly" ? "background" : mode, execute,
    } as never, lane => lane === "firefly" || backgroundAvailable, legacy ? { privateObservationTrial: true } : undefined);
    getById.mockReturnValue(tool);
    const target = new AbortController();
    if (!current) target.abort();
    const options = {
      conversationId: "march-route-fixture", conversationMode: "work", executionMode: "work", runId: "march-run",
      settings: { multimodal: true, contextWindowTokens: 96_000 }, isDesktopControlCurrent: () => true, desktopControlTargetSignal: target.signal,
      messages: [{ role: "user", content: "请操作测试文档" }],
      ...(explicit ? { desktopOperatorRequest: "操作测试文档" } : {}),
    };
    const runtime = prepareToolRuntime({ options: options as never, signal: new AbortController().signal,
      prepared: { threadId: options.conversationId, runId: options.runId, tools: [tool],
        vendorConfig: {}, runStore: {} } as never, sendBaseEvent: vi.fn() });
    const args = { kind: "observe" };
    expect(await runtime.checkPermission(tool.id, args, undefined, { toolCallId: "call-fixture" })).toBe(admitted);
    await tool.execute(args, { runId: options.runId, caller: "firefly", authorizedToolCall: { toolId: tool.id, args } } as never);
    if (!admitted) expect(execute).not.toHaveBeenCalled();
    else {
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[0].openPrivateObservation).toBeUndefined();
      expect(execute.mock.calls[0]?.[0].lane).toBe(explicit ? "march7" : "firefly");
      expect(Boolean(execute.mock.calls[0]?.[0].independentModel)).toBe(explicit);
    }
  });

  it("routes only the authorized registered structured operation to L1", async () => {
    const route = vi.spyOn(cuaRouting, "adviseCuaRoute");
    try {
      getById.mockImplementation(id => id === testRead.id ? testRead : testWrite);
      const runtime = prepareRuntime();
      const args = { path: "fixture.txt", routeTarget: "builtin_browser" };
      expect(await runtime.checkPermission(testWrite.id, args)).toBe(false);
      expect(runtime.toolContext.revalidateToolPermission!(testWrite.id, args, false)).toBe(false);
      expect(route).not.toHaveBeenCalled();
      expect(await runtime.checkPermission(testRead.id, args)).toBe(true);
      expect(runtime.toolContext.revalidateToolPermission!(testRead.id, args, false)).toBe(true);
      expect(route).toHaveBeenCalledExactlyOnceWith({
        target: "structured", intent: "read",
        capabilities: { structuredApi: true }, authorizations: { structuredApi: true },
      });
    } finally {
      route.mockRestore();
    }
  });

  it.each([
    ["google-genai", "file", "read_file", true],
    ["google-genai", "browser_page", "browser_workspace", true],
    ["openai", "file", "read_file", true],
    ["openai", "browser_page", "browser_workspace", false],
    ["ollama-native", "browser_page", "browser_workspace", true],
  ] as const)("%s continues the original %s observation after routing to %s (authorized=%s)", async (transport, target, selectedTool, authorized) => {
    getCurrentLevel.mockReturnValue("full");
    const screenExecutor = vi.fn(() => { throw new Error("foreground capture must not start"); });
    const foregroundGrant = { mode: "foreground", surface: "display", grantedAt: Date.now(), expiresAt: Date.now() + 60_000 } as const;
    const desktop = createDesktopControlTool(createDesktopControlOwner({
      tryAcquireExclusive: createInteractiveExecutionExclusion().tryAcquire.bind(undefined, "cua"),
      getGrant: () => foregroundGrant,
      getSelectedMode: () => "foreground",
      isGrantCurrent: grant => grant === foregroundGrant,
      grantSignal: () => new AbortController().signal,
      getForegroundDisplay: () => ({ left: 0, top: 0, width: 800, height: 600 }),
      beginForeground: () => ({ acting: vi.fn(), release: vi.fn() }),
      screenExecutor,
      pick: async () => null,
      executor: () => { throw new Error("background capture must not start"); },
    }), () => true);
    const file = { ...testRead, execute: vi.fn(async () => "isolated-document") };
    const browserAction = vi.fn(async () => authorized
      ? { ok: true as const, value: null }
      : { ok: false as const, code: "permission_denied" as const });
    const browser = createBrowserWorkspaceTool(browserAction);
    const tools = [desktop, file, browser];
    getById.mockImplementation(id => tools.find(tool => tool.id === id));
    const options = {
      conversationId: "exact-observation", conversationMode: "work", executionMode: "work", runId: "exact-run",
      settings: {}, messages: [], isDesktopControlCurrent: () => true,
    };
    const runtime = prepareToolRuntime({ options: options as never, signal: new AbortController().signal,
      prepared: { threadId: options.conversationId, runId: options.runId, tools, runStore: {} } as never, sendBaseEvent: vi.fn() });
    // The foreground entry really is admissible before the target is classified.
    expect(await runtime.checkPermission(desktop.id, { kind: "observe" }, undefined, { toolCallId: "admission" })).toBe(true);
    const onToolsPlanned = vi.fn();
    const appendAssistant = vi.fn<TranscriptSink["appendAssistant"]>(async () => "assistant-entry");
    const appendToolResult = vi.fn<TranscriptSink["appendToolResult"]>();
    const transcriptSink: TranscriptSink = {
      appendAssistant, appendToolResult, appendSAssistant: vi.fn(), settleSAssistant: vi.fn(),
      closeInterruption: vi.fn(), checkpoint: vi.fn(),
    };
    const exact = target === "file" ? { path: "/fixture/document.txt" } : { browserId: "selected-page" };
    const args = { kind: "observe", target, ...exact };
    const call = { name: desktop.id, id: "same-target", arguments: JSON.stringify(args) };
    const functionPart = { functionCall: { name: call.name, id: call.id, args }, thoughtSignature: "opaque-fixture" };
    const config: VendorConfig = {
      provider: transport === "google-genai" ? "Gemini（Google）"
        : transport === "ollama-native" ? CUSTOM_ENDPOINT_PROVIDERS.local : "custom",
      explicitTransport: transport, model: "fixture", apiKey: "",
      baseUrl: transport === "google-genai" ? "https://generativelanguage.googleapis.com/v1beta"
        : transport === "ollama-native" ? "http://127.0.0.1:11434" : "https://test.invalid",
    };
    const adapter = getAdapterForConfig(config);
    const first = transport === "google-genai"
      ? adapter.parseResponse({ candidates: [{ index: 0, content: { role: "model", parts: [functionPart] }, finishReason: "STOP" }] }, config)
      : { text: "", toolCalls: [call], finishReason: "tool_calls", raw: {} };
    let continuation: object | undefined;
    stream.mockReset().mockResolvedValueOnce(first).mockImplementationOnce(async ({ request }: { request: ChatRequest }) => {
      const wire = prepareModelCall(adapter, request, config, {
        providerId: adapter.id, transport, model: config.model, framingVersion: "route-fixture",
      });
      continuation = JSON.parse(wire.serializedBody);
      return { text: "complete", toolCalls: [], finishReason: "stop", raw: {} };
    });
    const outcome = await runAgentLoop({
      tools, runId: options.runId, toolContext: runtime.toolContext, routeDesktopObservation: runtime.routeDesktopObservation,
      checkPermission: runtime.checkPermission, onToolsPlanned, signal: runtime.signal, transcriptSink,
      disableExternalDisclosure: true, conversationMode: "work", systemPrompt: "Observe the exact target",
      messages: [{ role: "user", content: "Read the selected target" }],
      vendorConfig: config,
    });
    expect(outcome.finalAnswer).toBe("complete");
    expect(onToolsPlanned).toHaveBeenCalledWith([expect.objectContaining({ toolName: selectedTool, toolCallId: call.id })]);
    expect(appendAssistant.mock.calls[0]?.[0].message.toolCalls).toEqual([call]);
    expect(appendToolResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      assistantEntryId: "assistant-entry", message: expect.objectContaining({ toolCallId: call.id, name: call.name }),
    }));
    expect(screenExecutor).not.toHaveBeenCalled();
    if (target === "file") {
      expect(file.execute).toHaveBeenCalledWith(exact, expect.anything());
      expect(browserAction).not.toHaveBeenCalled();
    } else {
      expect(browserAction).toHaveBeenCalledExactlyOnceWith({ operation: "observe", ...exact }, expect.anything());
      expect(file.execute).not.toHaveBeenCalled();
    }
    const next = (stream.mock.calls[1][0].request as ChatRequest).messages;
    expect(next.find(message => message.toolCalls?.some(toolCall => toolCall.id === call.id))?.toolCalls)
      .toEqual([call]);
    const result = next.find(message => message.role === "tool" && message.toolCallId === call.id);
    expect(result?.name).toBe(call.name);
    expect(JSON.parse(String(result?.content))).toMatchObject({
      tool: selectedTool, outcome: authorized ? "success" : "failure",
    });
    if (transport === "google-genai") {
      expect(continuation).toMatchObject({ contents: expect.arrayContaining([
        { role: "model", parts: [functionPart] },
        { role: "user", parts: [{ functionResponse: { id: call.id, name: call.name,
          response: expect.objectContaining({ tool: selectedTool, outcome: "success" }) } }] },
      ]) });
    } else if (transport === "ollama-native") {
      expect(continuation).toMatchObject({ messages: expect.arrayContaining([
        expect.objectContaining({ role: "assistant", tool_calls: [{ type: "function", function: { index: 0, name: call.name, arguments: args } }] }),
        expect.objectContaining({ role: "tool", tool_name: call.name }),
      ]) });
    } else {
      expect(continuation).toMatchObject({ messages: expect.arrayContaining([
        expect.objectContaining({ role: "assistant", tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }] }),
        expect.objectContaining({ role: "tool", tool_call_id: call.id }),
      ]) });
    }
  });

  it("does not consult desktop registry or accept an approval receipt for a remote run", async () => {
    const options = { conversationMode:"work", permissionMode:"normal", approvals:"refuse", channelToolsOnly:true, allowDelegation:false, messages:[] };
    const runtime = prepareToolRuntime({options:options as never, signal:new AbortController().signal,
      prepared:{threadId:"remote",runId:"remote-run",tools:[{id:"channel_attachment_summary",risk:"fs-read"}]} as never,sendBaseEvent:vi.fn()});
    expect(await runtime.checkPermission("read_file",{})).toBe(false);
    expect(runtime.toolContext.revalidateToolPermission!("read_file",{},true)).toBe(false);
    expect(getById).not.toHaveBeenCalled();
    getCurrentLevel.mockReturnValue("per-action");
    expect(await runtime.checkPermission("channel_attachment_summary",{})).toBe(false);
    expect(runtime.toolContext.revalidateToolPermission!("channel_attachment_summary",{},true)).toBe(false);
    expect(checkPermission).not.toHaveBeenCalled();
  });

  const planCases = (["code", "chat"] as const).flatMap(mode =>
    (["PLAN_DISCUSSING", "PLAN_REVIEW"] as const).flatMap(state =>
      (["normal", "allow_all"] as const).map(permissionMode => ({ mode, state, permissionMode })),
    ),
  );
  it.each(planCases)("blocks shell and writes in $mode $state even with $permissionMode", async ({ mode, state, permissionMode }) => {
    enterPlanDiscussing("plan-runtime");
    if (state === "PLAN_REVIEW") {
      markPlanWritten("plan-runtime");
      expect(moveToReview("plan-runtime")).toBe(true);
    }
    getCurrentLevel.mockReturnValue("full");
    const runtime = prepareRuntime(mode, permissionMode);
    getById.mockImplementation((id: string) => ({ id, name: id, description: "fixture",
      risk: id === "run_shell" ? "shell" : "fs-write" }));
    expect(await runtime.checkPermission("run_shell", { command: "echo changed > synthetic.txt" })).toBe(false);
    expect(await runtime.checkPermission("write_file", { path: "synthetic.txt", content: "changed" })).toBe(false);
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it("applies live plan restrictions when planning starts after runtime preparation", async () => {
    getCurrentLevel.mockReturnValue("full");
    const runtime = prepareRuntime("code", "allow_all");
    getById.mockReturnValue({ id: "run_shell", risk: "shell" });
    expect(await runtime.checkPermission("run_shell", {})).toBe(true);
    enterPlanDiscussing("plan-runtime");
    expect(await runtime.checkPermission("run_shell", {})).toBe(false);
  });

  it("honors an existing parent plan state even when a child runtime reports Work mode", async () => {
    enterPlanDiscussing("plan-runtime");
    const runtime = prepareRuntime("work", "allow_all");
    getById.mockReturnValue({ id: "run_shell", risk: "shell" });
    expect(await runtime.checkPermission("run_shell", {})).toBe(false);
  });

  it("keeps dedicated reads subject to the current permission decision during planning", async () => {
    enterPlanDiscussing("plan-runtime");
    const runtime = prepareRuntime();
    getById.mockReturnValue({ id: "read_file", risk: "fs-read", name: "Read", description: "fixture" });
    expect(await runtime.checkPermission("read_file", {})).toBe(true);
    checkPermission.mockResolvedValueOnce({ allowed: false });
    expect(await runtime.checkPermission("read_file", {})).toBe(false);
  });

  it("allows approved execution under an explicitly full session", async () => {
    enterPlanDiscussing("plan-runtime");
    markPlanWritten("plan-runtime");
    expect(moveToReview("plan-runtime")).toBe(true);
    expect(approveFixturePlan("plan-runtime")).toBe(true);
    getCurrentLevel.mockReturnValue("full");
    const runtime = prepareRuntime("code", "allow_all");
    getById.mockReturnValue({ id: "run_shell", risk: "shell" });
    expect(await runtime.checkPermission("run_shell", { command: "synthetic-write" })).toBe(true);
  });

  it("snapshots one trusted file-access level for the session and its child executor", () => {
    getCurrentLevel.mockReturnValue("read-only");
    const runtime = prepareRuntime();
    expect(runtime.toolContext).toHaveProperty("fileAccessLevel", "read-only");
    expect(createAgentExecutor).toHaveBeenLastCalledWith(expect.objectContaining({
      parent: expect.objectContaining({ fileAccessLevel: "read-only" }),
    }));
    expect(getCurrentLevel).toHaveBeenCalledTimes(1);
  });

  it("rejects a supplied partner label on the unbound main permission path", async () => {
    getCurrentLevel.mockReturnValue("per-action");
    const runtime = prepareRuntime();
    getById.mockReturnValue({ id: "write_file", risk: "fs-write", name: "Write", description: "fixture" });

    expect(await runtime.checkPermission("write_file", {}, undefined, { toolCallId: "call-1", agentId: "reviewer", childRunId: "child-1" })).toBe(false);
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it("passes the session snapshot into normal permission checks after global permission changes", async () => {
    getCurrentLevel.mockReturnValue("per-action");
    const runtime = prepareRuntime();
    getCurrentLevel.mockReturnValue("full");
    getById.mockReturnValue({ id: "write_file", risk: "fs-write", name: "Write", description: "fixture" });
    expect(await runtime.checkPermission("write_file", {})).toBe(true);
    expect(checkPermission).toHaveBeenCalledWith(expect.objectContaining({ level: "per-action" }));
  });

  it("does not widen a read-only session when the global level later becomes full", async () => {
    getCurrentLevel.mockReturnValue("read-only");
    const runtime = prepareRuntime();
    getCurrentLevel.mockReturnValue("full");
    getById.mockReturnValue({ id: "write_file", risk: "fs-write", name: "Write", description: "fixture" });
    expect(await runtime.checkPermission("write_file", {})).toBe(false);
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it("keeps the original parent prompt on reads while a live read-only child cannot write or grant access to other tools", async () => {
    getCurrentLevel.mockReturnValue("per-action");
    const options = {conversationId:"side-actual",conversationMode:"work",permissionMode:"normal",messages:[{role:"user",content:"Read note"}],
      workspaceAuthority:{binding:{bindingId:"A",workspaceRoot:"A",displayName:"A",boundAt:1},directoryCurrent:()=>true,observedDirectoryKey:()=>true},
      isDesktopApprovalCurrent:()=>true,settings:{}};
    const runtime=prepareToolRuntime({options:options as never,prepared:{threadId:options.conversationId,runId:"run-A",systemPrompt:"",vendorConfig:{},tools:[testRead,testWrite],runStore:{}} as never,signal:new AbortController().signal,sendBaseEvent:vi.fn()});
    const child=createAgentExecutor.mock.calls[0][0].parent.liveChild!;
    getCurrentLevel.mockReturnValue("full");
    expect(await child.check("read-only","read_file",{})).toBe(true);
    expect(checkPermission).toHaveBeenCalledWith(expect.objectContaining({level:"per-action"}));
    expect(await child.check("read-only","write_file",{})).toBe(false);
    expect(await child.check("read-only","write_file",{path:"B"})).toBe(false);
    expect(checkPermission).toHaveBeenCalledTimes(1);
    expect(runtime.toolContext.fileAccessLevel).toBe("per-action");
  });

  it("uses one signal for context, permission, and task execution", async () => {
    const controller = new AbortController();
    const clarify = vi.fn(async () => ({ answers: [] }));
    const options = { conversationId: "thread-1", conversationMode: "work",
      settings: { provider: "test", baseUrl: "", model: "model", apiKey: "" },
      messages: [{ role: "user", content: "读文件" }], requestUserClarification: clarify, permissionMode: "prompt" };
    const prepared = { threadId: options.conversationId, runId: "run-1", systemPrompt: "system",
      vendorConfig: {}, tools: [testRead, testWrite], runStore: {} };
    const runtime = prepareToolRuntime({ options: options as never, prepared: prepared as never,
      signal: controller.signal, sendBaseEvent: vi.fn() });

    expect(runtime.toolContext.signal).toBe(runtime.signal);
    expect(runtime.signal).not.toBe(controller.signal);
    await runtime.checkPermission("read_file", { path: "x" });
    expect(checkPermission).toHaveBeenCalledWith(expect.objectContaining({
      runId: "run-1",
      signal: runtime.signal,
    }));
    expect(runtime.agentExecutor).toBeDefined();
    expect(runtime).not.toHaveProperty("taskExecutor");
    expect(createAgentExecutor).toHaveBeenCalledWith(expect.objectContaining({
      parent: expect.objectContaining({ signal: runtime.signal }),
    }));
    const ids = createAgentExecutor.mock.calls[0][0].profiles.map(profile => profile.id);
    expect(ids).toEqual(["research", "knowledge", "documents-data", "strategy-planning", "coordination-debug",
      "implementation", "architecture", "tooling-skills", "ops-release"]);
    expect(runtime.delegationRouting?.capabilities.flatMap(c => c.partners?.map(p => p.id) ?? [])).toEqual(ids);
    expect(runtime.delegationRouting?.capabilities.map(capability => capability.id)).toEqual(["researcher", "coder"]);
    controller.abort();
    expect(runtime.signal.aborted).toBe(true);
  });
});

it("uses the canonical Main registry and injects the same coordinator into the child parent contract", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "firefly-runtime-coordinator-"));
  try {
    const prepare = (resolvedWorkspaceRoot: string, runId: string) => prepareToolRuntime({
      options: { conversationId: "synthetic-main", conversationMode: "work", resolvedWorkspaceRoot,
        settings: {}, messages: [] } as never,
      signal: new AbortController().signal,
      prepared: { threadId: "synthetic-main", runId, systemPrompt: "synthetic", vendorConfig: {}, tools: [testRead], runStore: {} } as never,
      sendBaseEvent: vi.fn(),
    });
    const first = prepare(root, "main-a");
    const second = prepare(join(root, "."), "main-b");
    expect(second.toolContext.execution?.coordinator).toBe(first.toolContext.execution?.coordinator);
    expect(first.toolContext.execution?.scope).toMatchObject({ parentRunId: "main-a", childRunId: "main-a", agentId: "main" });
    expect(createAgentExecutor).toHaveBeenLastCalledWith(expect.objectContaining({ parent: expect.objectContaining({
      executionCoordinator: first.toolContext.execution?.coordinator,
      revalidateToolPermission: second.toolContext.revalidateToolPermission,
    }) }));
    expect(prepareRuntime("chat").agentExecutor).toBeUndefined();
    createAgentExecutor.mockClear();
    const noPartners = prepareToolRuntime({
      options: { conversationId: "synthetic-plugin", conversationMode: "work", allowDelegation: false,
        settings: { provider: "synthetic", baseUrl: "", model: "model", apiKey: "" }, messages: [] } as never,
      signal: new AbortController().signal,
      prepared: { threadId: "synthetic-plugin", runId: "plugin-run", systemPrompt: "system", vendorConfig: {}, tools: [], runStore: {} } as never,
      sendBaseEvent: vi.fn(),
    });
    expect(noPartners.agentExecutor).toBeUndefined();
    expect(createAgentExecutor).not.toHaveBeenCalled();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("Main owner quiescence stops only its composite and external cancellation still propagates", () => {
  const external = new AbortController();
  const prepare = (runId: string) => prepareToolRuntime({
    options: { conversationMode: "work", messages: [], settings: {} } as never,
    signal: external.signal,
    prepared: { threadId: "synthetic-owner", runId, systemPrompt: "synthetic", vendorConfig: {}, tools: [], runStore: {} } as never,
    sendBaseEvent: vi.fn(),
  });
  const first = prepare("main-one");
  const second = prepare("main-two");
  first.quiesceExecution();
  expect(first.signal.aborted).toBe(true);
  expect(first.toolContext.signal).toBe(first.signal);
  expect(second.signal.aborted).toBe(false);
  expect(external.signal.aborted).toBe(false);
  external.abort();
  expect(second.signal.aborted).toBe(true);
});

describe("approval requests carry the run id (ChatPage G2)", () => {
  beforeEach(() => {
    resetPlanSessionsForTest();
    getCurrentLevel.mockReset().mockReturnValue("per-action");
    checkPermission.mockReset().mockResolvedValue({ allowed: true });
    getById.mockReset();
  });

  it.each(["", undefined])("rejects an approval with missing run id %s before any request or tool execution", async runId => {
    const { dispatchToolCall } = await import("../../loop/tool-dispatcher");
    const execute = vi.fn(async () => "written");
    const tool = { id: "g2_write", name: "Write", description: "fixture", risk: "fs-write" as const,
      enabled: true, inputSchema: { type: "object" as const, properties: {} }, execute };
    getById.mockReturnValue(tool);
    // 故意违反 prepared run 的契约（正常入口会先拒绝），只为验证这道防御边界。
    const runtime = prepareRuntime("code", "normal", { runId });
    const result = await dispatchToolCall({ id: "g2-call", name: tool.id, arguments: "{}" }, {
      tools: [tool], state: { todoItems: [], uncertainEffects: [] },
      toolContext: runtime.toolContext, checkPermission: runtime.checkPermission,
    });
    expect(result).toEqual({ outcome: "failure", category: "permission_denied", tool: "g2_write",
      message: '工具 "g2_write" 被权限系统拒绝' });
    expect(checkPermission).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { name: "allow_all", permissionMode: "allow_all", level: "per-action", plan: false, risk: "fs-write", allowed: true, checks: 0 },
    { name: "plan read-only", permissionMode: "allow_all", level: "full", plan: true, risk: "fs-write", allowed: false, checks: 0 },
    { name: "level deny", permissionMode: "normal", level: "read-only", plan: false, risk: "fs-write", allowed: false, checks: 0 },
    { name: "policy allow", permissionMode: "normal", level: "full", plan: false, risk: "fs-write", allowed: true, checks: 1 },
  ] as const)("preserves $name with an empty run id", async ({ permissionMode, level, plan, risk, allowed, checks }) => {
    getCurrentLevel.mockReturnValue(level);
    getById.mockReturnValue({ id: "g2_write", name: "Write", description: "fixture", risk });
    if (plan) enterPlanDiscussing("plan-runtime");
    const runtime = prepareRuntime("code", permissionMode, { runId: "" });
    expect(await runtime.checkPermission("g2_write", {})).toBe(allowed);
    expect(checkPermission).toHaveBeenCalledTimes(checks);
  });

  it("rejects a missing run id when the global level changes from allow to ask", async () => {
    getCurrentLevel.mockReturnValue("full");
    getById.mockReturnValue({ id: "g2_write", name: "Write", description: "fixture", risk: "fs-write" });
    const runtime = prepareRuntime("code", "normal", { runId: "" });
    getCurrentLevel.mockReturnValue("per-action");
    expect(await runtime.checkPermission("g2_write", {})).toBe(false);
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it("calls tool.describeApproval when prompting and passes summary/target into approvalTarget", async () => {
    getCurrentLevel.mockReturnValue("per-action");
    const describeApproval = vi.fn(async () => ({ summary: "Sync repository", target: "origin/main" }));
    getById.mockReturnValue({
      id: "demo_sync",
      name: "Sync",
      description: "Sync",
      risk: "fs-write",
      risks: ["fs-write"],
      pluginMeta: { pluginId: "demo", pluginName: "Demo", toolName: "sync" },
      describeApproval,
    });
    const runtime = prepareRuntime("code", "normal", { runId: "run-describe" });
    expect(await runtime.checkPermission("demo_sync", { branch: "main" })).toBe(true);
    expect(describeApproval).toHaveBeenCalledWith({ branch: "main" }, expect.any(AbortSignal));
    expect(checkPermission).toHaveBeenCalledWith(expect.objectContaining({
      approvalTarget: "Sync repository — origin/main",
      isPlugin: true,
      declaredBy: "Demo",
    }));
  });

  it("falls back to default approval copy when describeApproval returns null, throws, or times out", async () => {
    vi.useFakeTimers();
    try {
      getCurrentLevel.mockReturnValue("per-action");
      const describeApproval = vi.fn()
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("boom"))
        .mockImplementationOnce(() => new Promise(() => {}));
      getById.mockReturnValue({
        id: "demo_sync",
        name: "Sync",
        description: "Sync",
        risk: "fs-write",
        risks: ["fs-write"],
        pluginMeta: { pluginId: "demo", pluginName: "Demo", toolName: "sync" },
        describeApproval,
      });
      const runtime = prepareRuntime("code", "normal", { runId: "run-describe" });

      await runtime.checkPermission("demo_sync", {});
      expect(checkPermission.mock.calls.at(-1)?.[0]).not.toHaveProperty("approvalTarget");

      await runtime.checkPermission("demo_sync", {});
      expect(checkPermission.mock.calls.at(-1)?.[0]).not.toHaveProperty("approvalTarget");

      const pending = runtime.checkPermission("demo_sync", {});
      await vi.advanceTimersByTimeAsync(1_050);
      await pending;
      expect(checkPermission.mock.calls.at(-1)?.[0]).not.toHaveProperty("approvalTarget");
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips describeApproval when policy does not prompt", async () => {
    getCurrentLevel.mockReturnValue("full");
    const describeApproval = vi.fn(async () => ({ summary: "Should not run" }));
    getById.mockReturnValue({
      id: "demo_net",
      name: "Net",
      description: "Net",
      risk: "network",
      risks: ["network"],
      pluginMeta: { pluginId: "demo", pluginName: "Demo", toolName: "net" },
      describeApproval,
    });
    const runtime = prepareRuntime("code", "normal", { runId: "run-allow" });
    await runtime.checkPermission("demo_net", {});
    expect(describeApproval).not.toHaveBeenCalled();
  });

  it("enforces strict workspaceAutoPermit: only permit tools, zero approval prompts, preserves hard denials and live revocation", async () => {
    let grantActive = true;
    getCurrentLevel.mockReturnValue("per-action");
    const reviewedTools = [
      { id: "read_file", name: "Read", description: "read", enabled: true, risk: "fs-read" as const, inputSchema: { type: "object", properties: {} }, execute: vi.fn() },
      { id: "write_file", name: "Write", description: "write", enabled: true, risk: "fs-write" as const, inputSchema: { type: "object", properties: {} }, execute: vi.fn() },
      { id: "apply_patch", name: "Patch", description: "patch", enabled: true, risk: "fs-write" as const, inputSchema: { type: "object", properties: {} }, execute: vi.fn() },
    ];
    getById.mockReturnValue({ id: "run_shell", name: "Shell", description: "shell", risk: "shell" });

    const runtime = prepareToolRuntime({
      options: {
        conversationId: "strict-runtime",
        conversationMode: "work",
        permissionMode: "normal",
        approvals: "refuse",
        interactiveTools: false,
        allowDelegation: false,
        resolvedWorkspaceRoot: "C:\\workspace",
        workspaceAutoPermit: {
          taskId: "wa-1",
          runId: "run-strict-1",
          grantId: "grant-1",
          grantGeneration: 1,
          workspaceCanonicalPath: "C:\\workspace",
          workspaceRootIdentity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) },
          policyVersion: "workspace-auto-v1",
          tools: reviewedTools,
          isGrantActive: () => grantActive,
        },
        settings: { provider: "synthetic", baseUrl: "", model: "model", apiKey: "" },
        messages: [{ role: "user", content: "Run strict task" }],
      } as never,
      signal: new AbortController().signal,
      prepared: {
        threadId: "strict-runtime",
        runId: "run-strict-1",
        systemPrompt: "system",
        vendorConfig: {},
        tools: reviewedTools,
        runStore: {},
      } as never,
      sendBaseEvent: vi.fn(),
    });

    // No delegation, strict policy attached, zero approval prompts.
    expect(runtime.agentExecutor).toBeUndefined();
    expect(runtime.agentDefinitions).toEqual([]);
    expect(runtime.toolContext.strictWorkspacePolicy).toMatchObject({
      taskId: "wa-1",
      runId: "run-strict-1",
      rootPath: "C:\\workspace",
      allowReplay: false,
    });
    expect(runtime.toolContext.permissionMode).toBe("normal");

    // Reviewed tools allowed without prompting; unauthorized registry tool refused with zero prompt.
    expect(await runtime.checkPermission("read_file", { path: "C:\\workspace\\a.txt" })).toBe(true);
    expect(await runtime.checkPermission("write_file", { path: "C:\\workspace\\a.txt", content: "hi" })).toBe(true);
    expect(await runtime.checkPermission("apply_patch", { patch: "..." })).toBe(true);
    expect(await runtime.checkPermission("run_shell", { command: "echo hi" })).toBe(false);
    expect(checkPermission).not.toHaveBeenCalled();

    // Live read-only hard denial blocks writes while keeping reads allowed.
    getCurrentLevel.mockReturnValue("read-only");
    expect(await runtime.checkPermission("write_file", {})).toBe(false);
    expect(runtime.toolContext.revalidateToolPermission?.("write_file", {}, false)).toBe(false);
    expect(await runtime.checkPermission("read_file", {})).toBe(true);
    getCurrentLevel.mockReturnValue("per-action");

    // Plan-mode hard denial blocks writes.
    enterPlanDiscussing("strict-runtime");
    expect(await runtime.checkPermission("apply_patch", {})).toBe(false);
    expect(runtime.toolContext.revalidateToolPermission?.("apply_patch", {}, false)).toBe(false);
    resetPlanSessionsForTest();

    // Grant revocation immediately denies all tools.
    grantActive = false;
    expect(await runtime.checkPermission("read_file", {})).toBe(false);
    expect(runtime.toolContext.revalidateToolPermission?.("read_file", {}, false)).toBe(false);
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it("never auto-approves computer_use under allow_all or full mode, and refuses without runId", async () => {
    getCurrentLevel.mockReturnValue("full");
    getById.mockReturnValue({
      id: "computer_use",
      name: "电脑操作",
      description: "desktop control",
      risk: "input-control",
    });

    const runtime = prepareRuntime("work", "allow_all");
    checkPermission.mockResolvedValueOnce({ allowed: false });
    expect(await runtime.checkPermission("computer_use", { targetApp: "Notepad" })).toBe(false);
    expect(checkPermission).toHaveBeenCalledTimes(1);
    expect(runtime.toolContext.revalidateToolPermission?.("computer_use", {}, false)).toBe(false);

    const headless = prepareRuntime("work", "allow_all", { runId: undefined });
    expect(await headless.checkPermission("computer_use", { targetApp: "Notepad" })).toBe(false);
    expect(checkPermission).toHaveBeenCalledTimes(1);
  });
});

it("actual runtime permission callbacks retain the same search arguments when only the original attachment is withdrawn",async()=>{
  const fs=await import("node:fs"),os=await import("node:os"),path=await import("node:path");
  const {fixtureWorkspace,fixtureAttachments}=await import("../../../features/sessions/retrieval-fixture-grants.test-support");
  const {createRunLocalRetrieval}=await import("../run-local-retrieval");
  const {searchTargets,authorizedSearch}=await import("../../tools/authorized-text-search");
  const {dispatchToolCall}=await import("../../loop/tool-dispatcher"),{ExecutionLedger}=await import("../../loop/execution-ledger");
  const {createHash}=await import("node:crypto");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"runtime-retrieval-view-"));
  try{
    const attachment=path.join(root,"selected.md"),sibling=path.join(root,"sibling.md"),body="amber selected\nprivate second line";
    fs.writeFileSync(attachment,body);fs.writeFileSync(sibling,"amber sibling");
    const selected={kind:"document" as const,filePath:attachment,name:"selected.md",readScope:{path:attachment,name:"selected.md",endLine:1,totalLines:2,partialAccepted:true,sha256:createHash("sha256").update(body).digest("hex")}},session="runtime-retrieval-view",runId="runtime-retrieval-run";
    let docs=[selected];
    const workspace=fixtureWorkspace(session,"work",root),lease=createRunLocalRetrieval({session,mode:"work",workspaceAuthority:workspace,attachmentGrant:fixtureAttachments(session,()=>docs),currentMode:()=>"work",available:id=>id==="search_text"});
    const seen:Array<{args:object;owner:unknown}>=[],executed:Array<{args:object;owner:unknown}>=[];
    const def={id:"search_text",name:"Search",description:"Synthetic public file search",enabled:true,risk:"safe" as const,effectKind:"read" as const,needsContext:true,inputSchema:{type:"object",properties:{query:{type:"string"},paths:{type:"array",items:{type:"string"}}},required:["query"]},
      fileTargets(args:Record<string,unknown>,ctx?:import("../../../tooling/registry/tool-context").ToolContext){seen.push({args,owner:ctx?.localRetrieval});return searchTargets("search_text",args,ctx);},
      async execute(args:Record<string,unknown>,ctx?:import("../../../tooling/registry/tool-context").ToolContext){executed.push({args,owner:ctx?.localRetrieval});return authorizedSearch("search_text",args,ctx,{native:"off"});}
    };
    getById.mockReset().mockReturnValue(def);getCurrentLevel.mockReset().mockReturnValue("read-only");checkPermission.mockReset().mockResolvedValue({allowed:true});
    const runtime=prepareToolRuntime({options:{conversationId:session,conversationMode:"work",executionMode:"work",runId,settings:{},messages:[{role:"user",content:"search amber"}],permissionMode:"normal",allowDelegation:false,resolvedWorkspaceRoot:root,localRetrieval:lease,workspaceAuthority:workspace} as never,
      prepared:{threadId:session,runId,systemPrompt:"test",vendorConfig:{},tools:[def],runStore:{}} as never,signal:new AbortController().signal,sendBaseEvent:vi.fn()});
    const context={tools:[def],toolContext:runtime.toolContext,checkPermission:runtime.checkPermission,executionLedger:new ExecutionLedger(),state:{uncertainEffects:[],todoItems:[]}};
    const request={id:"first-mixed",name:"search_text",arguments:'{"query":"amber"}'};
    const first=await dispatchToolCall(request,context);
    expect(first.outcome,first.message).toBe("success");
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(new Set(seen.map(x=>x.args)).size).toBe(1);expect(executed).toHaveLength(1);expect(executed[0].args).toBe(seen[0].args);
    expect(seen.every(x=>x.owner===lease)).toBe(true);
    docs=[];expect(()=>lease.listDocuments("search_text")).toThrow("MEMORY_ATTACHMENT_DENIED");
    expect(first.retrievalCurrent?.()).toBe(false);seen.length=0;executed.length=0;
    const replay=await dispatchToolCall(request,context);expect(replay.outcome).not.toBe("success");expect(executed).toHaveLength(0);
    seen.length=0;
    const next=await dispatchToolCall({...request,id:"fresh-ordinary"},context);
    expect(next.outcome,next.message).toBe("success");
    expect(JSON.parse(next.output!).matches.map((m:{path:string})=>m.path)).toEqual(["sibling.md"]);
    expect(seen.length).toBeGreaterThanOrEqual(4);expect(new Set(seen.map(x=>x.args)).size).toBe(1);expect(executed).toHaveLength(1);expect(executed[0].args).toBe(seen[0].args);
    expect(seen.every(x=>x.owner===lease)).toBe(true);expect(executed[0].owner).not.toBe(lease);
    expect(()=>lease.listDocuments("search_text")).toThrow("MEMORY_ATTACHMENT_DENIED");
    const explicit=await dispatchToolCall({...request,id:"withdrawn-exact",arguments:JSON.stringify({query:"amber",paths:[attachment]})},context);
    expect(explicit).toMatchObject({outcome:"not_executed",category:"permission_denied",rawResult:{errorCode:"MEMORY_ATTACHMENT_DENIED",toolExecuted:false}});
    docs=[selected];const after=await dispatchToolCall({...request,id:"same-run-regrant"},context);
    expect(after.outcome,after.message).toBe("success");expect(JSON.parse(after.output!).matches.map((m:{path:string})=>m.path)).toEqual(["sibling.md"]);
    runtime.quiesceExecution();
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
