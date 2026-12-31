import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ChatRequest, ChatResponse, ToolCall } from "../../model/providers/types";
import { ContextError } from "../../model/context/context-contracts";
import { currentTaskModelBudget } from "../../model/context/task-model-budget";
import { getAdapterForConfig } from "../../model/providers";
import type { RunModelSettings } from "../loop/run-ports";
import type { RunAdjustmentPoll } from "../loop/types";

const fixture = vi.hoisted(() => ({
  appData: "", requests: [] as ChatRequest[], replies: [] as ((request: ChatRequest) => ChatResponse)[],
  permission: vi.fn(), level: "per-action",
  respond: undefined as ((request: ChatRequest, signal?: AbortSignal) => Promise<ChatResponse> | ChatResponse) | undefined,
}));
vi.mock("electron", () => ({ app: { getPath: () => fixture.appData } }));
vi.mock("../../platform/permission/permission", async actual => ({
  ...await actual<typeof import("../../platform/permission/permission")>(),
  getCurrentLevel: () => fixture.level, checkPermission: fixture.permission,
}));
vi.mock("../../model/providers", async actual => ({
  ...await actual<typeof import("../../model/providers")>(),
  streamChatWithSdk: async ({ request, signal }: { request: ChatRequest; signal?: AbortSignal }) => {
    fixture.requests.push(structuredClone(request));
    if (fixture.respond) return fixture.respond(request, signal);
    const next = fixture.replies.shift();
    if (!next) throw new Error("unexpected offline model invocation");
    return next(request);
  },
}));
vi.mock("../../base/storage/token-usage-store", () => ({
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordRequest: vi.fn(), recordUsage: vi.fn(),
}));

import { runAgentLoopWithAdapter } from "./agent-loop-adapter";
import { buildAgentRunOptions } from "./build-options";
import { normalizeChatMessages } from "../../model/text/chat-api-utils";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { loadModelSettings, resolveModelSettingsProfile, saveModelSettings } from "../../model/config/model-settings";
import { createInternalTranscriptMessage } from "../../model/prompt/internal-transcript";
import { getTaskSessionStore } from "../tasks/task-session-store";
import { getAgentRunStore } from "../loop/run-store";
import { SPECIALIST_AGENTS } from "../../../shared/specialist-agents";
import { enterPlanDiscussing, getPlanPath, hasPlanWrittenThisRun, markPlanWritten, moveToReview } from "../tools/plan-mode";
import { approveFixturePlan } from "../tools/plan-mode.test-support";
import { fixtureWorkspace } from "../../features/sessions/retrieval-fixture-grants.test-support";

const MODEL = { id: "offline-p21", model: "fixture-chat", provider: "OpenRouter",
  baseUrl: "http://127.0.0.1:9/v1", apiKey: "", explicitTransport: "openai" as const, contextWindowTokens: 128_000 };
const TASK = "Change retryLimit in settings.mjs from 2 to 3.";
const DONE = "Updated the retry limit.";
const ORIGINAL = "export const retryLimit = 2;\n";
const CHANGED = "export const retryLimit = 3;\n";

function declaration(id: string, name: string, args: object): ToolCall { return { id, name, arguments: JSON.stringify(args) }; }
function tools(...calls: ToolCall[]): (request: ChatRequest) => ChatResponse {
  return () => ({ text: "", toolCalls: calls, finishReason: "tool_calls", raw: {} });
}
function answer(text = DONE): ChatResponse { return { text, toolCalls: [], finishReason: "stop", raw: {} }; }
function delegate(request: ChatRequest) { return request.tools?.find(tool => tool.name === "delegate_agent"); }

let isolation: string, workspace: string, setting: string, sibling: string, sequence = 0;
beforeAll(async () => {
  isolation = fs.mkdtempSync(path.join(os.tmpdir(), "p21-capability-test-"));
  await import("../tools/fs-tools");
  (await import("../tools/apply-patch-tools")).registerApplyPatchTool();
});
afterAll(() => fs.rmSync(isolation, { recursive: true, force: true }));

beforeEach(() => {
  const local = path.join(isolation, String(++sequence));
  fixture.appData = path.join(local, "userdata");
  workspace = path.join(local, "workspace");
  fs.mkdirSync(fixture.appData, { recursive: true });
  fs.mkdirSync(workspace);
  setting = path.join(workspace, "settings.mjs");
  sibling = path.join(workspace, "defaults.mjs");
  fs.writeFileSync(setting, ORIGINAL);
  fs.writeFileSync(sibling, "export const version = 1;\n");
  fixture.requests.length = 0;
  fixture.replies.length = 0;
  fixture.respond = undefined;
  fixture.level = "per-action";
  fixture.permission.mockReset();
  fixture.permission.mockResolvedValue({ allowed: true });
  saveModelSettings({ modelProfiles: [MODEL], defaultModelProfileId: MODEL.id });
});

