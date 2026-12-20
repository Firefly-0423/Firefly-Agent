import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { PLUGIN_TO_HOST_METHODS } from "../../../../shared/plugin-protocol";
import { createRpcEndpoint } from "../../../../shared/plugin-rpc";
import type { ChatRequest, ChatResponse } from "../../../model/providers/types";
import type { ModelSettings } from "../../../model/config/model-settings";

const model = vi.hoisted(() => ({
  root: "", requests: [] as ChatRequest[], responses: [] as ChatResponse[], level: "read-only",
}));
vi.mock("electron", () => ({ app: { getPath: () => model.root, isPackaged: false } }));
vi.mock("../../../platform/permission/permission", async actual => ({
  ...await actual<typeof import("../../../platform/permission/permission")>(),
  getCurrentLevel: () => model.level,
}));
vi.mock("../../../model/providers", async actual => ({
  ...await actual<typeof import("../../../model/providers")>(),
  streamChatWithSdk: async ({ request }: { request: ChatRequest }) => {
    model.requests.push(request);
    const next = model.responses.shift();
    if (!next) throw new Error("unexpected offline model request");
    return next;
  },
}));
vi.mock("../../../base/storage/token-usage-store", () => ({
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordRequest: vi.fn(), recordUsage: vi.fn(), recordPluginCall: vi.fn(),
}));

import { createPluginV2HostController } from "./plugin-v2-services";
import { saveModelSettings } from "../../../model/config/model-settings";
import { toolRegistry } from "../../../tooling/registry/tool-registry";

const profile = { id: "fixture", provider: "OpenRouter", model: "calendar-fixture", baseUrl: "http://127.0.0.1:1/v1",
  apiKey: "offline-calendar-fixture", explicitTransport: "openai" as const, contextWindowTokens: 128_000 };
const settings = { ...profile, modelProfiles: [profile], defaultModelProfileId: profile.id, chatRequestTimeoutSec: 3 } as ModelSettings;
const pluginId = "dev.fixture.calendar";
const sessionId = "calendar-session";
const task = "Compare calendar-week.txt and calendar-next-week.txt.";
const tool = (name: string, args: object, id = name): ChatResponse => ({
  text: "", toolCalls: [{ name, id, arguments: JSON.stringify(args) }], finishReason: "tool_calls", raw: {},
});
const answer = (text: string): ChatResponse => ({ text, toolCalls: [], finishReason: "stop", raw: {} });

beforeAll(async () => { await import("../../../agent/tools/fs-tools"); });
beforeEach(() => {
  model.root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-plugin-delegation-"));
  model.requests.length = 0;
  model.responses.length = 0;
  model.level = "read-only";
  vi.stubGlobal("fetch", async () => { throw new Error("network disabled in plugin acceptance"); });
  // The host tests are admitted with a synthetic in-memory profile, while the
  // child binding needs only the fixture ID and model. Do not open a credential vault.
  saveModelSettings({ ...settings, apiKey: "", modelProfiles: [{ ...profile, apiKey: "" }] });
});
afterEach(() => { vi.unstubAllGlobals(); fs.rmSync(model.root, { recursive: true, force: true }); });

function bindPlugin(mode: "work" | "code", granted: boolean, userRequest = task) {
  const workspace = path.join(model.root, "workspace");
  fs.mkdirSync(workspace);
  const calendarPath = path.join(workspace, "calendar-week.txt");
  fs.writeFileSync(calendarPath, "Calendar fixture: Monday at noon.");
  fs.writeFileSync(path.join(workspace, "calendar-next-week.txt"), "Calendar fixture: Tuesday at noon.");
  const session = { id: sessionId, title: "Calendar", mode, messages: [], createdAt: 1, updatedAt: 1,
    workspaceBinding: { workspaceRoot: workspace, displayName: "Calendar fixture", boundAt: 1 } };
  const controller = createPluginV2HostController({
    dataRoot: model.root, stateFile: path.join(model.root, "plugin-state.json"), scheduleStateFile: path.join(model.root, "schedules.json"),
    schedulerStore: { list: () => [], get: () => undefined, add: vi.fn(), update: vi.fn(), remove: vi.fn(), listHistory: () => [] } as never,
    llmClient: { chatNonStream: vi.fn() },
    buildRunOptions: async input => ({ latestUserText: userRequest, options: {
      conversationId: input.sessionId, resolvedWorkspaceRoot: workspace, settings: profile, timeoutMs: 3_000,
      permissionMode: "normal", messages: [{ role: "user", content: userRequest }],
      tools: [toolRegistry.getById("read_file")!, toolRegistry.getById("write_file")!],
      toolSystemContent: "", soulSystemBaseContent: "Offline calendar.",
    } }),
    loadModelSettings: () => settings, loadGeneralSettings: () => ({}),
    listSessions: () => [session], getSession: () => session,
    getActiveChatTarget: () => ({ sessionId, mode }), confirmFirstUse: async () => true,
    createHostManager: () => ({ start: vi.fn(), stop: vi.fn(), status: () => "stopped", call: vi.fn(), onStatusChange: () => () => {} }) as never,
  });
  controller.installPlugin({ schemaVersion: 1, id: pluginId, name: "Calendar fixture", version: "1.0.0",
    main: "index.js", permissions: ["model.run"] });
  controller.stateStore.enable(pluginId, { grantedPermissions: granted ? ["model.run"] : [] });
  controller.setModelRateLimit(pluginId, 1);
  let receiveAtHost = (_frame: unknown) => {}, receiveAtPlugin = (_frame: unknown) => {};
  const host = createRpcEndpoint({ post: frame => receiveAtPlugin(frame), onFrame: fn => { receiveAtHost = fn; return () => {}; } });
  const client = createRpcEndpoint({ post: frame => receiveAtHost(frame), onFrame: fn => { receiveAtPlugin = fn; return () => {}; } });
  const unbind = controller.hostServices.configureRpc(pluginId, host);
  return {
    calendarPath,
    async run(allowPartners: boolean) {
      const results: unknown[] = [];
      for await (const event of client.stream(PLUGIN_TO_HOST_METHODS.modelRun, { mode, allowPartners, sessionId, objective: userRequest })) results.push(event);
      return results;
    },
    cleanup() { unbind(); client.close(); host.close(); controller.dispose(); },
  };
}

