import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../model/providers/types";
import type { ScheduledTask } from "../../platform/schedule/schedule-types";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { initializeStorageContext } from "../../base/storage/storage-context";
import { resolveRuntimeProfile } from "../../base/identity/runtime-profile";
import { buildAgentRunOptions, type BuildOptionsDeps } from "../../agent/runtime/build-options";
import { createAgentRuntime, type AgentRuntimeDeps } from "../../agent/runtime/agent-runtime";
import { FireflyAgent, type FireflyRunOptions } from "../../agent/runtime/firefly-agent";
import { createSchedulerRunner } from "./scheduler-runner";

const edge = vi.hoisted(() => ({ profile: "", logicalEnvironment: "H1_ENVIRONMENT_SENTINEL" }));
vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: (key: string) => {
    if (key !== "userData") throw Error("H1_REAL_USER_PATH_FORBIDDEN");
    return edge.profile;
  } },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../../agent/runtime/environment", () => ({
  buildEnvironmentContext: () => edge.logicalEnvironment,
}));
vi.mock("../../base/prompts/prompt-loader", async original => ({
  ...await original<typeof import("../../base/prompts/prompt-loader")>(),
  loadPromptFile: (name: string) => name === "firefly_harness.md" ? "H1_WORK_HARNESS_ONLY"
    : name === "tool_usage.md" ? "H1_WORK_TOOL_POLICY_ONLY"
    : name === "chat_system.md" ? "H1_PERSONA_CHAT"
    : name === "work_system.md" ? "H1_PERSONA_WORK"
    : name === "code_system.md" ? "H1_PERSONA_CODE" : "",
}));
vi.mock("../../base/storage/token-usage-store", () => ({
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(),
  recordRequest: vi.fn(), recordMessage: vi.fn(), recordPluginCall: vi.fn(),
}));

const MODEL = { provider: "openrouter", baseUrl: "https://h1.fixture.invalid/v1",
  model: "h1-fixture", apiKey: "synthetic-only", explicitTransport: "openai" as const, contextWindowTokens: 64_000 };
const toolId = "h1_fixture_read";
const toolArgs = vi.fn(async ({ row }: Record<string, unknown>) => "H1_RESULT_" + row);
const tool: ToolDefinition = { id: toolId, name: "Synthetic fixture reader", description: "Read one synthetic value",
  enabled: true, modes: ["chat", "work", "code"], risk: "safe", effectKind: "read",
  inputSchema: { type: "object", properties: { z: { type: "string" }, row: { type: "integer" } }, required: ["row"] },
  execute: toolArgs };
const otherTool: ToolDefinition = { ...tool, id: "h1_a_fixture_read", name: "Synthetic second reader" };
type Wire = { messages: Array<{ role: string; content?: string; tool_call_id?: string }>;
  tools?: Array<{ function: { name: string; parameters: unknown } }>; stream?: boolean; model: string };
const stamp = Date.UTC(2026, 10, 1, 6);
const initial: ChatMessage[] = [{ role: "user", content: "H1_ORIGINAL_TASK", at: stamp } as ChatMessage,
  { role: "assistant", content: "Earlier synthetic answer", at: stamp + 60_000 } as ChatMessage,
  { role: "user", content: "H1_CURRENT_TASK", at: stamp + 3 * 3_600_000 } as ChatMessage];
const savedSettings = () => ({ mode: "manual", provider: "", baseUrl: "", model: "", apiKey: "",
  multimodal: false, perProvider: {}, modelProfiles: [{ id: "h1-model-profile", ...MODEL }] });