function run(mode: "chat" | "work" | "code", options: {
  instruction?: string; maxToolRounds?: number; constrained?: boolean; runId?: string; harnessTier?: "frontier" | "standard"; resumeFromRunId?: string;
  pluginPartners?: boolean;
  maxParallelToolCalls?: number;
  signal?: AbortSignal;
  pollRunAdjustments?: () => Promise<RunAdjustmentPoll> | undefined;
} = {}) {
  const settings = { ...MODEL, ...options.harnessTier && { harnessTier: options.harnessTier } } satisfies RunModelSettings & { harnessTier?: "frontier" | "standard" };
  return runAgentLoopWithAdapter({
    runId: options.runId ?? ("p21-run-" + sequence), conversationId: "p21-conversation-" + sequence, resolvedWorkspaceRoot: workspace,
    conversationMode: mode, executionMode: mode === "chat" ? "chat" : "work",
    permissionMode: "normal", interactiveTools: false, settings, timeoutMs: 3_000,
    ...(options.pluginPartners !== undefined ? { usagePluginId: "dev.fixture.calendar", allowDelegation: options.pluginPartners,
      approvals: "refuse" as const } : {}),
    ...(options.resumeFromRunId ? { resumeFromRunId: options.resumeFromRunId } : {}),
    tools: [toolRegistry.getById("read_file")!, toolRegistry.getById("write_file")!, toolRegistry.getById("apply_patch")!],
    messages: [{ role: "user", content: options.instruction ?? TASK }], toolSystemContent: "", soulSystemBaseContent: "Offline Firefly.",
    ...(options.maxToolRounds !== undefined ? { maxToolRounds: options.maxToolRounds } : {}),
    ...(options.maxParallelToolCalls !== undefined ? { maxParallelToolCalls: options.maxParallelToolCalls } : {}),
    ...(options.pollRunAdjustments ? { pollRunAdjustments: options.pollRunAdjustments } : {}),
    ...(options.constrained ? { memoryRun: {
      bindSink: sink => sink,
      close: async () => undefined,
      call: async ({request}) => {
        // Fixture models the already-owned memory budget gate refusing the next call.
        if (request.messages.some(m => m.role === "tool")) throw new ContextError("MEMORY_CONTEXT_BUDGET_EXCEEDED");
        fixture.requests.push(structuredClone(request));
        return fixture.replies.shift()!(request);
      },
    } } : {}),
  }, options.signal ?? new AbortController().signal, vi.fn());
}

function sessions() { return getTaskSessionStore(fixture.appData).listForParent("p21-conversation-" + sequence); }

it.each([
  ["work", TASK + " Do not modify any other file."],
  ["code", "只改 settings.mjs：把 retryLimit 从 2 改成 3"],
] as const)("%s handles a clear single-file edit directly across its ordinary rounds", async (mode, instruction) => {
  fixture.replies.push(tools(declaration("first-read", "read_file", { path: setting })),
    tools(declaration("first-write", "write_file", { path: setting, content: CHANGED })), () => answer());
  const result = await run(mode, { instruction });
  expect(result.terminal?.status).toBe("success");
  expect(fs.readFileSync(setting, "utf8")).toBe(CHANGED);
  expect(fixture.requests.map(request => Boolean(delegate(request)))).toEqual([false, false, false]);
  expect(sessions()).toEqual([]);
  expect(fixture.permission).toHaveBeenCalledWith(expect.objectContaining({ toolId: "write_file", args: { path: setting, content: CHANGED } }));
});

it("does not change Chat or create a child for it", async () => {
  fixture.replies.push(() => answer());
  expect((await run("chat")).terminal?.status).toBe("success");
  expect(fixture.requests).toHaveLength(1);
  expect(delegate(fixture.requests[0])).toBeUndefined();
  expect(sessions()).toEqual([]);
});

it("keeps progress and existing approval on scope expansion, but cannot execute a delegation invented in that same round", async () => {
  fixture.permission.mockImplementation(async ({ args, toolId }) => ({ allowed: !(toolId === "write_file" && args.path === sibling) }));
  fixture.replies.push(tools(declaration("already-written", "write_file", { path: setting, content: CHANGED })),
    tools(declaration("ask-for-second", "write_file", { path: sibling, content: "Unexpected change.\n" }),
      declaration("not-advertised", "delegate_agent", { capability: "coder", objective: "Change defaults", done_when: "defaults is changed" })),
    () => answer());
  const result = await run("code");
  expect(result.terminal?.status).toBe("success");
  expect(fixture.requests.map(request => Boolean(delegate(request)))).toEqual([false, false, true]);
  const final = JSON.stringify(fixture.requests.at(-1)?.messages);
  expect(final).toContain("already-written");
  expect(final).toContain("ask-for-second");
  expect(final).toContain("permission_denied");
  expect(fixture.permission).toHaveBeenCalledWith(expect.objectContaining({ toolId: "write_file", args: { path: sibling, content: "Unexpected change.\n" } }));
  expect(fs.readFileSync(setting, "utf8")).toBe(CHANGED);
  expect(fs.readFileSync(sibling, "utf8")).toBe("export const version = 1;\n");
  expect(sessions()).toEqual([]);
  expect(getAgentRunStore(fixture.appData).get("p21-run-" + sequence)?.status).toBe("completed");
});

it("honors the original turn cap when a second path is found", async () => {
  fixture.replies.push(tools(declaration("read-sibling", "read_file", { path: sibling })));
  const result = await run("work", { maxToolRounds: 1 });
  expect(result.terminal?.reason).toBe("max_rounds");
  expect(fixture.requests.map(request => Boolean(delegate(request)))).toEqual([false]);
  expect(sessions()).toEqual([]);
});

it("cannot use escalation to skip the already-owned memory context budget", async () => {
  fixture.replies.push(tools(declaration("read-sibling", "read_file", { path: sibling })));
  const result = await run("code", { constrained: true });
  expect(result.terminal?.status).toBe("runtime_error");
  expect(result.reply).toContain("MEMORY_CONTEXT_BUDGET_EXCEEDED");
  expect(fixture.requests.map(request => Boolean(delegate(request)))).toEqual([false]);
  expect(sessions()).toEqual([]);
});