it.each(["work", "code"] as const)("runs approved %s plugin delegation end to end without changing its host rate limit", async mode => {
  const plugin = bindPlugin(mode, true);
  try {
    model.responses.push(
      tool("delegate_agent", { capability: "researcher", objective: "Read calendar-week.txt", done_when: "Report the weekday." }),
      tool("read_file", { path: plugin.calendarPath }), answer("The calendar lists Monday."), answer("Calendar check complete."),
    );
    const events = await plugin.run(true);
    expect(model.requests).toHaveLength(4);
    expect(model.requests[0].tools?.some(entry => entry.name === "delegate_agent")).toBe(true);
    expect(model.requests[1].tools?.some(entry => entry.name === "write_file")).toBe(false);
    expect(JSON.stringify(model.requests[1].messages)).toContain("plugin-run-policy");
    expect(JSON.stringify(model.requests[2].messages)).toContain("Monday at noon");
    expect(JSON.stringify(model.requests[3].messages)).toContain("The calendar lists Monday.");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool.completed", tool: "delegate_agent", status: "succeeded" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "run.result", result: expect.objectContaining({ reply: "Calendar check complete." }) }));
    await expect(plugin.run(true)).rejects.toMatchObject({ code: "ERR_RATE_LIMITED" });
    expect(model.requests).toHaveLength(4);
  } finally { plugin.cleanup(); }
});

it("keeps an ordinary delegated read requiring per-action approval blocked for a plugin run", async () => {
  model.level = "per-action";
  const plugin = bindPlugin("code", true);
  try {
    model.responses.push(
      tool("delegate_agent", { capability: "researcher", objective: "Read calendar-week.txt", done_when: "Report its current status." }),
      tool("read_file", { path: plugin.calendarPath }), answer("Reading the calendar needs approval."), answer("No calendar file was read."),
    );
    await plugin.run(true);
    expect(model.requests).toHaveLength(4);
    const childResult = model.requests[2].messages.find(message => message.role === "tool")?.content;
    expect(childResult).toEqual(expect.stringContaining("permission_denied"));
    expect(childResult).not.toEqual(expect.stringContaining("Monday at noon"));
  } finally { plugin.cleanup(); }
});

it("keeps a granted plugin without partner opt-in in the main agent only", async () => {
  const plugin = bindPlugin("code", true);
  try {
    model.responses.push(answer("No partner requested."));
    await plugin.run(false);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0].tools?.some(entry => entry.name === "delegate_agent")).toBe(false);
  } finally { plugin.cleanup(); }
});

it("does not send a request for a plugin with no model.run grant even when it asks for partners", async () => {
  const plugin = bindPlugin("work", false);
  try {
    await expect(plugin.run(true)).rejects.toMatchObject({ code: "ERR_PERMISSION" });
    expect(model.requests).toEqual([]);
  } finally { plugin.cleanup(); }
});


it.each(["work", "code"] as const)("preserves opted-in %s plugin Researcher on a single-file read", async mode => {
  const plugin = bindPlugin(mode, true, "Read calendar-week.txt.");
  try {
    model.responses.push(
      tool("delegate_agent", { capability: "researcher", objective: "Read this week's calendar.", done_when: "Report its weekday." }),
      tool("read_file", { path: plugin.calendarPath }), answer("The calendar lists Monday."), answer("Calendar check complete."),
    );
    const events = await plugin.run(true);
    expect(model.requests[0].tools?.some(entry => entry.name === "delegate_agent")).toBe(true);
    expect(model.requests).toHaveLength(4);
    expect(JSON.stringify(model.requests[1].messages)).toContain("plugin-run-policy");
    expect(model.requests[1].tools?.map(tool => tool.name).sort()).toEqual(["read_file", "read_tool_result", "update_todo"]);
    expect(JSON.stringify(model.requests[2].messages)).toContain("Monday at noon");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool.completed", tool: "delegate_agent", status: "succeeded" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "run.result", result: expect.objectContaining({ reply: "Calendar check complete." }) }));
    await expect(plugin.run(true)).rejects.toMatchObject({ code: "ERR_RATE_LIMITED" });
  } finally { plugin.cleanup(); }
});

it.each([
  ["Change the value in calendar-config.mjs from 5 to 4.", false],
  ["Change calendar-week.txt from Monday to Tuesday.", true],
  ["Change the label in calendar-config.mjs.", true],
] as const)("keeps the previous plugin edit classification for %s", async (request, shouldOffer) => {
  const plugin = bindPlugin("code", true, request);
  try {
    // Classify the ordinary instruction without performing an actual edit.
    model.responses.push(answer("No edit in this fixture."));
    const events = await plugin.run(true);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0].tools?.some(entry => entry.name === "delegate_agent")).toBe(shouldOffer);
    expect(events).toContainEqual(expect.objectContaining({ type: "run.result", result: expect.objectContaining({ reply: "No edit in this fixture." }) }));
  } finally { plugin.cleanup(); }
});