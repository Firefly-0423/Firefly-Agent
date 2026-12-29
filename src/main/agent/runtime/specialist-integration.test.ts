import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatRequest, VendorConfig } from "../../model/providers/types";

const fixture = vi.hoisted(() => ({ root: "", requests: [] as { request: ChatRequest; config: VendorConfig }[] }));
vi.mock("electron", () => ({ app: { getPath: () => fixture.root } }));
vi.mock("../../model/providers", () => ({
  getAdapterForConfig: () => ({ id: "offline-fixture" }),
  resolveTransport: () => "openai",
  streamChatWithSdk: async (input: { request: ChatRequest; config: VendorConfig }) => {
    fixture.requests.push(input);
    return { text: "Public fixture completed", toolCalls: [], finishReason: "stop", raw: {} };
  },
}));
vi.mock("../../base/storage/token-usage-store", () => ({ recordModelCall: () => undefined, recordToolCall: () => undefined, recordUsage: vi.fn(), recordRequest: vi.fn() }));

import { prepareToolRuntime } from "./adapter/tool-runtime";
import { saveModelSettings } from "../../model/config/model-settings";
import { getTaskSessionStore, TaskSessionStore } from "../tasks/task-session-store";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { parseDelegationIntent } from "../loop/delegation-contract";
import { getAgentLoopBuiltinToolSpecs } from "../loop/builtin-tools";
import { getAgentRunStore } from "../loop/run-store";
import { openTaskModelBudget } from "./task-model-budget-owner";
import { runInTaskModelBudget } from "../../model/context/task-model-budget";

afterEach(() => { if (fixture.root) fs.rmSync(fixture.root, { recursive: true, force: true }); fixture.requests.length = 0; });

it("uses Main's real factory, shared store and child Harness for capability dispatch and persistent resume", async () => {
  await import("../tools/fs-tools");
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-specialist-main-"));
  const ordinary = {
    researcher: ["research", "knowledge", "documents-data", "strategy-planning", "coordination-debug"],
    coder: ["implementation", "architecture", "tooling-skills", "ops-release"],
  } as const;
  const ids = [...ordinary.researcher, ...ordinary.coder];
  saveModelSettings({ specialistModelProfiles: Object.fromEntries(ids.map(id => [id, "saved-" + id])),
    modelProfiles: [...ids.map(id => ({ id: "saved-" + id, provider: "fixture", baseUrl: "https://synthetic.invalid/v1",
      model: "offline-" + id, apiKey: "" })), { id: "fixture-saved", provider: "fixture", baseUrl: "https://synthetic.invalid/v1", model: "offline-fixture", apiKey: "" }],
    agentModelProfiles: { reasoning: "fixture-saved", coding: "fixture-saved", document: "fixture-saved", research: "fixture-saved", vision: "fixture-saved", fast: "fixture-saved" } });
  const parentStore = getAgentRunStore(fixture.root);
  parentStore.create({ conversationId: "public-conversation", runId: "public-run", messages: [],
    request: { provider: "fixture", model: "offline-fixture", contextWindowTokens: 128_000,
      promptFingerprint: "a".repeat(64), toolSchemaFingerprint: "b".repeat(64) } });
  const budget = openTaskModelBudget(parentStore, "public-run", "public-conversation", 128_000);
  const runtime = prepareToolRuntime({
    options: { conversationId: "public-conversation", conversationMode: "work", messages: [],
      settings: {}, resolvedWorkspaceRoot: fixture.root, capabilities: { tools: [], toolIds: new Set(), mode: "work" } } as never,
    signal: new AbortController().signal,
    prepared: { threadId: "public-conversation", runId: "public-run", systemPrompt: "Main fixture", vendorConfig: {},
      tools: [toolRegistry.getById("read_file")!, toolRegistry.getById("write_file")!] } as never,
    sendBaseEvent: vi.fn(),
  });
  const spec = getAgentLoopBuiltinToolSpecs({ includeAgent: true, delegationCapabilities: runtime.delegationRouting?.capabilities });
  expect(spec.find(tool => tool.name === "delegate_agent")?.parameters?.properties?.capability).toMatchObject({ enum: ["researcher", "coder"] });
  expect(() => runtime.agentExecutor!({ agentId: "security-governance", prompt: "Not a capability" })).toThrow("AGENT_CAPABILITY_UNAVAILABLE");
  const offered = runtime.delegationRouting!.capabilities;
  expect(new Set(spec.find(tool => tool.name === "delegate_agent")?.parameters?.properties?.partner_id?.enum)).toEqual(new Set(ids));
  const invoke = (capability: "researcher" | "coder", objective: string, toolCallId: string, partner_id?: string) => {
    const intent = parseDelegationIntent({ capability, objective, done_when: "Return a brief result.", ...(partner_id ? { partner_id } : {}) }, offered, toolCallId);
    if (!intent) throw new Error("not offered");
    return runInTaskModelBudget(budget, () => runtime.agentExecutor!({ agentId: capability, prompt: objective, intent }));
  };
  for (const id of ["security-governance", "review", "ui-visual", "research"]) {
    expect(() => invoke("coder", "Wrong capability", "denied", id)).toThrow("not offered");
  }
  const sessions = new Map<string, string>();
  for (const capability of ["researcher", "coder"] as const) {
    for (const id of ordinary[capability]) {
      const result = await invoke(capability, `Public ${id} fixture`, "first-" + id, id);
      expect(result.status).toBe("completed");
      expect(result.agentId).toBe(id);
      expect(fixture.requests.at(-1)?.config.model).toBe("offline-" + id);
      expect(new TaskSessionStore(fixture.root).get(result.sessionId)?.agent).toMatchObject({id, savedModelProfileId:"saved-" + id});
      if (capability === "researcher") expect(fixture.requests.at(-1)?.request.tools?.some(t => t.name === "write_file")).toBe(false);
      sessions.set(id, result.sessionId);
    }
  }
  expect(new Set(sessions.values()).size).toBe(9);
  const again = await invoke("researcher", "Public follow-up", "fresh-researcher");
  expect(again.sessionId).toBe(sessions.get("research"));
  const store = getTaskSessionStore(fixture.root);
  const userTurns = store.get(again.sessionId)?.messages.filter(message => message.role === "user").map(message => message.content);
  expect(userTurns?.map(message => typeof message === "string" && JSON.parse(message.split("\n")[1]).objective))
    .toEqual(["Public research fixture", "Public follow-up"]);
  expect(fixture.requests.at(-1)?.request.messages[0]?.content).not.toContain(fixture.root);
  expect(fixture.requests.at(-1)?.request.messages.at(-1)).toMatchObject({
    role: "user", content: expect.stringMatching(/<runtime_context>[\s\S]*会话模式：work[\s\S]*<\/runtime_context>/u),
  });
  const restored = new TaskSessionStore(fixture.root);
  expect(restored.get(again.sessionId)?.agent?.savedModelProfileId).toBe("saved-research");
  expect(restored.get(again.sessionId)?.agent?.id).toBe("research");
  for (const { request, config } of fixture.requests) {
    expect(ids.some(id => config.model === "offline-" + id)).toBe(true);
    expect(request.tools?.map(tool => tool.name)).not.toEqual(expect.arrayContaining(["delegate_agent"]));
    for (const blocked of ["task", "delegate_agent", "ask_user", "confirm_uncertain_effect", "enter_plan_mode"]) {
      expect(request.tools?.some(tool => tool.name === blocked)).toBe(false);
    }
  }
});