it("shows capabilities rather than cosmetic identities; research cannot write and old persona IDs cannot launch a worker", async () => {
  fixture.replies.push((request) => {
    expect(delegate(request)?.parameters?.properties?.capability).toMatchObject({ enum: ["researcher", "coder"] });
    expect(delegate(request)?.description).not.toContain("星期日");
    return tools(declaration("unknown-role", "delegate_agent", { agent_id: "security-governance", prompt: "Write defaults.mjs" }),
      declaration("no-completion", "delegate_agent", { capability: "coder", objective: "Change defaults.mjs" }),
      declaration("research-role", "delegate_agent", { capability: "researcher", objective: "Check current limit.", done_when: "Report the current number." }))(request);
  }, request => {
    expect(request.tools?.some(tool => tool.name === "read_file")).toBe(true);
    expect(request.tools?.some(tool => tool.name === "write_file")).toBe(false);
    return tools(declaration("forbidden", "write_file", { path: setting, content: CHANGED }))(request);
  }, () => answer("Read-only result."), () => answer());
  const result = await run("work", { instruction: "Compare settings.mjs and defaults.mjs." });
  expect(result.terminal?.status).toBe("success");
  expect(fixture.requests).toHaveLength(4);
  expect(fixture.permission).not.toHaveBeenCalledWith(expect.objectContaining({ toolId: "write_file" }));
  expect(fs.readFileSync(setting, "utf8")).toBe(ORIGINAL);
  expect(sessions().map(session => session.agent.id)).toEqual(["research"]);
  expect(SPECIALIST_AGENTS).toHaveLength(11);
});

it("uses the same runtime executor for a serial coding capability and preserves its representative's model binding", async () => {
  fixture.replies.push((request) => tools(declaration("coder-role", "delegate_agent",
    { capability: "coder", objective: "Adjust the retry setting.", done_when: "Value is 3." }))(request),
    tools(declaration("coder-write", "write_file", { path: setting, content: CHANGED })),
    () => answer("Updated by worker."), () => answer());
  const result = await run("code", { instruction: "Compare defaults.mjs with settings.mjs and fix the retry setting." });
  expect(result.terminal?.status).toBe("success");
  expect(fixture.requests).toHaveLength(4);
  expect(requestContainsCriterion(fixture.requests[1])).toBe(true);
  expect(fixture.permission).toHaveBeenCalledWith(expect.objectContaining({
    toolId: "write_file", origin: expect.objectContaining({ agentId: "implementation" }),
  }));
  expect(sessions().map(session => [session.agent.id, session.agent.savedModelProfileId])).toEqual([["implementation", MODEL.id]]);
  expect(fs.readFileSync(setting, "utf8")).toBe(CHANGED);
});
function requestContainsCriterion(request: ChatRequest) { return JSON.stringify(request.messages).includes("Value is 3."); }

it("stays direct for a patch whose only actual target is the named file", async () => {
  const patch = "*** Begin Patch\n*** Update File: settings.mjs\n@@\n-export const retryLimit = 2;\n+export const retryLimit = 3;\n*** End Patch";
  fixture.replies.push(tools(declaration("one-target", "apply_patch", { patch })), () => answer());
  expect((await run("code")).terminal?.status).toBe("success");
  expect(fs.readFileSync(setting, "utf8")).toBe(CHANGED);
  expect(fixture.requests.map(request => Boolean(delegate(request)))).toEqual([false, false]);
});

it("promotes at the next already-scheduled request when a user supplement lands", async () => {
  fixture.replies.push(tools(declaration("one-target", "write_file", { path: setting, content: CHANGED })), () => answer());
  let delivered = false;
  await run("work", { pollRunAdjustments: () => {
    if (delivered || fixture.requests.length === 0) return undefined;
    delivered = true;
    return Promise.resolve({ delivered: [{ id: "fixture-insert", revision: 1, rawContent: "Also inspect defaults.mjs." }] });
  } });
  expect(fixture.requests.map(request => Boolean(delegate(request)))).toEqual([false, true]);
  const wire = JSON.stringify(fixture.requests[1].messages);
  expect(wire).toContain("one-target");
  expect(wire).toContain("Also inspect defaults.mjs.");
  expect(fs.readFileSync(setting, "utf8")).toBe(CHANGED);
});

it("keeps two coder requests serial and gives each real tool write its parent-scoped group", async () => {
  const active: string[] = [];
  fixture.replies.push(tools(
    declaration("first", "delegate_agent", { capability: "coder", objective: "Adjust retry limit", done_when: "Value is 3." }),
    declaration("second", "delegate_agent", { capability: "coder", objective: "Update defaults", done_when: "Version is 2." })),
    request => {
      expect(JSON.stringify(request.messages)).toContain("Adjust retry limit");
      active.push("first started");
      return tools(declaration("first-worker", "write_file", { path: setting, content: CHANGED }))(request);
    }, () => {
      expect(fs.readFileSync(setting, "utf8")).toBe(CHANGED);
      active.push("first settled");
      return answer("Settled first fixture.");
    },
    request => {
      expect(JSON.stringify(request.messages)).toContain("Update defaults");
      active.push("second started");
      return tools(declaration("second-worker", "write_file", { path: sibling, content: "export const version = 2;\n" }))(request);
    }, () => answer("Settled second fixture."), () => answer());
  expect((await run("code", { instruction: "Compare and update settings.mjs and defaults.mjs." })).terminal?.status).toBe("success");
  expect(active).toEqual(["first started", "first settled", "second started"]);
  expect(fs.readFileSync(sibling, "utf8")).toBe("export const version = 2;\n");
  expect(fixture.requests).toHaveLength(6);
});


