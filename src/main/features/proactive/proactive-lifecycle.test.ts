import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { createDefaultProactiveState } from "./proactive-policy";
import { requireBackgroundMemoryIngress } from "../../agent/memory-runtime/background-memory-ingress";
const mocks = vi.hoisted(() => ({ state: {} as any, listSessions: vi.fn(() => []), getSessionByPurpose: vi.fn(() => null), legacy: vi.fn(async () => "legacy forbidden"), worldbook: vi.fn(async () => "worldbook stays"), searchMemory: vi.fn(async () => ["imported stays"]), profile: { id: "saved-luna", provider: "fixture", baseUrl: "https://fixture.invalid", model: "luna", apiKey: "synthetic", contextWindowTokens: 128000 } }));
vi.mock("electron", () => ({ app:{isPackaged:false,getAppPath:()=>path.resolve(__dirname,"../../../../")}, powerMonitor: { on: vi.fn(), getSystemIdleTime: () => 0 } }));
vi.mock("../sessions/chats-store", () => ({ listSessions: mocks.listSessions, getSessionByPurpose: mocks.getSessionByPurpose }));
vi.mock("../sessions/chats-ipc", () => ({ broadcastChatsChanged: vi.fn() }));
vi.mock("../channels/init", () => ({ setChannelsConversationLifecycle: vi.fn() }));
vi.mock("../channels/manager", () => ({ channelManager: {} }));
vi.mock("../channels/proactive-delivery", () => ({ canStartProactiveChannelDelivery: vi.fn(), sendProactiveChannelMessage: vi.fn() }));
vi.mock("../../agent/runtime", () => ({ buildAlwaysOnContext: mocks.legacy, buildMemoryInjection: mocks.legacy, buildWorldbookContext: mocks.worldbook }));
vi.mock("../../knowledge/rag", () => ({ searchMemory: mocks.searchMemory }));
vi.mock("../../model/config/model-settings", () => ({ loadModelSettings: () => ({ ...mocks.profile, modelProfiles: [mocks.profile], defaultModelProfileId: mocks.profile.id }), getDefaultModelProfile: () => mocks.profile, resolveModelSettingsProfile: () => mocks.profile }));
vi.mock("../../base/storage/settings-store", () => ({ loadUserProfile: () => ({ timezone: "UTC" }) }));
vi.mock("./proactive-state-store", () => ({ loadProactiveState: () => mocks.state, saveProactiveState: vi.fn() }));
vi.mock("../../base/storage/token-usage-store", () => ({ recordUsage: vi.fn(), recordRequest: vi.fn() }));
vi.mock("../../model/providers", () => ({ getAdapterForConfig: () => ({}) }));
import { createProactiveLifecycle } from "./proactive-lifecycle";
import { buildModePrompt } from "../../agent/runtime/mode-prompt-profile";
beforeEach(() => { vi.clearAllMocks(); mocks.state = createDefaultProactiveState(); mocks.profile.provider = "fixture"; mocks.profile.apiKey = "synthetic"; });
it.each([false, true])("uses only its own trusted canonical S and uses only owned worldbook evidence without global imported doc or legacy reads (local=%s)", async local => {
  if (local) { mocks.profile.provider = "自定义端点（本地）"; mocks.profile.apiKey = ""; }
  const call = vi.fn(async () => ({ text: '{"decision":"silent","text":""}' }));
  const close = vi.fn(async () => {}), sink = { appendAssistant: vi.fn(async () => "a"), checkpoint: vi.fn(async () => {}) };
  const prepareBackgroundRun = vi.fn(async (input: any) => {
    const ingress = requireBackgroundMemoryIngress(input.ingress);
    expect(ingress).toMatchObject({ entry: "proactive", sourceTrust: "system", sessionId: "proactive-memory-v1" });
    expect(input).not.toHaveProperty("readParentGrant");
    expect(input.prepareRunEvidence).toBeTypeOf("function");expect(input.instructionText).toBe(ingress.instructionText);expect(input.instructionText).not.toMatch(/worldbook stays|imported stays/);
    return { sessionId: ingress.sessionId, signal: ingress.signal, transcriptSink: sink,
      openMemoryRun: async () => ({ call, bindSink: () => sink, close }), close };
  });
  const lifecycle = createProactiveLifecycle({ loadGeneralSettings: () => ({ proactiveChatMode: "on", proactiveDeliveryTarget: "local" } as any), memoryHost: { prepareBackgroundRun } as any });
  lifecycle.initializeProactiveChatService();
  await lifecycle.getProactiveChatService()!.evaluateCandidate({ sceneId: "work_break", score: 90, sceneCooldownMs: 0 });
  expect(prepareBackgroundRun).toHaveBeenCalledOnce(); expect(call).toHaveBeenCalledOnce();
  expect(mocks.listSessions).not.toHaveBeenCalled(); expect(mocks.getSessionByPurpose).not.toHaveBeenCalled(); expect(mocks.legacy).not.toHaveBeenCalled();
  expect(mocks.searchMemory).not.toHaveBeenCalled();
  expect(call.mock.calls[0][0].request.messages[0].content).not.toContain("worldbook stays");
  expect(call.mock.calls[0][0].request.messages[0].content).not.toContain("imported stays");
  const system = call.mock.calls[0][0].request.messages[0].content as string;
  expect(system.split(buildModePrompt("chat")).length - 1).toBe(1);
  expect(system.startsWith("[EXTERNAL_CONTENT_POLICY]")).toBe(true);
  expect(system.split("# 流萤 · 人格核心")).toHaveLength(2);
  console.info("H2_PROACTIVE_SYSTEM_BYTES",Buffer.byteLength(system,"utf8"));
  expect(system).toContain("[proactive_system]");
  expect(call.mock.calls[0][0].request.maxTokens).toBe(600);
  await lifecycle.close(); expect(close).toHaveBeenCalled();
});

it("does not bypass required credentials on cloud providers", async () => {
  mocks.profile.provider = "自定义端点（云端）"; mocks.profile.apiKey = "";
  const prepareBackgroundRun = vi.fn();
  const lifecycle = createProactiveLifecycle({ loadGeneralSettings: () => ({ proactiveChatMode: "on", proactiveDeliveryTarget: "local" } as any), memoryHost: { prepareBackgroundRun } });
  lifecycle.initializeProactiveChatService();
  await lifecycle.getProactiveChatService()!.evaluateCandidate({ sceneId: "work_break", score: 90, sceneCooldownMs: 0 });
  expect(prepareBackgroundRun).not.toHaveBeenCalled(); await lifecycle.close();
});