let root = "";
let wire: Wire[];
let rawBodies: string[];
let blocked: string[];
let scripted: "three-tool-rounds" | "plain-reply";
let sequence = 0;
function toolResponse(index: number) {
  return { role: "assistant", tool_calls: [{ index: 0, id: "h1-call-" + index,
    type: "function", function: { name: toolId, arguments: JSON.stringify({ row: index }) } }] };
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-h1-prompt-owner-"));
  const isolate = path.join(root, "test-isolate");
  fs.mkdirSync(isolate);
  const storage = initializeStorageContext(resolveRuntimeProfile({ argv: ["--firefly-profile=test", "--firefly-isolation-root=" + isolate],
    env: {}, isPackaged: false, productionAppData: path.join(root, "unused-production") }));
  edge.profile = storage.dataRoot;
  fs.mkdirSync(edge.profile, { recursive: true });
});
beforeEach(() => {
  wire = []; rawBodies = []; blocked = []; sequence = 0; scripted = "three-tool-rounds";
  edge.logicalEnvironment = "H1_ENVIRONMENT_SENTINEL";
  toolArgs.mockClear(); toolRegistry.register(tool); toolRegistry.register(otherTool);
  const deny = (description: string): never => { blocked.push(description); throw Error("H1_EXTERNAL_NETWORK_FORBIDDEN"); };
  vi.spyOn(http, "request").mockImplementation((() => deny("http")) as never);
  vi.spyOn(https, "request").mockImplementation((() => deny("https")) as never);
  vi.stubEnv("FIREFLY_PROMPT_DUMP", "0");
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== "POST" || request.url !== MODEL.baseUrl + "/chat/completions") deny(request.url);
    const raw = await request.text(), parsed: Wire = JSON.parse(raw);
    if (parsed.model !== MODEL.model || !Array.isArray(parsed.messages) || wire.length >= 3) deny("unexpected model/frame");
    rawBodies.push(raw); const index = wire.push(parsed) - 1;
    const hasCall = scripted === "three-tool-rounds" && index < 2;
    const delta = hasCall ? toolResponse(index) : { role: "assistant", content: "H1_SYNTHETIC_ANSWER_" + index };
    const finish = hasCall ? "tool_calls" : "stop";
    if (!parsed.stream) return Response.json({ id: "h1-fixture", choices: [{ index: 0, message: delta, finish_reason: finish }] });
    return new Response([
      { id: "h1-fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] },
      { id: "h1-fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }] },
      { id: "h1-fixture", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 100, completion_tokens: 8, total_tokens: 108 } },
    ].map(x => "data: " + JSON.stringify(x) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  toolRegistry.unregister(tool.id); toolRegistry.unregister(otherTool.id);
  expect(blocked).toEqual([]);
});
afterAll(() => {
  // Only the owned fixture is deleted, never real product settings.
  if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("firefly-h1-prompt-owner-")) throw Error("H1_TEST_ROOT_MISMATCH");
  fs.rmSync(root, { recursive: true, force: true });
});

function optionsFor(mode: "chat" | "work" | "code", withTools: boolean): BuildOptionsDeps {
  return {
    loadModelSettings: () => MODEL, loadGeneralSettings: () => ({ chatToolsEnabled: withTools,
      toolModeOverrides: { [tool.id]: { chat: withTools }, [otherTool.id]: { chat: withTools } } }),
    loadUserProfile: () => ({ timezone: "Asia/Taipei" }),
    buildEnvironmentContext: () => edge.logicalEnvironment,
    buildSkillCatalog: () => "", buildAutoInjectedSkillContext: () => "", resolveSlashActivation: () => "",
    skillRegistry: { getEnabled: () => [], getEnabledForMode: () => [], getBody: () => null },
    buildToneInjection: () => "", buildAlwaysOnContext: async () => "", buildRelationshipContext: async () => "",
    buildModePrompt: () => "H1_PERSONA_" + mode.toUpperCase(), buildSoulSystemBasePrompt: () => "H1_FALLBACK_PERSONA",
    buildToolSystemPrompt: () => "H1_TOOL_CATALOG",
    toolRegistry: { getEnabled: () => withTools ? [tool, otherTool] : [],
      getEnabledToolsForMode: () => withTools ? [tool, otherTool] : [] },
    normalizeChatMessages: history => history as ChatMessage[], chatRequestTimeoutMs: 5000,
  };
}
async function run(options: FireflyRunOptions) {
  const agent = new FireflyAgent({ threadId: "h1-thread-" + ++sequence });
  await new Promise<void>((resolve, reject) => {
    agent.runWithEvents(options).subscribe({ error: reject, complete: resolve });
  });
  expect(agent.lastResult?.terminal?.status).toBe("success");
  return agent.lastResult!.reply;
}
function occurrences(text: string, marker: string) { return text.split(marker).length - 1; }
function assertWire(persona: string, task: string, agentLoop: boolean, workMode: boolean, timeGap: boolean) {
  expect(wire).toHaveLength(3);
  const systems = wire.map(request => request.messages.filter(m => m.role === "system").map(m => m.content).join("\n\n"));
  const tools = wire.map(request => JSON.stringify(request.tools ?? []));
  // Each stable layer and normalized top-level tool schema must remain byte-for-byte the same across all three actual provider bodies.
  expect(new Set(systems).size).toBe(1);
  expect(new Set(tools).size).toBe(1);
  for (const [index, request] of wire.entries()) {
    const system = systems[index];
    const dynamic = request.messages.filter(m => m.role !== "system").map(m => m.content ?? "").join("\n");
    expect(occurrences(system, persona)).toBe(1);
    expect(request.messages.filter(m => m.role === "system")).toHaveLength(1);
    expect(rawBodies[index]).toContain('"content":' + JSON.stringify(system));
    if (request.tools) expect(rawBodies[index]).toContain('"tools":' + JSON.stringify(request.tools));
    expect(system).not.toContain("H1_ENVIRONMENT_SENTINEL");
    expect(occurrences(dynamic, "H1_ENVIRONMENT_SENTINEL")).toBe(1);
    expect(occurrences(system, "## Internal Context Policy")).toBe(1);
    expect(dynamic).not.toContain("## Internal Context Policy");
    expect(dynamic).toContain(task);
    expect(system.includes("H1_WORK_HARNESS_ONLY")).toBe(workMode);
    expect(system.includes("H1_WORK_TOOL_POLICY_ONLY")).toBe(workMode);
    if (timeGap) expect(occurrences(dynamic, "[对话时间信息]")).toBe(1);
    if (agentLoop) {
      const names = request.tools?.map(t => t.function.name) ?? [];
      expect(names).toContain(toolId);
      expect(names).toEqual([...names].sort());
      expect(request.messages.filter(m => m.role === "tool").map(m => m.tool_call_id)).toEqual(Array.from({ length: index }, (_, i) => "h1-call-" + i));
    } else expect(request.tools ?? []).toEqual([]);
  }
  if (agentLoop) expect(toolArgs.mock.calls.map(([args]) => args.row)).toEqual([0, 1]);
  else expect(toolArgs).not.toHaveBeenCalled();
  expect(rawBodies).toHaveLength(3);
}
describe("H1 actual serialized context ownership", () => {
  it.each(["work", "code", "chat"] as const)("ordinary %s with tools has a stable system/tools and one dynamic environment through three actual rounds", async mode => {
    const built = await buildAgentRunOptions({ sessionId: "h1-ordinary-" + mode, executionMode: mode,
      mode, messages: initial }, optionsFor(mode, true));
    const reply = await run({ ...built.options, conversationMode: mode, runId: "h1-ordinary-run-" + mode,
      allowDelegation: false });
    expect(reply).toContain("H1_SYNTHETIC_ANSWER_2");
    assertWire("H1_PERSONA_" + mode.toUpperCase(), "H1_CURRENT_TASK", true, mode !== "chat", true);
  }, 15_000);

  it("ordinary plain Chat uses the same fixed policy owner, even before a timestamp exists", async () => {
    scripted = "plain-reply";
    const history: ChatMessage[] = [{ role: "user", content: "H1_PLAIN_CHAT" }];
    for (let index = 0; index < 3; index++) {
      edge.logicalEnvironment = "H1_ENVIRONMENT_SENTINEL_" + index;
      const built = await buildAgentRunOptions({ sessionId: "h1-plain", executionMode: "chat", mode: "chat",
        messages: history }, optionsFor("chat", false));
      const reply = await run({ ...built.options, conversationMode: "chat", runId: "h1-plain-run-" + index });
      history.push({ role: "assistant", content: reply, at: stamp + index * 3600000 } as ChatMessage);
      history.push({ role: "user", content: "H1_CHAT_NEXT_" + index, at: stamp + (index + 1) * 3600000 } as ChatMessage);
    }
    expect(wire[0].messages.some(m => m.content?.includes("H1_PLAIN_CHAT"))).toBe(true);
    assertWire("H1_PERSONA_CHAT", "H1_PLAIN_CHAT", false, false, false);
    expect(wire[0].messages[0].content).not.toContain("[TODO_WORKING_NOTEBOOK_POLICY]");
    for (const [index, request] of wire.entries()) expect(request.messages.filter(m => m.role !== "system").map(m => m.content).join("\n")).toContain("H1_ENVIRONMENT_SENTINEL_" + index);
    expect(wire[2].messages.some(m => m.role !== "system" && m.content?.includes("[对话时间信息]"))).toBe(true);
  }, 15_000);

  it("scheduled Work passes its typed sources once across three real provider requests", async () => {
    const runtime = createAgentRuntime({
      loadModelSettings: savedSettings, loadGeneralSettings: () => ({}), loadUserProfile: () => ({ timezone: "Asia/Taipei" }),
      toolRegistry, skillRegistry: { getEnabled: () => [], getEnabledForMode: () => [], getBody: () => null },
      getEmbeddingProvider: () => undefined, getStickerEmbeddingIndex: () => undefined,
      socialAtomStore: { listActive: () => [] }, socialContextScheduler: { schedule: vi.fn() },
      chatsStore: { getWorkspaceBinding: () => undefined }, buildPluginPromptContext: async () => "H1_SCHEDULER_PLUGIN",
      collectTurnPluginContext: async () => "H1_SCHEDULER_TURN_PLUGIN",
      publishPluginHostEvent: async () => {},
    } as unknown as AgentRuntimeDeps);
    const history = vi.fn();
    const runner = createSchedulerRunner({ buildOptions: runtime.buildSchedulerOptions, recordHistory: history,
      getChatWebContents: () => null, id: () => "h1-scheduled-run", now: () => new Date(stamp) });
    const task: ScheduledTask = { id: "h1-scheduled", title: "Synthetic H1", prompt: "H1_SCHEDULED_TASK",
      mode: "work", enabled: true, schedule: { kind: "daily", timeOfDay: "08:00" }, toolMode: "allow-list",
      allowedToolIds: [tool.id, otherTool.id], nextFireAt: null, createdAt: new Date(stamp).toISOString(),
      updatedAt: new Date(stamp).toISOString() };
    try {
      expect(await runner.runScheduledTask(task, new Date(stamp), true)).toMatchObject({ ok: true, effectiveToolIds: [tool.id, otherTool.id] });
      assertWire("H1_PERSONA_WORK", "H1_SCHEDULED_TASK", true, true, false);
      for (const request of wire) {
        const systems = request.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
        const dynamic = request.messages.filter(m => m.role !== "system").map(m => m.content).join("\n");
        for (const marker of ["H1_SCHEDULER_PLUGIN", "H1_SCHEDULER_TURN_PLUGIN"]) {
          expect(systems).not.toContain(marker); expect(occurrences(dynamic, marker)).toBe(1);
        }
      }
      expect(history).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
    } finally { await runner.close(); }
  }, 15_000);
});