async function runDesktopInput(mode: "work" | "code", userText: string,
  readModel: import("./build-options").BuildOptionsDeps["loadModelSettings"] = () => MODEL) {
  const modelTools = [toolRegistry.getById("read_file")!, toolRegistry.getById("write_file")!];
  const transcriptMessage = { role: "user" as const, content: userText, at: Date.UTC(2026, 11, 19, 4, 0) };
  const conversationId = "p21-conversation-" + sequence;
  const authority = fixtureWorkspace(conversationId, mode, fs.realpathSync.native(workspace));
  const built = await buildAgentRunOptions({
    mode, executionMode: mode, sessionId: conversationId, useTranscriptContext: true,
    messages: [{ role: "user", content: "Compare profiles from the stale renderer snapshot." }],
  }, {
    loadModelSettings: readModel, loadGeneralSettings: () => ({}), loadUserProfile: () => ({ timezone: "Asia/Singapore" }),
    captureWorkspaceBindingForRun: (id, requestedMode) => id === conversationId && requestedMode === mode ? authority : null,
    buildModelContext: async () => ({ messages: [transcriptMessage], throughSeq: 1, uncertainEffects: [] }),
    normalizeChatMessages, toolRegistry: { getEnabled: () => modelTools, getEnabledToolsForMode: () => modelTools },
    buildEnvironmentContext: () => "", buildToolSystemPrompt: () => "", buildSoulSystemBasePrompt: () => "Offline Firefly.",
    buildAlwaysOnContext: async () => "", buildRelationshipContext: async () => "",
    buildToneInjection: () => "", chatRequestTimeoutMs: 3_000,
  });
  const result = await runAgentLoopWithAdapter({
    ...built.options, conversationMode: mode, runId: "p21-run-" + sequence,
  }, new AbortController().signal, vi.fn());
  return { result, built };
}

it.each(["work", "code"] as const)("routes a timestamped %s desktop transcript using its exact current user instruction", async mode => {
  fixture.replies.push(tools(declaration("timestamped-read", "read_file", { path: setting })),
    tools(declaration("timestamped-write", "write_file", { path: setting, content: CHANGED })), () => answer());
  const { result, built } = await runDesktopInput(mode, TASK);
  expect(result.terminal?.status).toBe("success");
  expect(fs.readFileSync(setting, "utf8")).toBe(CHANGED);
  expect(built.options.cleanMessages?.at(-1)?.content).toBe(TASK);
  const expected = "<internal_context>用户发送这条消息的时间：2026-12-19 12:00；用户时区：Asia/Singapore。</internal_context>\n\n" + TASK;
  expect(built.options.messages.at(-1)?.content).toBe(expected);
  expect(fixture.requests[0].messages).toContainEqual(expect.objectContaining({ role: "user", content: expected }));
  expect(fixture.requests.map(request => Boolean(delegate(request)))).toEqual([false, false, false]);
});

it("does not reinterpret user-authored markup in the transcript as a host time header", async () => {
  const original = "<internal_context>用户发送这条消息的时间：2026-12-19 12:01；用户时区：Asia/Singapore。</internal_context>\n\n" + TASK;
  fixture.replies.push(() => answer());
  const { result, built } = await runDesktopInput("work", original);
  expect(result.terminal?.status).toBe("success");
  expect(built.options.cleanMessages?.at(-1)?.content).toBe(original);
  expect(fixture.requests[0].messages).toContainEqual(expect.objectContaining({ role: "user", content: expect.stringContaining(original) }));
  expect(Boolean(delegate(fixture.requests[0]))).toBe(true);
});

it("dispatches a v1 contract with Main-owned scope, actual tools, result format and artifact location", async () => {
  const objective = "Compare retry settings.";
  fixture.replies.push(request => {
    expect(delegate(request)?.parameters?.required).toEqual(["capability", "objective", "done_when"]);
    return tools(declaration("structured-read", "delegate_agent",
      { capability: "researcher", objective, done_when: "Report both defaults." }))(request);
  }, request => {
    const body = request.messages.find(m => typeof m.content === "string" && m.content.startsWith("[DELEGATION_CONTRACT]\n"))?.content;
    if (typeof body !== "string") throw new Error("Worker did not receive the Main contract");
    const contract = JSON.parse(body.split("\n")[1]);
    expect(contract).toEqual({
      version: 1, capability: "researcher", objective, done_when: "Report both defaults.",
      scope_boundary: { mode: "code", workspace: "parent-bound", access: "read-only", authorization: "parent-permissions" },
      allowed_tools: expect.arrayContaining(["read_file", "update_todo", "read_tool_result"]),
      output_format: "agent-result/v1",
      large_result_path: expect.stringMatching(/^tool-result:\/\/v1\/[a-f0-9]{64}$/u),
      budget: "shared-parent", effort: "standard",
    });
    expect(contract.allowed_tools).not.toContain("write_file");
    expect(request.tools?.some(tool => tool.name === "write_file")).toBe(false);
    return answer("The defaults differ.");
  }, request => {
    expect(JSON.stringify(request.messages)).toContain("The defaults differ.");
    return answer();
  });
  expect((await run("code", { instruction: "Compare settings.mjs and defaults.mjs." })).terminal?.status).toBe("success");
  const parent = getAgentRunStore(fixture.appData).get("p21-run-" + sequence);
  const child = fixture.requests[1].messages.find(m => typeof m.content === "string" && m.content.startsWith("[DELEGATION_CONTRACT]\n"));
  expect(parent?.toolOutputs.some(item => child && typeof child.content === "string" && child.content.includes(item.resultRef))).toBe(true);
  expect(fs.readFileSync(setting, "utf8")).toBe(ORIGINAL);
});

