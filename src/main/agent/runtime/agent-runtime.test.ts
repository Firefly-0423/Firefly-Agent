import {p24FixtureWire} from "../../model/providers/p24-wire.test-support";
import { composePromptLayers } from "../../model/prompt/prompt-layers";
import { buildAgentLoopPromptLayers } from "./adapter/prompt-builder";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ScheduledTask } from "../../platform/schedule/schedule-types";
import { createAgentRuntime, type AgentRuntimeDeps } from "./agent-runtime";
import * as builders from "./build-options";
import { exactly } from "../../../shared/testing/error-code.test-support";
import {createWorkspaceBindingOwner} from "../../features/sessions/workspace-binding-owner";
import {fixtureWorkspace,selectFixtureWorkspace,captureFixtureWorkspace} from "../../features/sessions/retrieval-fixture-grants.test-support";

const effects = vi.hoisted(() => ({ finish: vi.fn(), legacy: vi.fn(), worldbook: vi.fn(), write: vi.fn(), root: "" }));
vi.mock("electron", () => ({ app: { getPath: () => effects.root } }));
vi.mock("./environment", async original => ({ ...await original<typeof import("./environment")>(), buildEnvironmentContext: () => "CALENDAR_ENVIRONMENT" }));
vi.mock("./build-options", async (original) => ({ ...await original<typeof import("./build-options")>(), onAgentRunFinished: effects.finish }));
vi.mock("./index", async (original) => ({ ...await original<typeof import("./index")>(), buildAlwaysOnContext: effects.legacy, buildWorldbookContext: effects.worldbook, scheduleMemoryWrite: effects.write }));
const directories: string[] = [];
function temporary() { const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenda-runtime-")); directories.push(root); return root; }
const savedSettings = () => ({ mode: "manual", provider: "", model: "", baseUrl: "", apiKey: "", multimodal: false, perProvider: {}, modelProfiles: [{ id: "calendar-profile", provider: "Calendar provider", baseUrl: "https://calendar-profile.invalid/v1", model: "calendar-model", apiKey: "calendar-profile-key", explicitTransport: "anthropic" }] });
function dependencies(patch: Partial<AgentRuntimeDeps> = {}): AgentRuntimeDeps {
  return {
    loadModelSettings: savedSettings, loadGeneralSettings: () => ({ skillModeOverrides: { chat: ["calendar-skill"] } }), loadUserProfile: () => ({}),
    toolRegistry: { getEnabledTools: vi.fn(() => []), getEnabledToolsForMode: vi.fn(() => []) },
    getStickerEmbeddingIndex: () => undefined, getEmbeddingProvider: () => undefined,
    socialContextScheduler: { schedule: vi.fn() }, chatsStore: { getWorkspaceBinding: vi.fn(() => ({ workspaceRoot: "E:/calendar-workspace", displayName: "Calendar", boundAt: 84 })) },
    socialAtomStore: { listActive: vi.fn(() => []) }, buildPluginPromptContext: vi.fn(async () => "[CALENDAR_PLUGIN]"),
    publishPluginHostEvent: vi.fn(async () => {}), ...patch,
  } as unknown as AgentRuntimeDeps;
}
const context = { source: "desktop" as const, mode: "chat" as const, conversationId: "calendar-session", runId: "calendar-run" };
const result = { reply: "Tuesday is available", toolResults: [] };
const stubOptions = () => ({ settings: { provider: "Calendar", baseUrl: "https://calendar.invalid", model: "calendar-model", apiKey: "calendar-key", contextWindowTokens: 256_000 }, messages: [], timeoutMs: 0, toolSystemContent: "", soulSystemBaseContent: "" });
const task = (patch: Partial<ScheduledTask> = {}) => ({ id: "calendar-task", title: "Read the calendar", prompt: "Find Tuesday appointments", enabled: true, schedule: { type: "daily", time: "08:30" }, nextFireAt: null, toolMode: "disabled", allowedToolIds: [], createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", ...patch }) as ScheduledTask;
const sRequest = { model: "calendar-model", messages: [], maxTokens: 160, stream: true };
const sTarget = (conversationId: string) => ({ conversationId, runId: "calendar-run", userTurnId: "calendar-user", assistantTurnId: "calendar-answer", sink: {} as any, isCurrent: () => true, onEvent: () => {} });
beforeEach(() => {
  effects.finish.mockReset().mockResolvedValue({ sticker: null });
  effects.legacy.mockReset().mockResolvedValue("[CALENDAR_LEGACY]");
  effects.worldbook.mockReset().mockResolvedValue("[CALENDAR_WORLDBOOK]");
});
afterEach(async () => {
  effects.root = "";
  vi.restoreAllMocks(); vi.unstubAllEnvs(); directories.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

describe("Runtime completion notifications", () => {
  it("does not notify plugins or invoke post-turn effects for a local memory forget settlement", async () => {
    const publish=vi.fn(async()=>{}),runtime=createAgentRuntime(dependencies({publishPluginHostEvent:publish}));
    await expect(runtime.onRunFinished({...result,localSettlement:"memory-forget",terminal:{status:"success",externalEffectsMayContinue:false}},
      "Forget my reply language",context)).resolves.toEqual({sticker:null});
    expect(effects.finish).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
  it("publishes only turn metadata after successful effects without waiting for plugin listeners", async () => {
    let release!: () => void;
    const listener = new Promise<void>((resolve) => { release = resolve; });
    const publish = vi.fn(() => listener), runtime = createAgentRuntime(dependencies({ publishPluginHostEvent: publish }));
    await expect(runtime.onRunFinished(result, "Read my calendar", context)).resolves.toEqual({ sticker: null });
    expect(publish).toHaveBeenCalledWith("turn:completed", context); release();
    const channel = { source: "channel" as const, mode: "chat" as const, conversationId: "calendar-channel", channel: "wechat" };
    await runtime.onRunFinished(result, "Read my calendar", channel);
    expect(publish).toHaveBeenCalledWith("turn:completed", channel);
  });

  it.each(["runtime_error", "cancelled", "timeout"] as const)("does not announce a completed turn for %s", async (status) => {
    const publish = vi.fn(async () => {});
    const failedResult = { ...result, terminal: { status, reason: "Calendar interrupted", externalEffectsMayContinue: true } };
    effects.finish.mockResolvedValueOnce({ sticker: "calendar-sticker" });
    await expect(createAgentRuntime(dependencies({ publishPluginHostEvent: publish })).onRunFinished(failedResult, "Read my calendar", context))
      .resolves.toEqual({ sticker: "calendar-sticker" });
    expect(effects.finish).toHaveBeenCalledWith(failedResult, "Read my calendar", expect.any(Object), undefined, "calendar-session");
    expect(publish).not.toHaveBeenCalled();
  });

  it("propagates host effect failures and isolates plugin publication failures", async () => {
    const publish = vi.fn(async () => {}), runtime = createAgentRuntime(dependencies({ publishPluginHostEvent: publish }));
    effects.finish.mockRejectedValueOnce(Error("Calendar finalization failed"));
    await expect(runtime.onRunFinished(result, "Read my calendar", context)).rejects.toThrow("Calendar finalization failed");
    expect(publish).not.toHaveBeenCalled();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    publish.mockRejectedValueOnce(Error("Calendar listener failed"));
    await expect(runtime.onRunFinished(result, "Read my calendar", context)).resolves.toEqual({ sticker: null });
    await expect.poll(() => warning.mock.calls.length).toBe(1);
  });
});

describe("Run-finish dependency assembly", () => {
  it("hands the sticker matcher the embedding provider and index untouched, and reports no match for an empty index", async () => {
    const embed = vi.fn(async () => [0, 1]), provider = { name: "calendar-vectors", dims: 2, embed };
    await createAgentRuntime(dependencies({ getEmbeddingProvider: () => provider, getStickerEmbeddingIndex: () => [] } as never)).onRunFinished(result, "Read my calendar", context);
    const supplied = effects.finish.mock.calls[0][2] as builders.OnRunFinishedDeps;
    expect(supplied.getEmbeddingProvider()).toBe(provider);
    const loaded=await supplied.getStickerEmbeddingIndex?.();
    expect(loaded).toEqual([]);
    await expect(supplied.matchSticker("Tuesday is available", supplied.getEmbeddingProvider(), loaded, 0.55)).resolves.toBeNull();
    expect(embed).not.toHaveBeenCalled();
  });
});

describe("Options dependency assembly", () => {
  async function capture(deps: AgentRuntimeDeps) {
    let observed!: builders.BuildOptionsDeps;
    vi.spyOn(builders, "buildAgentRunOptions").mockImplementation(async (_input, supplied) => { observed = supplied; return { options: stubOptions(), latestUserText: "Read my calendar" }; });
    const runtime = createAgentRuntime(deps), built = await runtime.buildOptions({} as never);
    return { observed, runtime, built };
  }
  it("forwards tool completion observers only when an event publisher is configured", async () => {
    const publish = vi.fn();
    const withObserver = await capture(dependencies({ publishToolFinished: publish }));
    expect(withObserver.built.options.onToolFinished).toBeTypeOf("function");
    const event = { toolId: "write_file", toolCallId: "calendar-call", runId: "calendar-run", status: "success", risk: "fs-write", durationMs: 28 } as const;
    withObserver.built.options.onToolFinished!(event); expect(publish).toHaveBeenCalledWith(event);
    expect((await createAgentRuntime(dependencies()).buildOptions({} as never)).options.onToolFinished).toBeUndefined();
  });
  it("does not supply a registry or injectors to the prompt builder", async () => {
    const {observed}=await capture(dependencies());
    expect(observed).not.toHaveProperty("skillRegistry");
    expect(observed).not.toHaveProperty("buildAutoInjectedSkillContext");
  });
  it("routes always-on context to the legacy or worldbook builder with the same query and history", async () => {
    const history = [{ role: "user", content: "Tuesday?" }];
    const legacy = await capture(dependencies());
    await expect(legacy.observed.buildAlwaysOnContext("Tuesday?", history)).resolves.toBe("[CALENDAR_LEGACY]");
    expect(effects.legacy).toHaveBeenCalledWith("Tuesday?", history); expect(effects.worldbook).not.toHaveBeenCalled();
    effects.legacy.mockClear();
    const worldbook = await capture(dependencies({ defaultMemory: true } as never));
    await expect(worldbook.observed.buildAlwaysOnContext("Tuesday?", history)).resolves.toBe("");
    expect(effects.worldbook).not.toHaveBeenCalled();expect(effects.legacy).not.toHaveBeenCalled();
  });
  it("normalizes history without a retired slash activation hook", async () => {
    const { observed } = await capture(dependencies());
    expect(observed.normalizeChatMessages("not a list" as never)).toEqual([]);
    expect(observed.normalizeChatMessages([{ role: "user", content: "Tuesday?" }, { role: "bogus", content: "kept as assistant" }]).map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(observed).not.toHaveProperty("resolveSlashActivation");
  });
  it("connects tool registries, workspace bindings, plugin prompts, social retrieval and image fallback", async () => {
    const deps = dependencies(), { observed } = await capture(deps);
    expect(observed).toBeDefined();
    observed.toolRegistry.getEnabled(); expect(deps.toolRegistry.getEnabledTools).toHaveBeenCalled();
    observed.toolRegistry.getEnabledToolsForMode("work"); expect(deps.toolRegistry.getEnabledToolsForMode).toHaveBeenCalledWith("work", undefined);
    observed.getWorkspaceBinding!("calendar-session"); expect(deps.chatsStore.getWorkspaceBinding).toHaveBeenCalledWith("calendar-session");
    await observed.buildPluginPromptContext!({ source: "desktop", mode: "chat" } as never);
    expect(deps.buildPluginPromptContext).toHaveBeenCalledWith({ source: "desktop", mode: "chat" });
    const social = await observed.buildChatSocialContext!({ conversationId: "calendar-session", query: "Tuesday plans" });
    expect(deps.socialAtomStore.listActive).toHaveBeenCalledWith("calendar-session", expect.any(Number));
    expect(social).toEqual({ contextBlock: "", retrievedAtoms: [] });
    const caption = await observed.captionImageForFallback!("calendar.png");
    expect(caption).toMatchObject({ ok: false }); expect((caption as { error: string }).error).toContain("不支持查看图片");
  });
  it("uses authoritative persisted transcript content in place of renderer history", async () => {
    effects.root = temporary();
    const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
    await getConversationTranscriptStore(effects.root).append("calendar-session", { id: "calendar-seed", kind: "user", turnId: "calendar-user", revision: 1, at: 84, payload: { text: "Canonical calendar request" } });
    const built = await createAgentRuntime(dependencies()).buildOptions({ sessionId: "calendar-session", useTranscriptContext: true, messages: [{ role: "user", content: "Obsolete renderer calendar" }] } as never);
    expect(built.options.cleanMessages).toContainEqual(expect.objectContaining({ content: "Canonical calendar request" }));
    expect(JSON.stringify(built.options.messages)).not.toContain("Obsolete renderer calendar");
  });
});

describe("Scheduled run assembly", () => {
  it("emits neither a catalog nor a legacy slash rule on either scheduled run path",async()=>{
    const deps=dependencies(); Object.defineProperty(deps,"skillRegistry",{get(){throw Error("retired registry");}});
    const runtime=createAgentRuntime(deps);
    for (const strictWorkspaceAuto of [true,false]) {
      const opts=await runtime.buildSchedulerOptions(task(),{strictWorkspaceAuto});
      const wire=p24FixtureWire(composePromptLayers(buildAgentLoopPromptLayers({...opts,conversationMode:"work"}),opts.messages).messages);
      expect(wire.messages[0].content).not.toContain("[firefly.skill.v1:"); expect(opts.toolSystemContent).toBe("");
    }
  });
  it("expands the saved profile and builds ordered work context with frozen mode and unlimited run duration", async () => {
    const deps = dependencies(), options = await createAgentRuntime(deps).buildSchedulerOptions(task());
    expect(options.settings).toMatchObject({ provider: "Calendar provider", baseUrl: "https://calendar-profile.invalid/v1", model: "calendar-model", apiKey: "calendar-profile-key", explicitTransport: "anthropic" });
    expect(options.messages).toEqual([{ role: "user", content: "Find Tuesday appointments" }]);
    expect(options.soulSystemBaseContent).not.toContain("[CALENDAR_LEGACY]");
    expect(options.soulSystemBaseContent).not.toContain("[CALENDAR_PLUGIN]");
    expect(options.toolSystemContent).not.toContain("[CALENDAR_PLUGIN]");
    expect(options.soulRuntimeContext).toContain("[CALENDAR_PLUGIN]");
    expect(options.runtimeEnvironmentContext).toBe("CALENDAR_ENVIRONMENT");
    expect(options.soulSystemBaseContent).not.toContain("CALENDAR_ENVIRONMENT");
    expect(deps.buildPluginPromptContext).toHaveBeenCalledWith({ source: "scheduler", mode: "work", userText: "Find Tuesday appointments" });
    expect(options.timeoutMs).toEqual(0); expect(options.onToolFinished).toBeUndefined();
  });
  it("omits skills in scheduled chat and forwards the configured tool observer", async () => {
    const publish = vi.fn(), deps = dependencies({ publishToolFinished: publish }), runtime = createAgentRuntime(deps);
    const options = await runtime.buildSchedulerOptions(task({ mode: "chat", prompt: "Read today's calendar" }));
    expect(deps.buildPluginPromptContext).toHaveBeenCalledWith({ source: "scheduler", mode: "chat", userText: "Read today's calendar" });
    expect(options.onToolFinished).toBeTypeOf("function");
    const event = { toolId: "run_shell", toolCallId: "calendar-call", runId: "calendar-run", status: "success", risk: "shell", durationMs: 28 } as const;
    options.onToolFinished!(event); expect(publish).toHaveBeenCalledWith(event);
  });
  it("requires saved profile identity for memory runs and forwards the lazy background host", async () => {
    const prepareBackgroundRun = vi.fn(), options = await createAgentRuntime(dependencies({ defaultMemory: { openRun: vi.fn(), prepareBackgroundRun } })).buildSchedulerOptions(task());
    expect(options).toHaveProperty("modelProfileId", "calendar-profile"); expect(options.backgroundMemory?.prepareBackgroundRun).toBeTypeOf("function");
    expect(prepareBackgroundRun).not.toHaveBeenCalled(); expect(options.prepareRunEvidence).toBeUndefined();
    const deps = dependencies({ defaultMemory: { openRun: vi.fn() }, loadModelSettings: () => ({ ...savedSettings(), modelProfiles: [] }) as any });
    await expect(createAgentRuntime(deps).buildSchedulerOptions(task())).rejects.toThrow(exactly("MEMORY_RUN_PROFILE_DENIED"));
  });
});

describe("Controlled Main S provisioning and session ownership", () => {
  it("never provisions or reads request properties while the feature is disabled", async () => {
    const createPort = vi.fn(() => { throw Error("Calendar provisioning forbidden"); });
    const runtime = createAgentRuntime(dependencies({ sContext: { createPort } }));
    const unreadable = new Proxy({}, { get() { throw Error("Calendar request read forbidden"); } });
    expect(createPort).not.toHaveBeenCalled();
    await expect(runtime.runSContext(unreadable as any)).rejects.toThrow(exactly("MEMORY_CONTEXT_RUNTIME_DISABLED"));
    expect(createPort).not.toHaveBeenCalled();
  });
  it("shares lazy provisioning and snapshots input before delivering it to the Main port", async () => {
    const run = vi.fn(async (_input: unknown) => ({ status: "sent" as const, requestDigest: "calendar-digest", result: "Calendar response" })), createPort = vi.fn(async () => ({ run }));
    const runtime = createAgentRuntime(dependencies({ sContext: { enabled: true, createPort } }));
    expect(createPort).not.toHaveBeenCalled();
    const input = { request: { ...sRequest, stream: false } };
    await Promise.all([runtime.runSContext(input), runtime.runSContext(input)]);
    expect(createPort).toHaveBeenCalledTimes(1); expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0]).toEqual({ ...input, signal: undefined }); expect(run.mock.calls[0][0]).not.toBe(input);
  });
  it("does no provisioning for a pre-aborted run and no sending after provisioning aborts", async () => {
    const pre = new AbortController(); pre.abort(); const noProvision = vi.fn();
    await expect(createAgentRuntime(dependencies({ sContext: { enabled: true, createPort: noProvision } })).runSContext({ signal: pre.signal } as any)).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
    expect(noProvision).not.toHaveBeenCalled();
    const abort = new AbortController(), run = vi.fn(), createPort = vi.fn(async () => { abort.abort(); return { run }; });
    const runtime = createAgentRuntime(dependencies({ sContext: { enabled: true, createPort } }));
    await expect(runtime.runSContext({ request: sRequest, signal: abort.signal })).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
    expect(run).not.toHaveBeenCalled(); expect(createPort).toHaveBeenCalledTimes(1);
    await expect(runtime.runSContext({ signal: abort.signal } as any)).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
    expect(createPort).toHaveBeenCalledTimes(1);
  });
  it("retains a provisioning failure without retrying or touching legacy model dependencies", async () => {
    const legacy = vi.fn(() => { throw Error("Calendar legacy path forbidden"); }), createPort = vi.fn(async () => { throw Error("Calendar provisioning refused"); });
    const runtime = createAgentRuntime(dependencies({ loadModelSettings: legacy, llmClient: { chat: legacy } as any, sContext: { enabled: true, createPort } }));
    for (let attempt = 0; attempt < 2; attempt++) await expect(runtime.runSContext({ request: sRequest })).rejects.toThrow("Calendar provisioning refused");
    expect(createPort).toHaveBeenCalledTimes(1); expect(legacy).not.toHaveBeenCalled();
  });
  it("isolates per-session ports and shares concurrent provisioning for the same session", async () => {
    const provisioned: string[] = [], sent: string[] = [];
    const runtime = createAgentRuntime(dependencies({ sContext: { enabled: true, createPort: async (scope) => {
      provisioned.push(scope?.conversationId ?? "unbound");
      return { run: async (input: any) => { sent.push(scope?.conversationId + ":" + input.stream.conversationId); return { status: "sent" as const, requestDigest: "calendar-digest", result: null }; } };
    } } }));
    await Promise.all(["calendar-blue", "calendar-gold", "calendar-blue"].map((session) => runtime.runSContext({ request: sRequest, stream: sTarget(session) })));
    expect(provisioned).toEqual(["calendar-blue", "calendar-gold"]);
    expect(sent.sort()).toEqual(["calendar-blue:calendar-blue", "calendar-blue:calendar-blue", "calendar-gold:calendar-gold"]);
  });
  it("prepares the exact session before dispatch and rejects missing or accessor session IDs", async () => {
    const provisioned: string[] = [];
    const runtime = createAgentRuntime(dependencies({ sContext: { enabled: true, streamRequest: () => sRequest, createPort: async (scope) => { provisioned.push(scope?.conversationId ?? "unbound"); return { run: async () => ({ status: "sent" as const, requestDigest: "calendar-digest", result: null }) }; } } }));
    await expect(runtime.buildOptions.prepareTranscript!({ mode: "chat", messages: [] } as any)).rejects.toThrow(exactly("MEMORY_CONTEXT_STREAM_TARGET_INVALID"));
    await expect(runtime.buildOptions.prepareTranscript!(Object.defineProperty({ mode: "chat", messages: [] }, "sessionId", { get() { throw Error("Calendar accessor forbidden"); } }) as any)).rejects.toThrow(exactly("MEMORY_CONTEXT_STREAM_TARGET_INVALID"));
    expect(provisioned).toEqual([]);
    await runtime.buildOptions.prepareTranscript!({ sessionId: "calendar-blue", mode: "chat", messages: [] });
    await runtime.runSContext({ request: sRequest, stream: sTarget("calendar-blue") });
    expect(provisioned).toEqual(["calendar-blue"]);
  });
  it("keeps a failed session from poisoning another session or silently retrying", async () => {
    const provisioned: string[] = [];
    const runtime = createAgentRuntime(dependencies({ sContext: { enabled: true, createPort: async (scope) => {
      provisioned.push(scope?.conversationId ?? "unbound");
      if (scope?.conversationId === "calendar-blue") throw Error("Calendar blue denied");
      return { run: async () => ({ status: "sent" as const, requestDigest: "calendar-digest", result: null }) };
    } } }));
    await expect(runtime.runSContext({ request: sRequest, stream: sTarget("calendar-blue") })).rejects.toThrow("Calendar blue denied");
    await expect(runtime.runSContext({ request: sRequest, stream: sTarget("calendar-gold") })).resolves.toMatchObject({ status: "sent" });
    await expect(runtime.runSContext({ request: sRequest, stream: sTarget("calendar-blue") })).rejects.toThrow("Calendar blue denied");
    expect(provisioned).toEqual(["calendar-blue", "calendar-gold"]);
  });
  it("bypasses legacy completion effects for controlled desktop turns and keeps metadata notifications", async () => {
    const publish = vi.fn(async () => {});
    const runtime = createAgentRuntime(dependencies({ publishPluginHostEvent: publish, sContext: { enabled: true, isControlledSession: (id) => id === context.conversationId, createPort: () => ({ run: vi.fn() }) } }));
    expect(await runtime.onRunFinished({ ...result, terminal: { status: "success", reason: "completed", externalEffectsMayContinue: false } }, "Calendar request", context)).toEqual({ sticker: null });
    expect(effects.finish).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith("turn:completed", context);
  });
});

describe("Ordinary Main memory and attachment authority", () => {
  it("defers Main run creation, retains worldbook context and sends the SMH completion policy", async () => {
    effects.root = temporary(); const openRun = vi.fn(), runtime = createAgentRuntime(dependencies({ defaultMemory: { openRun } }));
    const built = await runtime.buildOptions({ sessionId: "calendar-session", messages: [{ role: "user", content: "Read the calendar" }], mode: "chat", modelProfileId: "calendar-profile" } as never);
    expect(openRun).not.toHaveBeenCalled(); expect(built.options.openMemoryRun).toBeTypeOf("function");
    expect(effects.legacy).not.toHaveBeenCalled();expect(effects.worldbook).not.toHaveBeenCalled();
    expect(built.options.prepareRunEvidence).toBeUndefined();expect(built.options.soulRuntimeContext).not.toContain("[CALENDAR_WORLDBOOK]");
    const current = { ...built.options, runId: "calendar-run" }; await built.options.openMemoryRun!(current);
    expect(openRun).toHaveBeenCalledWith(current);
    effects.finish.mockResolvedValueOnce({ sticker: "calendar-sticker" });
    expect(await runtime.onRunFinished(result, "Calendar request", context)).toEqual({ sticker: "calendar-sticker" });
    expect(effects.finish.mock.calls[0][2]).toMatchObject({ personalMemoryMode: "smh" });
  });
  it("filters only retired personal-memory tools from both registry entry points", async () => {
    const tools = ["user_memory", "read_memory", "write_memory", "recall_history", "search_knowledge", "read_file"].map((id) => ({ id }));
    let observed!: builders.BuildOptionsDeps;
    vi.spyOn(builders, "buildAgentRunOptions").mockImplementation(async (_input, supplied) => { observed = supplied; return { options: stubOptions(), latestUserText: "Calendar request" }; });
    const deps = dependencies({ defaultMemory: { openRun: vi.fn() }, toolRegistry: { getEnabledTools: () => tools, getEnabledToolsForMode: () => tools } as any });
    await createAgentRuntime(deps).buildOptions({} as never);
    const expected = [{ id: "search_knowledge" }, { id: "read_file" }];
    expect(observed.toolRegistry.getEnabled()).toEqual(expected);
    expect(observed.toolRegistry.getEnabledToolsForMode("work")).toEqual(expected);
  });
  it("accepts attachment grants only from the separate Main build context", async () => {
    const { createMainAttachmentProjectionAuthority } = await import("../../memory/context/main-attachment-projection");
    const authority = createMainAttachmentProjectionAuthority();
    const grant = authority.issue({ sessionId: "calendar-session", userTurnId: "calendar-user", userRevision: 1, userText: "Calendar request", attachments: [{ kind: "image", name: "calendar.png", filePath: "/calendar/never-read.png", mime: "image/png" }], assertCurrent: () => {} });
    let observed!: builders.BuildOptionsDeps;
    vi.spyOn(builders, "buildAgentRunOptions").mockImplementation(async (_input, supplied) => { observed = supplied; return { options: stubOptions(), latestUserText: "Calendar request" }; });
    try {
      const runtime = createAgentRuntime(dependencies({ defaultMemory: { openRun: vi.fn() } }));
      await runtime.buildOptions({ attachmentGrant: grant } as never);
      expect(observed.attachmentGrant).toBeUndefined(); expect(observed.requireAttachmentGrant).toEqual(true);
      await runtime.buildOptions({} as never, { attachmentGrant: grant });
      expect(observed.attachmentGrant).toBe(grant); expect(observed.materializeAttachmentDocument).toBeTypeOf("function");
    } finally { await authority.close(); }
  });
});

it("carries the exact Main-resolved workspace scope through the real AGUI options wrapper", async () => {
  const root=fs.realpathSync.native(temporary()),authority=fixtureWorkspace("calendar-session","work",root);
  const deps = dependencies();
  const capture=vi.fn((id:string,mode:string)=>id==="calendar-session"&&mode==="work"?authority:null);
  deps.chatsStore.captureWorkspaceBindingForRun=capture;
  const result = await createAgentRuntime(deps).buildOptions({ sessionId: "calendar-session", mode: "work", executionMode: "work",
    messages: [{ role: "user", content: "Check calendar in its workspace" }] });
  expect(capture).toHaveBeenCalledWith("calendar-session","work");
  expect(deps.chatsStore.getWorkspaceBinding).not.toHaveBeenCalled();
  expect(result.options.resolvedWorkspaceRoot).toBe(root);
  expect(result.boundRunWorkspace).toEqual({workspaceRoot:authority.binding.workspaceRoot,boundAt:authority.binding.boundAt});
});

it("builds an ordinary run without granting local retrieval when the desktop owner is absent", async () => {
  const { chatsStore: _desktopOwner, ...withoutOwner } = dependencies();
  const runtime = createAgentRuntime(withoutOwner as AgentRuntimeDeps);
  const result = await runtime.buildOptions({ sessionId: "no-desktop-owner", mode: "work", executionMode: "work",
    messages: [{ role: "user", content: "Find Tuesday appointments" }] });
  expect(result.options.cleanMessages).toContainEqual(expect.objectContaining({ content: "Find Tuesday appointments" }));
  expect(result.options.localRetrieval).toBeUndefined();
  expect(result.options.resolvedWorkspaceRoot).toBeUndefined();
  expect(result.boundRunWorkspace).toBeUndefined();
});

it("does not promote missing-owner history or attachments into an ordinary non-controlled run",async()=>{
 const createPort=vi.fn(),selected=vi.fn(()=>false);
 const runtime=createAgentRuntime(dependencies({sContext:{enabled:true,isControlledSession:selected,createPort}}));
 const request={sessionId:"ordinary-other-profile",mode:"work" as const,executionMode:"work" as const,messages:[{role:"user" as const,content:"Find Tuesday appointments"}]};
 const ordinary=await runtime.buildOptions(request);
 expect(selected).toHaveBeenCalledWith(request.sessionId);
 expect(JSON.stringify(ordinary.options)).not.toContain("[CALENDAR_LEGACY]");
 expect(ordinary.options.cleanMessages).toContainEqual(expect.objectContaining({content:"Find Tuesday appointments"}));
 expect(effects.legacy).not.toHaveBeenCalled();
 await expect(runtime.buildOptions({...request,workDocuments:[{name:"quarterly data",path:"C:/synthetic/quarterly.txt"}]})).rejects.toThrow(exactly("MEMORY_ATTACHMENT_DENIED"));
 expect(createPort).not.toHaveBeenCalled();
});

it("retires the old desktop workspace grant after same-tick clear and rebind, without asking the old lease to observe the gap",async()=>{
 const folder=fs.realpathSync.native(temporary()),file=path.join(folder,"notes.md");fs.writeFileSync(file,"current workspace data");
 const owner=createWorkspaceBindingOwner();owner.created("same-tick","work",false);
 const bind=()=>selectFixtureWorkspace(owner,"same-tick",folder,10,"Bound");bind();
 let changed:(session:string)=>void=()=>{};
 const runtime=createAgentRuntime(dependencies({chatsStore:{getSessionKind:()=>({mode:"work"}),getWorkspaceBinding:(id:string)=>owner.peek(id),
   captureWorkspaceBindingForRun:(id:string,mode:string)=>captureFixtureWorkspace(owner,id,mode),
   onWorkspaceBindingChanged(listener:(session:string)=>void){changed=listener;return ()=>{};},
 } as unknown as AgentRuntimeDeps["chatsStore"]}));
 const request={sessionId:"same-tick",mode:"work" as const,executionMode:"work" as const,messages:[{role:"user" as const,content:"Find notes"}]};
 const old=(await runtime.buildOptions(request)).options.localRetrieval!;
 expect(old.assertCandidate("search_text",file)).toBe(true);
 changed("another-session");
 expect(old.assertCandidate("search_text",file)).toBe(true);
 expect(owner.begin(request.sessionId)).toBeDefined();changed(request.sessionId);
 bind();changed(request.sessionId);
 bind();changed(request.sessionId);
 expect(old.assertCandidate("search_text",file)).toBe(false);
 expect((await runtime.buildOptions(request)).options.localRetrieval!.assertCandidate("search_text",file)).toBe(true);
 owner.dispose();
});
it("uses only the current selected A for ordinary side files, without enabling Main history or granting B", async () => {
  vi.stubEnv(process.platform==="win32"?"USERPROFILE":"HOME",temporary());
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  const storage=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+temporary()],env:{},isPackaged:false,productionAppData:temporary()}));
  for(const dir of [storage.dataRoot,storage.sessionRoot,storage.logsRoot])fs.mkdirSync(dir,{recursive:true});effects.root=storage.dataRoot;
  const {EventEmitter}=await import("node:events");
  const {createActiveChatTargetRegistry}=await import("../../platform/interaction/active-chat-target");
  const {createSideChatOwner}=await import("../../platform/interaction/side-chat-owner");
  const {toolRegistry}=await import("../../tooling/registry/tool-registry");
  await import("../tools/fs-tools");
  const {evaluateGovernancePolicy}=await import("../governance/governance-engine");
  const {captureIssuedWorkspaceReadAuthority}=await import("../../tooling/registry/tool-context");
  const parentId="calendar-session",modelId="calendar-profile",root=fs.realpathSync.native(temporary());
  const file=path.join(root,"side-a.txt"),outside=path.join(temporary(),"outside.txt");
  fs.writeFileSync(file,"ordinary fixture");fs.writeFileSync(outside,"unselected fixture");
  const authority=fixtureWorkspace(parentId,"work",root);
  const sender=Object.assign(new EventEmitter(),{id:12,mainFrame:{},isDestroyed:()=>false}) as unknown as import("electron").WebContents;
  const targets=createActiveChatTargetRegistry();targets.setActive({sender,sessionId:parentId,mode:"work",rendererTargetId:"test-page"});
  const doc=new AbortController(),scope={},event={sender,senderFrame:sender.mainFrame};
  const owner=createSideChatOwner({targets,getChatWindow:()=>({webContents:sender,isDestroyed:()=>false}),
    readParent:()=>({id:parentId,mode:"work",modelProfileId:modelId,scope,selectionRevision:1}),
    readParentWorkspace:()=>({bindingId:authority.binding.bindingId!,root,current:authority.directoryCurrent}),
    parentFileAccessLevel:()=>"per-action",getDocumentSignal:()=>doc.signal,
    createTemporary:id=>({id:"test-private-side",mode:"chat",temporary:true,modelProfileId:id}),
    acquireModelLease:()=>({signal:doc.signal,release(){}}),onRevoked(){},onParentAuthorityChanged:()=>()=>{}});
  const lease=owner.open(event,parentId,"test-page"),tool=toolRegistry.getById("read_file")!;
  const {registerSearchTextTool}=await import("../tools/search-code-tools");registerSearchTextTool({native:"off"});
  const write=toolRegistry.getById("write_file")!,directory=toolRegistry.getById("list_dir")!,search=toolRegistry.getById("search_text")!,nativeTools=[tool,write,directory,search];
  const deps=dependencies({defaultMemory:{openRun:vi.fn()},toolRegistry:{getEnabledTools:()=>nativeTools,getEnabledToolsForMode:()=>nativeTools}} as never);
  deps.chatsStore.captureWorkspaceBindingForRun=()=>authority;
  const {options}=await createAgentRuntime(deps).buildOptions({sessionId:lease.sessionId,mode:"chat",executionMode:"chat",
    modelProfileId:modelId,workspaceBindingSessionId:null,useTranscriptContext:true,userTurnId:"u",assistantTurnId:"a",messages:[]},{sideChat:lease});
  const ctx={caller:"firefly" as const,userQuery:"",runId:"side-ordinary",conversationId:lease.sessionId,mode:"work" as const,
    workspaceAuthority:options.workspaceAuthority,localRetrieval:options.localRetrieval,signal:lease.signal,revalidateToolPermission:()=>true};
  const classify=(file:string)=>evaluateGovernancePolicy({tool,args:{path:file},toolContext:ctx,conversationId:lease.sessionId,
    fileAccessLevel:"per-action",getCurrentLevel:()=>"per-action"});
  expect(classify(file)).toMatchObject({verdict:"allow",ownerWorkspaceRead:true});
  expect(classify(outside).ownerWorkspaceRead).toBeUndefined();
  expect(captureIssuedWorkspaceReadAuthority(options.localRetrieval!,"read_file")).toBeUndefined();
  expect(options.prepareRunEvidence).toBeUndefined();expect(options.backgroundMemory).toBeUndefined();
  // Real product adapter, policy, dispatcher, and disk; only the global preference and OS window are fixture-owned.
  const permission=await import("../../platform/permission/permission");
  vi.spyOn(permission,"getCurrentLevel").mockReturnValue("per-action");
  const {prepareToolRuntime}=await import("./adapter/tool-runtime"),{dispatchToolCall}=await import("../loop/tool-dispatcher"),
    {ExecutionLedger}=await import("../loop/execution-ledger");
  const rt=prepareToolRuntime({options:{...options,runId:"side-ordinary"},prepared:{threadId:lease.sessionId,runId:"side-ordinary",
    systemPrompt:"fixture",vendorConfig:{},tools:options.tools,runStore:{}} as never,signal:lease.signal,sendBaseEvent:vi.fn()});
  const env={tools:nativeTools,toolContext:rt.toolContext,checkPermission:rt.checkPermission,executionLedger:new ExecutionLedger(),state:{uncertainEffects:[],todoItems:[]}};
  const r=await dispatchToolCall({id:"read",name:"read_file",arguments:JSON.stringify({path:file})},env);
  expect(r.outcome,r.message).toBe("success");expect(r.output).toContain("ordinary fixture");
  expect(r.retrievalCurrent?.()).toBe(true);
  const {readHistoricalReadProof}=await import("../loop/observe-retrieval");
  expect(readHistoricalReadProof(r)).toBeUndefined();
  const newFile=path.join(root,"new.txt");
  const action={id:"write",name:"write_file",arguments:JSON.stringify({path:newFile,content:"inside A"})};
  const w=await dispatchToolCall(action,env);expect(w.outcome,w.message).toBe("success");expect(fs.readFileSync(newFile,"utf8")).toBe("inside A");
  expect(await rt.checkPermission!("write_file",{path:outside,content:"out"})).toBe(false);
  const listing=await dispatchToolCall({id:"list",name:"list_dir",arguments:JSON.stringify({path:root})},env);
  expect(listing.outcome,listing.message).toBe("success");expect(listing.output).toContain("side-a.txt");expect(listing.retrievalCurrent?.()).toBe(true);
  const found=await dispatchToolCall({id:"search",name:"search_text",arguments:JSON.stringify({query:"ordinary fixture"})},env);
  expect(found.outcome,found.message).toBe("success");expect(found.output).toContain("ordinary fixture");expect(found.retrievalCurrent?.()).toBe(true);
  expect((await dispatchToolCall({id:"mixed",name:"search_text",arguments:JSON.stringify({query:"fixture",paths:[file,outside]})},env)).outcome).not.toBe("success");
  expect((await dispatchToolCall({id:"list-b",name:"list_dir",arguments:JSON.stringify({path:path.dirname(outside)})},env)).outcome).not.toBe("success");
  await owner.close(event,lease.key,"test-page");
  expect(await rt.checkPermission!("read_file",{path:file})).toBe(false);
  expect(r.retrievalCurrent?.()).toBe(false);expect(listing.retrievalCurrent?.()).toBe(false);expect(found.retrievalCurrent?.()).toBe(false);
  expect(classify(file).ownerWorkspaceRead).toBeUndefined();
});

it("三月七只按主进程标记使用独立模型，绑定丢失时拒绝回退", async () => {
  const authority = fixtureWorkspace("calendar-session","work",fs.realpathSync.native(temporary()));
  const saved = savedSettings();
  saved.modelProfiles.push({...saved.modelProfiles[0], id:"march",model:"march-model",apiKey:"march-key"});
  const deps = dependencies({ loadModelSettings: () => ({...saved, dedicatedModelProfiles:{"ui-visual":"march"}}) as any });
  deps.chatsStore.captureWorkspaceBindingForRun=vi.fn(()=>authority);
  const runtime=createAgentRuntime(deps);
  const input={sessionId:"calendar-session",mode:"work" as const,executionMode:"work" as const,modelProfileId:"calendar-profile",
    messages:[{role:"user" as const,content:"三月七，观察"}],desktopOperator:true};
  expect((await runtime.buildOptions(input)).options.settings.model).toBe("calendar-model");
  expect((await runtime.buildOptions(input,{desktopOperator:true})).options.settings).toMatchObject({model:"march-model",profileId:"march",apiKey:"march-key"});
  saved.modelProfiles.pop();
  await expect(runtime.buildOptions(input,{desktopOperator:true})).rejects.toThrow("AGENT_MODEL_PROFILE_NOT_FOUND");
});