it("adds trusted Code plan messages in order, and never dispatches a writing child from a draft", async () => {
  const id = "p21-conversation-" + sequence;
  fixture.replies.push(() => answer());
  await run("code", { runId: "normal-" + sequence });
  const normal = fixture.requests.at(-1)!;
  expect(enterPlanDiscussing(id, workspace).ok).toBe(true);
  const planFile = getPlanPath(id);
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  fs.writeFileSync(planFile, "UNAPPROVED_FIXTURE_DRAFT");
  markPlanWritten(id);
  expect(moveToReview(id)).toBe(true);
  fixture.replies.push(() => answer());
  const draft = await run("code", { runId: "draft-" + sequence, instruction: "Please compare defaults before making the change." });
  const draftWire = fixture.requests.at(-1)!;
  expect(delegate(draftWire)?.parameters?.properties?.capability?.enum).not.toContain("coder");
  expect(draft.terminal?.status).toBe("success");
  expect(sessions()).toEqual([]);
  expect(fs.readFileSync(setting, "utf8")).toBe(ORIGINAL);
  fs.writeFileSync(planFile, "HOST_APPROVED_FIXTURE_PLAN");
  markPlanWritten(id);
  expect(moveToReview(id)).toBe(true);
  expect(approveFixturePlan(id, "HOST_APPROVED_FIXTURE_PLAN")).toBe(true);
  fixture.replies.push(() => answer());
  await run("code", { runId: "approved-" + sequence });
  const approved = fixture.requests.at(-1)!;
  expect(normal.messages.filter(m => m.role === "system")).toEqual(approved.messages.filter(m => m.role === "system"));
  // The original user turn stays in the same prefix position; plan facts follow it.
  const approvedText = approved.messages.map(m => m.content);
  expect(approvedText.indexOf(TASK)).toBeGreaterThanOrEqual(0);
  const factPosition = approvedText.findIndex(m => typeof m === "string" && m.startsWith("[PLAN_STATE]\nEXECUTING"));
  expect(factPosition).toBeGreaterThan(approvedText.indexOf(TASK));
  expect(approvedText[factPosition]).toContain("HOST_APPROVED_FIXTURE_PLAN");
  expect(draftWire.messages.some(m => typeof m.content === "string" && m.content.startsWith("[PLAN_STATE]\nPLAN_DISCUSSING"))).toBe(true);
  expect(JSON.stringify(draftWire.messages)).not.toContain("UNAPPROVED_FIXTURE_DRAFT");
});

it("changes only dynamic Effort guidance, never the selected model, tools, or number of direct calls", async () => {
  fixture.replies.push(() => answer(), () => answer(), () => answer());
  await run("work", { harnessTier: "standard", runId: "standard-" + sequence });
  await run("work", { harnessTier: "frontier", runId: "frontier-" + sequence });
  await run("work", { runId: "automatic-" + sequence });
  expect(fixture.requests).toHaveLength(3);
  const [standard, frontier, auto] = fixture.requests;
  expect(standard.messages.filter(m => m.role === "system")).toEqual(frontier.messages.filter(m => m.role === "system"));
  expect(standard.tools).toEqual(frontier.tools);
  expect(fixture.requests.map(req => req.model)).toEqual([MODEL.model, MODEL.model, MODEL.model]);
  expect(fixture.requests.every(req => !delegate(req))).toBe(true);
  const policy = (request: ChatRequest) => request.messages.find(m => typeof m.content === "string" && m.content.startsWith("[EFFORT_POLICY]\n"))?.content;
  expect(policy(standard)).toContain("Standard");
  expect(policy(frontier)).toContain("Frontier");
  expect(policy(auto)).toBe(policy(standard));
  expect(sessions()).toEqual([]);
});

it("refuses an old JSON plan as continuation authority without treating it as approved", async () => {
  const store = getAgentRunStore(fixture.appData);
  const name = "p21-conversation-" + sequence;
  const prior = "former-plan-" + sequence;
  const savedFact = createInternalTranscriptMessage({ kind: "plan_state", runId: prior, revision: 1,
    content: "[PLAN_STATE]\nEXECUTING\nEarlier approved fixture, no longer active." });
  store.create({ conversationId: name, runId: prior, messages: [{ role: "user", content: "Earlier work." }, savedFact],
    request: { workspaceRoot: workspace, contextWindowTokens: MODEL.contextWindowTokens, provider: MODEL.provider, model: MODEL.model,
      promptFingerprint: "a".repeat(64), toolSchemaFingerprint: "b".repeat(64) } });
  store.markTerminal(prior, "interrupted");
  const old = store.get(prior);
  fixture.replies.push(() => answer()); // A rejected recovery must not consume this response.
  await expect(run("code", { resumeFromRunId: prior })).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
  expect(fixture.requests).toHaveLength(0);
  expect(fixture.replies).toHaveLength(1);
  expect(store.get("p21-run-" + sequence)).toBeNull();
  expect(store.get(prior)).toEqual(old);
  expect((await import("../tools/plan-mode")).getPlanState(name)).toBe("NORMAL");
});

it("takes an explicit P1-3 tier from the chosen saved profile through the desktop Main options", async () => {
  saveModelSettings({ modelProfiles: [{ ...MODEL, harnessTier: "frontier" }], defaultModelProfileId: MODEL.id });
  fixture.replies.push(() => answer());
  const { result, built } = await runDesktopInput("code", TASK, () => resolveModelSettingsProfile(loadModelSettings(), MODEL.id));
  expect(result.terminal?.status).toBe("success");
  expect(built.options.settings.harnessTier).toBe("frontier");
  expect(fixture.requests[0]?.model).toBe(MODEL.model);
  expect(fixture.requests[0]?.messages.find(m => typeof m.content === "string" && m.content.startsWith("[EFFORT_POLICY]\n"))?.content).toContain("Frontier");
  expect(sessions()).toEqual([]);
});

it("reopens planning without executing the new text if the approved file was edited before the run", async () => {
  const id = "p21-conversation-" + sequence;
  enterPlanDiscussing(id, workspace);
  const planFile = getPlanPath(id);
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  fs.writeFileSync(planFile, "APPROVED_CALENDAR_SORT");
  markPlanWritten(id);
  expect(moveToReview(id)).toBe(true);
  expect(approveFixturePlan(id, "APPROVED_CALENDAR_SORT")).toBe(true);
  fs.writeFileSync(planFile, "UNAPPROVED_CALENDAR_ARCHIVE");
  fixture.replies.push(() => answer());
  const result = await run("code", { instruction: "Continue with the approved calendar plan." });
  expect(result.terminal?.status).toBe("success");
  const request = fixture.requests[0];
  expect(request.messages.some(m => typeof m.content === "string" && m.content.startsWith("[PLAN_STATE]\nPLAN_DISCUSSING"))).toBe(true);
  expect(JSON.stringify(request.messages)).not.toContain("UNAPPROVED_CALENDAR_ARCHIVE");
  expect(hasPlanWrittenThisRun(id)).toBe(true);
  expect(request.tools?.some(tool => tool.name === "write_file")).toBe(false);
  expect(delegate(request)?.parameters?.properties?.capability?.enum).not.toContain("coder");
  expect(sessions()).toEqual([]);
  expect(fs.readFileSync(setting, "utf8")).toBe(ORIGINAL);
});

it.each(["work", "code"] as const)("the existing explicit %s plugin option can still delegate ordinary read work", async mode => {
  fixture.level = "read-only";
  fixture.replies.push(
    tools(declaration("plugin-research", "delegate_agent",
      { capability: "researcher", objective: "Compare fixture defaults.", done_when: "Report each default." })),
    tools(declaration("read-calendar-settings", "read_file", { path: setting })),
    () => answer("The fixture retry limit is 2."), () => answer("Read-only comparison completed."),
  );
  const result = await run(mode, { instruction: "Compare settings.mjs and defaults.mjs.", pluginPartners: true });
  expect(result).toMatchObject({ reply: "Read-only comparison completed.", terminal: { status: "success" } });
  expect(fixture.requests).toHaveLength(4);
  const [parent, child, childWithRead, parentWithResult] = fixture.requests;
  expect(delegate(parent)?.parameters?.properties?.capability?.enum).toContain("researcher");
  expect(child.tools?.some(tool => tool.name === "read_file")).toBe(true);
  expect(child.tools?.some(tool => tool.name === "write_file")).toBe(false);
  expect(JSON.stringify(child.messages)).toContain("Report each default.");
  expect(JSON.stringify(child.messages)).toContain("plugin-run-policy");
  expect(JSON.stringify(childWithRead.messages)).toContain("retryLimit = 2");
  expect(JSON.stringify(parentWithResult.messages)).toContain("The fixture retry limit is 2.");
  expect(sessions().map(session => session.agent.id)).toEqual(["research"]);
  expect(getAgentRunStore(fixture.appData).get("p21-run-" + sequence)?.taskModelBudget).toBeUndefined();
  expect(fs.readFileSync(setting, "utf8")).toBe(ORIGINAL);
});

it("keeps the plugin without explicit allowPartners on its original nondelegating route", async () => {
  fixture.replies.push(() => answer("No partner requested."));
  const result = await run("code", { instruction: "Compare settings.mjs and defaults.mjs.", pluginPartners: false });
  expect(result).toMatchObject({ reply: "No partner requested.", terminal: { status: "success" } });
  expect(fixture.requests).toHaveLength(1);
  expect(delegate(fixture.requests[0])).toBeUndefined();
  expect(sessions()).toEqual([]);
});


const READ_COMPARISON = "Compare the retry defaults in settings.mjs and defaults.mjs, and report the two independently verified facts.";
const agenda = [
  { id: "settings", objective: "Check the retry limit in settings.mjs.", done_when: "Report the settings value." },
  { id: "defaults", objective: "Check the version in defaults.mjs.", done_when: "Report the defaults version." },
] as const;
function researchCall(task: { id: string; objective: string; done_when: string }): ToolCall {
  return declaration(task.id, "delegate_agent", { capability: "researcher", objective: task.objective, done_when: task.done_when });
}
function childObjective(request: ChatRequest): string | undefined {
  const message = request.messages.find(m => typeof m.content === "string" && m.content.startsWith("[DELEGATION_CONTRACT]\n"));
  return typeof message?.content === "string" ? JSON.parse(message.content.split("\n")[1]).objective : undefined;
}
function toolReplies(request: ChatRequest) { return request.messages.filter(message => message.role === "tool"); }
function serializedInstructionsAndTools(request: ChatRequest) {
  const vendor = { provider: MODEL.provider, model: MODEL.model, apiKey: "", baseUrl: MODEL.baseUrl, explicitTransport: MODEL.explicitTransport };
  const wire = JSON.parse(getAdapterForConfig(vendor).buildRequest(request, vendor).body as string);
  return JSON.stringify([wire.messages.filter((message: { role: string }) => message.role === "system"), wire.tools]);
}

it.each(["work", "code"] as const)("runs two real %s Researcher reads in separate windows with ordered receipts", async mode => {
  const authority = new Set<ReturnType<typeof currentTaskModelBudget>>();
  const arrived = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const childInitial = new Map<string, ChatRequest>();
  const completionOrder: string[] = [];
  let parentOpener: ChatRequest | undefined, parentFinal: ChatRequest | undefined;
  fixture.respond = async request => {
    authority.add(currentTaskModelBudget());
    const objective = childObjective(request);
    if (!objective) {
      if (!parentOpener) {
        parentOpener = request;
        return tools(...agenda.map(researchCall))(request);
      }
      parentFinal = request;
      return answer("The comparison is complete.");
    }
    const item = agenda.find(task => task.objective === objective);
    if (!item) throw Error("unexpected research route");
    if (!toolReplies(request).length) {
      childInitial.set(item.id, request);
      if (childInitial.size === 2) arrived.resolve();
      if (item === agenda[0]) await releaseFirst.promise;
      return tools(declaration("read-" + item.id, "read_file", { path: item === agenda[0] ? setting : sibling }))(request);
    }
    completionOrder.push(item.id);
    // The second worker is allowed to finish first; the parent still sees the
    // tool results in the order it requested them.
    if (item === agenda[1]) releaseFirst.resolve();
    return answer(item === agenda[0] ? "Settings evidence: retry limit is two." : "Defaults evidence: version is one.");
  };
  const running = runDesktopInput(mode, READ_COMPARISON);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bothBeforeReleasing = await Promise.race([
    arrived.promise.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 1500); }),
  ]);
  if (!bothBeforeReleasing) releaseFirst.resolve();
  const fallback = setTimeout(() => releaseFirst.resolve(), 2500);
  let result;
  try { ({ result } = await running); }
  finally { clearTimeout(fallback); if (timer) clearTimeout(timer); }

  expect(bothBeforeReleasing).toBe(true);
  expect(result.terminal?.status).toBe("success");
  expect(completionOrder).toEqual(["defaults", "settings"]);
  expect(new Set(sessions().map(session => session.id)).size).toBe(2);
  expect(new Set(sessions().map(session => session.childRunId)).size).toBe(2);
  expect(sessions().map(session => session.status)).toEqual(["completed", "completed"]);
  const [left, right] = agenda.map(task => childInitial.get(task.id)!);
  expect(left.tools?.map(tool => tool.name).sort()).toEqual(["read_file", "read_tool_result", "update_todo"]);
  expect(right.tools).toEqual(left.tools);
  expect(JSON.stringify(left.messages)).toContain("本次伙伴：大黑塔");
  expect(JSON.stringify(right.messages)).toContain("本次伙伴：丹恒");
  expect(serializedInstructionsAndTools(left)).toBe(serializedInstructionsAndTools(right));
  expect(JSON.stringify(left.messages)).not.toContain(agenda[1].objective);
  expect(JSON.stringify(right.messages)).not.toContain(agenda[0].objective);
  expect(serializedInstructionsAndTools(parentOpener!)).toBe(serializedInstructionsAndTools(parentFinal!));
  expect(parentOpener?.messages.at(-1)?.content).toContain("复杂");
  expect(parentOpener?.messages.filter(message => message.role === "system").map(message => message.content).join("\n")).not.toContain("2–4 路");
  expect(toolReplies(parentFinal!).map(message => message.toolCallId)).toEqual(["settings", "defaults"]);
  expect(JSON.stringify(parentFinal?.messages)).toContain("retry limit is two");
  expect(JSON.stringify(parentFinal?.messages)).toContain("version is one");
  expect(authority.size).toBe(1);
  expect(authority.has(undefined)).toBe(false);
  // Both files are inside the user's selected A workspace. H4 authenticates
  // each ordinary child read without opening a redundant approval.
  expect(fixture.permission).not.toHaveBeenCalled();
  expect(sessions().map(s => s.agent.id).sort()).toEqual(["knowledge", "research"]);
  expect(new Set(sessions().map(s => s.childRunId)).size).toBe(2);
  expect(fs.readFileSync(setting, "utf8")).toBe(ORIGINAL);
  expect(fs.readFileSync(sibling, "utf8")).toBe("export const version = 1;\n");
});

it.each(["work", "code"] as const)("keeps a clear single-file %s read on the parent, even with a research profile", async mode => {
  fixture.replies.push(tools(declaration("file", "read_file", { path: sibling })), () => answer("Version is one."));
  const { result } = await runDesktopInput(mode, "Read defaults.mjs.");
  expect(result.terminal?.status).toBe("success");
  expect(fixture.requests.map(request => Boolean(delegate(request)))).toEqual([false, false]);
  expect(sessions()).toEqual([]);
});

it("bounds a complex read to four distinct routes and keeps successful receipts when one source is unavailable", async () => {
  const routes = [...agenda,
    { id: "format", objective: "Check the format used in the written guidelines.", done_when: "Report the file format." },
    { id: "glossary", objective: "Check where the glossary is documented.", done_when: "Report its heading." },
    { id: "examples", objective: "Find examples in the calendar notes.", done_when: "Report the example names." },
  ];
  const firstWave = Promise.withResolvers<void>(), releaseWave = Promise.withResolvers<void>();
  const began: string[] = [];
  let active = 0, peak = 0, parentCalls = 0, finalRequest: ChatRequest | undefined;
  fixture.respond = async request => {
    const objective = childObjective(request);
    if (!objective) {
      if (++parentCalls === 1) return tools(...[...routes.slice(0, 2), { ...routes[0], id: "duplicate" }, ...routes.slice(2)].map(researchCall))(request);
      finalRequest = request; return answer("Three available sources checked; one unavailable.");
    }
    const route = routes.find(entry => entry.objective === objective)!;
    began.push(route.id);
    active++; peak = Math.max(active, peak);
    if (began.length === 3) firstWave.resolve();
    try {
      await releaseWave.promise;
      if (route.id === "defaults") throw Error("fixture source temporarily unavailable");
      return answer("Verified " + route.id + " source.");
    } finally { active--; }
  };
  const pending = run("work", { instruction: READ_COMPARISON });
  const fallback = setTimeout(() => releaseWave.resolve(), 1800);
  const arrived = await Promise.race([firstWave.promise.then(() => true), pending.then(() => false)]);
  clearTimeout(fallback);
  const beforeRelease = began.slice();
  releaseWave.resolve();
  const result = await pending;
  expect(arrived).toBe(true);
  expect(new Set(beforeRelease)).toEqual(new Set(["settings", "defaults", "format"]));
  expect(peak).toBe(3);
  expect(began).toHaveLength(4);
  expect(new Set(began)).toEqual(new Set(["settings", "defaults", "format", "glossary"]));
  expect(sessions()).toHaveLength(4);
  expect(sessions().map(session => session.status).sort()).toEqual(["completed", "completed", "completed", "failed"]);
  expect(result.terminal?.status).toBe("success");
  const replies = toolReplies(finalRequest!);
  expect(replies.map(message => message.toolCallId)).toEqual(["settings", "defaults", "duplicate", "format", "glossary", "examples"]);
  const outcomes = replies.map(message => JSON.parse(String(message.content)));
  expect(outcomes.map(receipt => receipt.outcome)).toEqual(["success", "failure", "not_executed", "success", "success", "not_executed"]);
  expect(outcomes[2].message).toContain("重复");
  expect(outcomes[5].message).toContain("四路");
  expect(JSON.stringify(replies)).toContain("Verified glossary source.");
});

it("does not borrow the Work-only document identity or lose a queued Code read while its preferred companion is busy", async () => {
  const tasks = [...agenda, { id: "third", objective: "Read third file.", done_when: "Report third value." }];
  const seen: string[] = [], third = Promise.withResolvers<void>();
  let parentCalls = 0, final: ChatRequest | undefined;
  fixture.respond = async request => {
    const obj = childObjective(request);
    if (!obj) {
      if (!parentCalls++) return tools(...tasks.map(researchCall))(request);
      final = request; return answer();
    }
    seen.push(obj);
    if (obj === tasks[0].objective) await third.promise;
    if (obj === tasks[2].objective) third.resolve();
    return answer("Checked");
  };
  const deadline = setTimeout(() => third.resolve(), 1000);
  try { expect((await run("code", {instruction: READ_COMPARISON})).terminal?.status).toBe("success"); }
  finally { clearTimeout(deadline); third.resolve(); }
  expect(seen.sort()).toEqual(tasks.map(t => t.objective).sort());
  expect(toolReplies(final!).map(m => JSON.parse(String(m.content)).outcome)).toEqual(["success","success","success"]);
  expect(new Set(sessions().map(s => s.agent.id))).toEqual(new Set(["research","knowledge"]));
});

it("cancels two active branches, does not launch the queued third, and drains their real session closures", async () => {
  const controller = new AbortController();
  const both = Promise.withResolvers<void>();
  let parentCalls = 0, active = 0, drained = 0;
  const third = { id: "notes", objective: "Check the package notes.", done_when: "Name the package." };
  fixture.respond = async (request, signal) => {
    if (!childObjective(request)) {
      parentCalls++;
      return tools(...[...agenda, third].map(researchCall))(request);
    }
    if (++active === 2) both.resolve();
    try {
      if (signal?.aborted) throw signal.reason;
      await new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
      throw Error("unreachable fixture");
    } finally { drained++; }
  };
  const pending = run("code", { signal: controller.signal, maxParallelToolCalls: 2, instruction: READ_COMPARISON });
  const fallback = setTimeout(() => controller.abort(), 1800);
  const reached = await Promise.race([both.promise.then(() => true), pending.then(() => false)]);
  controller.abort();
  try {
    const result = await pending;
    expect(reached).toBe(true);
    expect(result.terminal?.status).toBe("cancelled");
    expect(parentCalls).toBe(1);
    expect(active).toBe(2);
    expect(drained).toBe(2);
    expect(sessions().map(session => session.status)).toEqual(["cancelled", "cancelled"]);
    expect(getAgentRunStore(fixture.appData).get("p21-run-" + sequence)?.status).toBe("cancelled");
    expect(getAgentRunStore(fixture.appData).get("p21-run-" + sequence)?.state.uncertainEffects).toEqual([]);
  } finally { clearTimeout(fallback); controller.abort(); }
});

it("keeps existing mixed Researcher and Coder calls serial rather than queuing an overlapping writer", async () => {
  fixture.replies.push(tools(researchCall(agenda[0]), declaration("change-after-review", "delegate_agent", {
    capability: "coder", objective: "Update the retry limit after the comparison.", done_when: "The limit is three.",
  })), request => {
    expect(childObjective(request)).toBe(agenda[0].objective);
    return tools(declaration("original", "read_file", { path: setting }))(request);
  }, request => {
    expect(JSON.stringify(request.messages)).toContain("retryLimit = 2");
    expect(fs.readFileSync(setting, "utf8")).toBe(ORIGINAL);
    return answer("I read the original.");
  }, request => {
    expect(childObjective(request)).toContain("Update the retry limit");
    return tools(declaration("revision", "write_file", { path: setting, content: CHANGED }))(request);
  }, () => answer("I updated the limit."), () => answer());
  expect((await run("code", { instruction: "Compare settings.mjs and defaults.mjs and update the retry limit." })).terminal?.status).toBe("success");
  expect(fixture.requests).toHaveLength(6);
  expect(fs.readFileSync(setting, "utf8")).toBe(CHANGED);
});