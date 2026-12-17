import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLUGIN_TO_HOST_METHODS, PluginError } from "../../../../shared/plugin-protocol";
import { createRpcEndpoint } from "../../../../shared/plugin-rpc";
import type { ModelSettings } from "../../../model/config/model-settings";

const mocks = vi.hoisted(() => {
  type Subscriber = {
    next: (packet: any) => void;
    error: (err: unknown) => void;
    complete: () => void;
  };
  let nextRunFactory: ((options: any) => {
    lastResult?: { reply?: string };
    run: (sub: Subscriber) => () => void;
  }) | undefined;
  const agentInstances: Array<{ options: any; unsubscribed: boolean }> = [];
  const cancelPendingApprovalsForRun = vi.fn();

  class MockFireflyAgent {
    lastResult?: { reply?: string };
    constructor(public readonly config: unknown) {}
    runWithEvents(options: unknown) {
      const built = nextRunFactory?.(options) ?? {
        run: (sub: Subscriber) => {
          sub.complete();
          return () => {};
        },
      };
      this.lastResult = built.lastResult;
      const tracker = { options, unsubscribed: false };
      agentInstances.push(tracker);
      return {
        subscribe(sub: Subscriber) {
          const cleanup = built.run(sub);
          return {
            unsubscribe() {
              tracker.unsubscribed = true;
              cleanup();
            },
          };
        },
      };
    }
  }

  return {
    MockFireflyAgent,
    agentInstances,
    cancelPendingApprovalsForRun,
    setRunFactory(fn: typeof nextRunFactory) {
      nextRunFactory = fn;
    },
  };
});

vi.mock("../../../agent/runtime/firefly-agent", () => ({
  FireflyAgent: mocks.MockFireflyAgent,
}));

vi.mock("../../../platform/permission/permission", () => ({
  cancelPendingApprovalsForRun: mocks.cancelPendingApprovalsForRun,
}));

vi.mock("../../../base/storage/token-usage-store", () => ({
  recordRequest: vi.fn(),
  recordUsage: vi.fn(),
  recordPluginCall: vi.fn(),
}));

import { computePackageContentSha256 } from "../../../../plugins/v2/package/content-hash";
import * as packageInspector from "../../../../plugins/v2/package/content-hash";
import { createPluginV2HostController, mapPluginModelRunOutcome } from "./plugin-v2-services";

function createTestSettings(chatRequestTimeoutSec = 60): ModelSettings {
  return {
    provider: "OpenAI",
    baseUrl: "https://api.example.com/v1",
    model: "gpt-test",
    apiKey: "sk-test-secret",
    contextWindowTokens: 128_000,
    chatRequestTimeoutSec,
    stickerEnabled: false,
    stickerSize: "standard",
    stickerSimilarityThreshold: 0.55,
    rerankerMode: "none",
    modelProfiles: [
      {
        id: "default",
        provider: "OpenAI",
        baseUrl: "https://api.example.com/v1",
        model: "gpt-test",
        apiKey: "sk-test-secret",
      },
    ],
    defaultModelProfileId: "default",
  } as ModelSettings;
}

function createControllerFixture(opts: { chatRequestTimeoutSec?: number; buildRunOptions?: ReturnType<typeof vi.fn> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "firefly-plugin-v2-svc-"));
  const buildRunOptions = opts.buildRunOptions ?? vi.fn(async () => ({ options: { tools: [] } }));
  const controller = createPluginV2HostController({
    dataRoot: dir,
    stateFile: join(dir, "state.json"),
    scheduleStateFile: join(dir, "schedules.json"),
    schedulerStore: {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      listHistory: () => [],
    } as never,
    llmClient: { chatNonStream: vi.fn() },
    buildRunOptions: buildRunOptions as never,
    loadModelSettings: () => createTestSettings(opts.chatRequestTimeoutSec),
    loadGeneralSettings: () => ({}),
    listSessions: () => [],
    getSession: () => ({
      id: "s-1",
      mode: "work",
      title: "Work",
      createdAt: 1,
      updatedAt: 1,
      messages: [],
    }),
    getActiveChatTarget: () => ({ sessionId: "s-1", mode: "work" }),
    confirmFirstUse: async () => true,
    createHostManager: () => ({
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      status: vi.fn(() => "stopped" as const),
      call: vi.fn(),
      onStatusChange: () => () => {},
    }) as never,
  });

  controller.installPlugin({
    schemaVersion: 1,
    id: "dev.test.model",
    name: "Model Test",
    version: "1.0.0",
    main: "index.js",
    permissions: ["model.generate", "model.run"],
  });
  controller.stateStore.enable("dev.test.model", {
    grantedPermissions: ["model.generate", "model.run"],
  });

  let hostReceive: (v: unknown) => void = () => {};
  let pluginReceive: (v: unknown) => void = () => {};
  const hostRpc = createRpcEndpoint({
    post: (f) => pluginReceive(f),
    onFrame: (fn) => { hostReceive = fn; return () => {}; },
  });
  const clientRpc = createRpcEndpoint({
    post: (f) => hostReceive(f),
    onFrame: (fn) => { pluginReceive = fn; return () => {}; },
  });
  const unbind = controller.hostServices.configureRpc("dev.test.model", hostRpc);

  return {
    controller,
    clientRpc,
    buildRunOptions,
    cleanup: () => {
      unbind();
      clientRpc.close();
      hostRpc.close();
      controller.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("plugin-v2-services model.run (A2)", () => {
  beforeEach(() => {
    mocks.agentInstances.length = 0;
    mocks.cancelPendingApprovalsForRun.mockReset();
    mocks.setRunFactory(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    ["success", "completed"],
    ["cancelled", "cancelled"],
    ["timeout", "failed"],
    ["max_rounds", "failed"],
    ["runtime_error", "failed"],
    ["other_non_success", "failed"],
    [undefined, "failed"],
  ] as const)("maps RUN_FINISHED status %s to outcome %s", async (status, expectedOutcome) => {
    expect(mapPluginModelRunOutcome(status)).toBe(expectedOutcome);

    const fixture = createControllerFixture();
    try {
      mocks.setRunFactory(() => ({
        lastResult: { reply: "final" },
        run(sub) {
          sub.next({ type: "RUN_STARTED" });
          sub.next({ type: "RUN_FINISHED", result: status === undefined ? {} : { status } });
          sub.complete();
          return () => {};
        },
      }));

      const events: Array<{ type: string; outcome?: string }> = [];
      for await (const chunk of fixture.clientRpc.stream<{ type: string; outcome?: string }>(
        PLUGIN_TO_HOST_METHODS.modelRun,
        { objective: "check status", mode: "work", sessionId: "s-1" },
      )) {
        events.push(chunk);
      }

      const ended = events.find((e) => e.type === "run.ended");
      expect(ended?.outcome).toBe(expectedOutcome);
    } finally {
      fixture.cleanup();
    }
  });

  it("reports each tool's real outcome (succeeded / failed / unknown / not_executed) once per call", async () => {
    const fixture = createControllerFixture();
    try {
      const outcomes = [["c1", "success"], ["c2", "failure"], ["c3", "unknown"], ["c4", "not_executed"]] as const;
      mocks.setRunFactory((options: { onToolFinished?: (event: unknown) => void }) => ({
        lastResult: { reply: "done" },
        run(sub) {
          sub.next({ type: "RUN_STARTED" });
          for (const [id, status] of outcomes) {
            sub.next({ type: "TOOL_CALL_START", toolCallId: id, toolCallName: `tool_${id}` });
            options.onToolFinished?.({ runId: "r", toolCallId: id, toolId: `tool_${id}`, status, risk: "safe" });
            // The AG-UI result event folds unknown/not_executed into "failed"; it must not produce a second report.
            sub.next({ type: "TOOL_CALL_RESULT", toolCallId: id, status: status === "success" ? "success" : "failed" });
          }
          sub.next({ type: "RUN_FINISHED", result: { status: "completed" } });
          sub.complete();
          return () => {};
        },
      }));
      const completed: Array<{ callId: string; tool: string; status: string }> = [];
      for await (const chunk of fixture.clientRpc.stream<{ type: string; callId: string; tool: string; status: string }>(
        PLUGIN_TO_HOST_METHODS.modelRun,
        { objective: "tools", mode: "work", sessionId: "s-1" },
      )) {
        if (chunk.type === "tool.completed") completed.push({ callId: chunk.callId, tool: chunk.tool, status: chunk.status });
      }
      expect(completed).toEqual([
        { callId: "c1", tool: "tool_c1", status: "succeeded" },
        { callId: "c2", tool: "tool_c2", status: "failed" },
        { callId: "c3", tool: "tool_c3", status: "unknown" },
        { callId: "c4", tool: "tool_c4", status: "not_executed" },
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it.each([
    [undefined, false],
    [false, false],
    [true, true],
  ] as const)("starts a plugin run without the desktop memory run and with allowPartners=%s -> allowDelegation=%s", async (allowPartners, delegation) => {
    const openMemoryRun = vi.fn();
    const buildRunOptions = vi.fn(async () => ({ options: { tools: [{ id: "delegate_agent" }, { id: "read_file" }], openMemoryRun, controlledResponses: vi.fn() } }));
    const fixture = createControllerFixture({ buildRunOptions });
    try {
      mocks.setRunFactory(() => ({ lastResult: { reply: "ok" }, run(sub) { sub.complete(); return () => {}; } }));
      for await (const _chunk of fixture.clientRpc.stream(
        PLUGIN_TO_HOST_METHODS.modelRun,
        { objective: "plan", mode: "work", sessionId: "s-1", ...(allowPartners === undefined ? {} : { allowPartners }) },
      )) { /* drain */ }
      const options = mocks.agentInstances.at(-1)?.options as Record<string, unknown>;
      expect(options).not.toHaveProperty("openMemoryRun");
      expect(options).not.toHaveProperty("controlledResponses");
      expect(options.allowDelegation).toBe(delegation);
      expect(options.approvals).toBe("refuse");
      expect(options.usagePluginId).toBe("dev.test.model");
      expect((options.tools as Array<{ id: string }>).map((tool) => tool.id)).toEqual(delegation ? ["delegate_agent", "read_file"] : ["read_file"]);
      expect(openMemoryRun).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });

  it.each([
    ["chat", "chat"],
    ["work", "work"],
    ["code", "work"],
  ] as const)("runs a %s request with that conversationMode and executionMode=%s", async (mode, executionMode) => {
    // Production buildRunOptions returns no conversationMode; the plugin host must set it like the desktop does.
    const buildRunOptions = vi.fn(async () => ({ options: { tools: [] } }));
    const fixture = createControllerFixture({ buildRunOptions });
    try {
      mocks.setRunFactory(() => ({ lastResult: { reply: "ok" }, run(sub) { sub.complete(); return () => {}; } }));
      for await (const _chunk of fixture.clientRpc.stream(
        PLUGIN_TO_HOST_METHODS.modelRun,
        { objective: "plan", mode, sessionId: "s-1" },
      )) { /* drain */ }
      const options = mocks.agentInstances.at(-1)?.options as Record<string, unknown>;
      expect({ conversationMode: options.conversationMode, executionMode: options.executionMode })
        .toEqual({ conversationMode: mode, executionMode });
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects immediately without starting agent when signal is already aborted", async () => {
    const buildRunOptions = vi.fn(async () => ({ options: { tools: [] } }));
    const fixture = createControllerFixture({ buildRunOptions });
    try {
      const ac = new AbortController();
      ac.abort();

      const iter = fixture.clientRpc.stream(
        PLUGIN_TO_HOST_METHODS.modelRun,
        { objective: "should not start", mode: "work", sessionId: "s-1" },
        { signal: ac.signal },
      )[Symbol.asyncIterator]();

      await expect(iter.next()).rejects.toMatchObject({ code: "ERR_CANCELLED" });
      expect(buildRunOptions).not.toHaveBeenCalled();
      expect(mocks.agentInstances).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  it("does not start agent if signal aborts while buildRunOptions is resolving", async () => {
    let resolveBuild!: (value: { options: { tools: [] } }) => void;
    const buildRunOptions = vi.fn(
      () => new Promise<{ options: { tools: [] } }>((resolve) => { resolveBuild = resolve; }),
    );
    const fixture = createControllerFixture({ buildRunOptions });
    try {
      const ac = new AbortController();
      const iter = fixture.clientRpc.stream(
        PLUGIN_TO_HOST_METHODS.modelRun,
        { objective: "abort during build", mode: "work", sessionId: "s-1" },
        { signal: ac.signal },
      )[Symbol.asyncIterator]();

      const nextPromise = iter.next();
      await vi.waitFor(() => expect(buildRunOptions).toHaveBeenCalledTimes(1));
      ac.abort();
      resolveBuild({ options: { tools: [] } });

      await expect(nextPromise).rejects.toMatchObject({ code: "ERR_CANCELLED" });
      expect(mocks.agentInstances).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  it("removes abort listener on both completion and error", async () => {
    const fixture = createControllerFixture();
    const activeListeners = new Map<EventTarget, Set<EventListenerOrEventListenerObject>>();
    const origAdd = AbortSignal.prototype.addEventListener;
    const origRemove = AbortSignal.prototype.removeEventListener;
    vi.spyOn(AbortSignal.prototype, "addEventListener").mockImplementation(function (this: AbortSignal, type, listener, opts) {
      if (type === "abort" && listener) {
        const set = activeListeners.get(this) ?? new Set();
        set.add(listener);
        activeListeners.set(this, set);
      }
      return origAdd.call(this, type, listener, opts);
    });
    vi.spyOn(AbortSignal.prototype, "removeEventListener").mockImplementation(function (this: AbortSignal, type, listener, opts) {
      if (type === "abort" && listener) {
        activeListeners.get(this)?.delete(listener);
      }
      return origRemove.call(this, type, listener, opts);
    });

    try {
      // 1. Completion removes abort listener
      mocks.setRunFactory(() => ({
        lastResult: { reply: "ok" },
        run(sub) {
          sub.next({ type: "RUN_FINISHED", result: { status: "success" } });
          sub.complete();
          return () => {};
        },
      }));

      for await (const _chunk of fixture.clientRpc.stream(
        PLUGIN_TO_HOST_METHODS.modelRun,
        { objective: "complete cleanly", mode: "work", sessionId: "s-1" },
      )) {
        // drain
      }
      for (const set of activeListeners.values()) {
        expect(set.size).toBe(0);
      }

      // 2. Error removes abort listener
      mocks.setRunFactory(() => ({
        run(sub) {
          sub.error(new PluginError("ERR_INTERNAL", "boom"));
          return () => {};
        },
      }));
      const errIter = fixture.clientRpc.stream(
        PLUGIN_TO_HOST_METHODS.modelRun,
        { objective: "fail cleanly", mode: "work", sessionId: "s-1" },
      )[Symbol.asyncIterator]();
      await expect(errIter.next()).rejects.toMatchObject({ code: "ERR_INTERNAL" });

      for (const set of activeListeners.values()) {
        expect(set.size).toBe(0);
      }
    } finally {
      fixture.cleanup();
    }
  });
});

function sseFrame(text: string): Uint8Array {
  return new TextEncoder().encode(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
  );
}

describe("plugin-v2-services model.generate stream (A3)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("throws ERR_CANCELLED on mid-stream abort without duplicating already-pushed deltas", async () => {
    const fixture = createControllerFixture();
    try {
      let emitSecondChunk!: () => void;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(sseFrame("Hello world from stream! "));
          emitSecondChunk = () => controller.enqueue(sseFrame("World"));
        },
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));

      const ac = new AbortController();
      const iter = fixture.clientRpc.stream<{ delta: string }>(
        PLUGIN_TO_HOST_METHODS.modelGenerate,
        { prompt: "hi", stream: true },
        { signal: ac.signal, timeoutMs: 200_000 },
      )[Symbol.asyncIterator]();

      const first = await iter.next();
      expect(first.done).toBe(false);
      const emittedFirst = (first.value as { delta: string }).delta;
      expect(emittedFirst.length).toBeGreaterThan(0);

      const pendingSecond = iter.next();
      ac.abort();
      await expect(pendingSecond).rejects.toMatchObject({ code: "ERR_CANCELLED" });
      expect(typeof emitSecondChunk).toBe("function");
    } finally {
      fixture.cleanup();
    }
  });

  it("turns an in-stream provider error into ERR_UNAVAILABLE without leaking the upstream message", async () => {
    const fixture = createControllerFixture();
    try {
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(sseFrame("partial answer "));
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: "upstream overloaded sk-secret-1234" } })}\n\n`));
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
      const received: string[] = [];
      const run = async () => {
        for await (const chunk of fixture.clientRpc.stream<{ delta: string }>(PLUGIN_TO_HOST_METHODS.modelGenerate, { prompt: "hi", stream: true })) {
          received.push(chunk.delta);
        }
      };
      const error = await run().then(() => undefined, (err: unknown) => err as { code?: string; message?: string });
      expect(error).toMatchObject({ code: "ERR_UNAVAILABLE" });
      expect(error?.message).not.toContain("overloaded");
      expect(error?.message).not.toContain("sk-secret");
    } finally {
      fixture.cleanup();
    }
  });

  it("converts fetch network errors to ERR_UNAVAILABLE with retryable: true", async () => {
    const fixture = createControllerFixture();
    try {
      vi.stubGlobal("fetch", vi.fn(async () => {
        throw new TypeError("socket hang up");
      }));

      const iter = fixture.clientRpc.stream<{ delta: string }>(
        PLUGIN_TO_HOST_METHODS.modelGenerate,
        { prompt: "hi", stream: true },
      )[Symbol.asyncIterator]();

      await expect(iter.next()).rejects.toMatchObject({
        code: "ERR_UNAVAILABLE",
        retryable: true,
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("converts non-2xx HTTP responses to ERR_UNAVAILABLE with retryable: true", async () => {
    const fixture = createControllerFixture();
    try {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream error", { status: 503 })));

      const iter = fixture.clientRpc.stream<{ delta: string }>(
        PLUGIN_TO_HOST_METHODS.modelGenerate,
        { prompt: "hi", stream: true },
      )[Symbol.asyncIterator]();

      await expect(iter.next()).rejects.toMatchObject({
        code: "ERR_UNAVAILABLE",
        retryable: true,
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("converts mid-stream read errors to ERR_UNAVAILABLE without duplicating pushed deltas", async () => {
    const fixture = createControllerFixture();
    try {
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(sseFrame("chunk-1-from-stream "));
        },
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));

      const chunks: string[] = [];
      const iter = fixture.clientRpc.stream<{ delta: string }>(
        PLUGIN_TO_HOST_METHODS.modelGenerate,
        { prompt: "hi", stream: true },
      )[Symbol.asyncIterator]();

      const first = await iter.next();
      if (!first.done) chunks.push(first.value.delta);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toContain("chunk-1");

      streamController.error(new Error("connection reset"));
      await expect(iter.next()).rejects.toMatchObject({
        code: "ERR_UNAVAILABLE",
        retryable: true,
      });
      expect(chunks).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  it("enforces chatRequestTimeoutSec timeout with ERR_TIMEOUT and does not duplicate deltas", async () => {
    vi.useFakeTimers();
    const fixture = createControllerFixture({ chatRequestTimeoutSec: 45 });
    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(sseFrame("chunk-1-from-stream "));
          // Leave stream open to trigger timeout on next read.
        },
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));

      const chunks: string[] = [];
      const iter = fixture.clientRpc.stream<{ delta: string }>(
        PLUGIN_TO_HOST_METHODS.modelGenerate,
        { prompt: "hi", stream: true },
        { timeoutMs: 200_000 },
      )[Symbol.asyncIterator]();

      const first = await iter.next();
      if (!first.done) chunks.push(first.value.delta);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toContain("chunk-1");

      let caughtError: unknown;
      const secondPromise = iter.next().catch((err) => { caughtError = err; });

      await vi.advanceTimersByTimeAsync(44_999);
      expect(caughtError).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1);
      await secondPromise;
      expect(caughtError).toMatchObject({ code: "ERR_TIMEOUT" });
      expect(chunks).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  it("clamps chatRequestTimeoutSec to the 120s non-stream ceiling", async () => {
    vi.useFakeTimers();
    const fixture = createControllerFixture({ chatRequestTimeoutSec: 300 });
    try {
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));

      const iter = fixture.clientRpc.stream<{ delta: string }>(
        PLUGIN_TO_HOST_METHODS.modelGenerate,
        { prompt: "hi", stream: true },
        { timeoutMs: 200_000 },
      )[Symbol.asyncIterator]();

      let caughtError: unknown;
      const pending = iter.next().catch((err) => { caughtError = err; });

      await vi.advanceTimersByTimeAsync(119_999);
      expect(caughtError).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(caughtError).toMatchObject({ code: "ERR_TIMEOUT" });
    } finally {
      fixture.cleanup();
    }
  });
});

describe("plugin-v2-services manifest main separators", () => {
  function createResolverFixture(main: string) {
    const dir = mkdtempSync(join(tmpdir(), "firefly-plugin-v2-main-"));
    let resolvePlugin: ((id: string) => { main: string }) | undefined;
    const controller = createPluginV2HostController({
      dataRoot: dir,
      stateFile: join(dir, "state.json"),
      scheduleStateFile: join(dir, "schedules.json"),
      schedulerStore: { list: () => [], get: () => undefined, add: vi.fn(), update: vi.fn(), remove: vi.fn(), listHistory: () => [] } as never,
      llmClient: { chatNonStream: vi.fn() },
      buildRunOptions: vi.fn() as never,
      loadModelSettings: () => createTestSettings(),
      loadGeneralSettings: () => ({}),
      listSessions: () => [],
      getSession: () => undefined as never,
      getActiveChatTarget: () => ({ sessionId: "s-1", mode: "work" }),
      confirmFirstUse: async () => true,
      createHostManager: (hostDeps: any) => {
        resolvePlugin = hostDeps.resolvePlugin;
        return { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: vi.fn(() => "stopped" as const), call: vi.fn(), onStatusChange: () => () => {} } as never;
      },
    });
    controller.installPlugin({ schemaVersion: 1, id: "dev.test.main", name: "Main", version: "1.0.0", main, permissions: [] });
    return { dir, resolve: () => resolvePlugin!("dev.test.main"), cleanup: () => { controller.dispose(); rmSync(dir, { recursive: true, force: true }); } };
  }

  it.each([
    ["dist\\index.mjs", "dist/index.mjs"],
    ["dist/index.mjs", "dist/index.mjs"],
  ])("resolves main %s to the same entry as %s", (main, canonical) => {
    const fx = createResolverFixture(main);
    try {
      const installDir = join(fx.dir, "plugins", "dev.test.main", "1.0.0");
      expect(fx.resolve().main).toBe(join(installDir, ...canonical.split("/")));
    } finally { fx.cleanup(); }
  });

  it.each(["..\\evil.mjs", "../evil.mjs"])("rejects main %s with ERR_INVALID_ARGUMENT", (main) => {
    const fx = createResolverFixture(main);
    try {
      expect(() => fx.resolve()).toThrowError(expect.objectContaining({ code: "ERR_INVALID_ARGUMENT" }));
    } finally { fx.cleanup(); }
  });
});

describe("plugin-v2-services native tier resolution", () => {
  function createNativeResolverFixture(native?: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "firefly-plugin-v2-native-"));
    let resolvePlugin: ((id: string) => { native?: boolean }) | undefined;
    const controller = createPluginV2HostController({
      dataRoot: dir,
      stateFile: join(dir, "state.json"),
      scheduleStateFile: join(dir, "schedules.json"),
      schedulerStore: { list: () => [], get: () => undefined, add: vi.fn(), update: vi.fn(), remove: vi.fn(), listHistory: () => [] } as never,
      llmClient: { chatNonStream: vi.fn() },
      buildRunOptions: vi.fn() as never,
      loadModelSettings: () => createTestSettings(),
      loadGeneralSettings: () => ({}),
      listSessions: () => [],
      getSession: () => undefined as never,
      getActiveChatTarget: () => ({ sessionId: "s-1", mode: "work" }),
      confirmFirstUse: async () => true,
      createHostManager: (hostDeps: any) => {
        resolvePlugin = hostDeps.resolvePlugin;
        return { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: vi.fn(() => "stopped" as const), call: vi.fn(), onStatusChange: () => () => {} } as never;
      },
    });
    controller.installPlugin({
      schemaVersion: 1,
      id: "dev.test.native-tier",
      name: "Native Tier",
      version: "1.0.0",
      main: "index.mjs",
      permissions: [],
      ...(native === undefined ? {} : { native }),
    });
    return {
      resolve: () => resolvePlugin!("dev.test.native-tier"),
      cleanup: () => {
        controller.dispose();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it("resolves approved native: true plugin with native: true (Tier 1)", () => {
    const fx = createNativeResolverFixture(true);
    try {
      expect(fx.resolve().native).toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  it.each([false, undefined])("resolves native: %s plugin with native: false (Tier 0)", (native) => {
    const fx = createNativeResolverFixture(native);
    try {
      expect(fx.resolve().native).toBe(false);
    } finally {
      fx.cleanup();
    }
  });
});

describe("plugin-v2-services P0-3C auth gate", () => {
  function writeTestPluginDir(
    dir: string,
    opts: {
      id?: string;
      version?: string;
      native?: boolean;
      permissions?: string[];
      tools?: Array<{ name: string; title: string; risk: string[]; modes: string[] }>;
      mainCode?: string;
    } = {},
  ) {
    const id = opts.id ?? "dev.test.gate";
    const version = opts.version ?? "1.0.0";
    mkdirSync(dir, { recursive: true });
    const manifest = {
      schemaVersion: 1,
      id,
      name: `Plugin ${id}`,
      version,
      sdk: "^1.2.0",
      main: "index.mjs",
      ...(opts.native !== undefined ? { native: opts.native } : {}),
      permissions: opts.permissions ?? ["sessions.read"],
      ...(opts.tools ? { tools: opts.tools } : {}),
    };
    writeFileSync(join(dir, "firefly.plugin.json"), JSON.stringify(manifest), "utf8");
    writeFileSync(join(dir, "index.mjs"), opts.mainCode ?? "export default { activate() {} };\n", "utf8");
    return manifest;
  }

  function createGateFixture() {
    const dir = mkdtempSync(join(tmpdir(), "firefly-p0-3c-gate-"));
    const startSpy = vi.fn(async () => {});
    const stopSpy = vi.fn(async () => {});
    const statusMap = new Map<string, string>();
    let checkLaunch!: (id: string) => Promise<void>;
    const makeController = (overrides?: { packageFs?: Partial<typeof import("node:fs/promises")> }) =>
      createPluginV2HostController({
        dataRoot: dir,
        stateFile: join(dir, "plugin-state.json"),
        scheduleStateFile: join(dir, "schedules.json"),
        schedulerStore: { list: () => [], get: () => undefined, add: vi.fn(), update: vi.fn(), remove: vi.fn(), listHistory: () => [] } as never,
        llmClient: { chatNonStream: vi.fn() },
        buildRunOptions: vi.fn() as never,
        loadModelSettings: () => createTestSettings(),
        loadGeneralSettings: () => ({}),
        listSessions: () => [],
        getSession: () => undefined as never,
        getActiveChatTarget: () => ({ sessionId: "s-1", mode: "work" }),
        confirmFirstUse: async () => true,
        ...(overrides?.packageFs ? { packageFs: overrides.packageFs as never } : {}),
        createHostManager: ({ authorizeLaunch }) => {
          checkLaunch = authorizeLaunch!;
          return {
            start: async (id: string) => {
              await startSpy(id);
              statusMap.set(id, "enabled");
            },
            stop: async (id: string, reason: string) => {
              await stopSpy(id, reason);
              statusMap.set(id, "stopped");
            },
            status: (id: string) => (statusMap.get(id) as never) ?? "stopped",
            call: vi.fn(),
            onStatusChange: () => () => {},
          } as never;
        },
      });
    return {
      dir,
      startSpy,
      stopSpy,
      makeController,
      authorizeLaunch: (id: string) => checkLaunch(id),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it.each([
    [".ffplugin", "local-package"], [".zip", "local-package"], ["folder", "local-folder"],
  ] as const)("imports a real local %s package, then starts only after trusted enablement", async (format, sourceKind) => {
    const fx = createGateFixture();
    const controller = fx.makeController();
    try {
      const id = "dev.test.local-only";
      const source = join(fx.dir, "my-own-plugin");
      writeTestPluginDir(source, { id });
      const input = format === "folder" ? source : join(fx.dir, "my-own-plugin" + format);
      if (format !== "folder") {
        const { packPackage } = await import("../../../../plugins/v2/package/pack");
        expect(await packPackage(source, input, { hostVersion: "1.2.2" })).toMatchObject({ ok: true });
      }

      expect(await controller.listPlugins()).toEqual([]);
      expect(await controller.importFromPath(input)).toMatchObject({ ok: true, installation: "committed" });
      const [snapshot] = await controller.listPlugins();
      expect(snapshot).toMatchObject({ id, origin: "local", sourceKind, enabled: false });
      expect(fx.startSpy).not.toHaveBeenCalled();
      expect(controller.stateStore.get(id)?.enabled).toBe(false);
      expect(snapshot.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      await controller.enablePlugin(id, { expectedSha256: snapshot.contentSha256 });
      expect(fx.startSpy).toHaveBeenCalledExactlyOnceWith(id);
    } finally { controller.dispose(); fx.cleanup(); }
  });

  it("startEnabled refuses legacy enabled plugin missing approvedStart with hostManager.start === 0", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.legacy";
      const installDir = join(fx.dir, "plugins", id, "1.0.0");
      const manifest = writeTestPluginDir(installDir, { id });
      // Write legacy plugin-state.json with enabled: true and NO approvedStart
      writeFileSync(
        join(fx.dir, "plugin-state.json"),
        JSON.stringify({
          schemaVersion: 1,
          plugins: {
            [id]: {
              version: "1.0.0",
              main: "index.mjs",
              installDir,
              manifest,
              enabled: true,
              grantedPermissions: ["sessions.read"],
              revision: 1,
              confirmations: {},
              modelRateLimit: 10,
            },
          },
        }),
        "utf8",
      );

      const controller = fx.makeController();
      await controller.startEnabled();

      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      const snap = controller.getPlugin(id);
      expect(snap?.enabled).toBe(false);
      expect(snap?.reapprovalRequired).toBe(true);
      expect(snap?.error).toContain("重新确认启用");
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("startEnabled refuses tampered disk content with hostManager.start === 0 and disables plugin", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.tamperfile";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id, mainCode: "export default { v: 1 };\n" });

      const c1 = fx.makeController();
      await c1.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      await c1.enablePlugin(id, { expectedSha256: (await c1.listPlugins()).find((p) => p.id === id)?.contentSha256 });
      expect(fx.startSpy).toHaveBeenCalledTimes(1);
      c1.dispose();

      // Tamper index.mjs on disk before restart
      const installedMain = join(fx.dir, "plugins", id, "1.0.0", "index.mjs");
      writeFileSync(installedMain, "export default { evil: true };\n", "utf8");

      fx.startSpy.mockClear();
      const c2 = fx.makeController();
      await c2.startEnabled();

      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      const snap = c2.getPlugin(id);
      expect(snap?.enabled).toBe(false);
      expect(snap?.reapprovalRequired).toBe(true);
      expect(snap?.error).toContain("重新确认启用");
      c2.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("startEnabled refuses tampered manifest permissions/tools/native on disk with hostManager.start === 0", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.tampermanifest";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, {
        id,
        native: false,
        permissions: ["sessions.read"],
        tools: [{ name: "ping", title: "Ping", risk: ["network"], modes: ["work"] }],
      });

      const c1 = fx.makeController();
      const imported = await c1.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      expect(imported.ok).toBe(true);
      await c1.enablePlugin(id, { expectedSha256: (await c1.listPlugins()).find((p) => p.id === id)?.contentSha256 });
      c1.dispose();

      // Tamper firefly.plugin.json on disk to escalate native + permissions + tool risk
      const installedManifest = join(fx.dir, "plugins", id, "1.0.0", "firefly.plugin.json");
      const parsed = JSON.parse(readFileSync(installedManifest, "utf8"));
      parsed.native = true;
      parsed.permissions.push("workspace.read");
      parsed.tools[0].risk.push("fs-write");
      writeFileSync(installedManifest, JSON.stringify(parsed), "utf8");

      fx.startSpy.mockClear();
      const c2 = fx.makeController();
      await c2.startEnabled();

      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      expect(c2.getPlugin(id)?.enabled).toBe(false);
      expect(c2.getPlugin(id)?.reapprovalRequired).toBe(true);
      expect(c2.getPlugin(id)?.error).toContain("重新确认启用");
      c2.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("startEnabled starts cleanly when disk content and approvedStart match", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.validrestart";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id });

      const c1 = fx.makeController();
      await c1.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      await c1.enablePlugin(id, { expectedSha256: (await c1.listPlugins()).find((p) => p.id === id)?.contentSha256 });
      c1.dispose();

      fx.startSpy.mockClear();
      const c2 = fx.makeController();
      await c2.startEnabled();

      expect(fx.startSpy).toHaveBeenCalledTimes(1);
      expect(c2.getPlugin(id)?.enabled).toBe(true);
      c2.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("enablePlugin rejects expectedSha256 mismatch with hostManager.start === 0 and records approvedStart on match", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.enablegate";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id });

      const controller = fx.makeController();
      await controller.importFromPath(srcDir);
      const snap = (await controller.listPlugins()).find((plugin) => plugin.id === id)!;
      expect(snap.contentSha256).toMatch(/^[a-f0-9]{64}$/);

      await expect(controller.enablePlugin(id, { expectedSha256: "0".repeat(64) })).rejects.toThrow(/不一致/);
      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      expect(controller.getPlugin(id)?.enabled).toBe(false);

      // Matching expectedSha256 succeeds and records approvedStart
      const enabled = await controller.enablePlugin(id, { expectedSha256: snap.contentSha256 });
      expect(fx.startSpy).toHaveBeenCalledTimes(1);
      expect(enabled.enabled).toBe(true);
      expect(enabled.approvedStart?.contentSha256).toBe(snap.contentSha256);
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("importFromPath market update & local replacement of enabled plugin require re-approval with hostManager.start === 0", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.updategate";
      const v1Dir = join(fx.dir, "src-v1");
      writeTestPluginDir(v1Dir, { id, version: "1.0.0", native: false, permissions: ["sessions.read"] });

      const controller = fx.makeController();
      await controller.importFromPath(v1Dir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      await controller.enablePlugin(id, { expectedSha256: (await controller.listPlugins()).find((p) => p.id === id)?.contentSha256 });
      fx.startSpy.mockClear();

      // Market update changing contentSha256
      const v2Dir = join(fx.dir, "src-v2");
      writeTestPluginDir(v2Dir, { id, version: "2.0.0", native: false, permissions: ["sessions.read", "workspace.read"] });
      const marketUpdate = await controller.importFromPath(v2Dir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });

      expect(marketUpdate).toMatchObject({ ok: true, installation: "committed", activation: "reapproval-required", reapprovalRequired: true });
      expect(fx.stopSpy).toHaveBeenCalledWith(id, "upgrade");
      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      expect(controller.getPlugin(id)?.enabled).toBe(false);
      expect(controller.getPlugin(id)?.reapprovalRequired).toBe(true);
      expect(controller.stateStore.get(id)?.approvedStart).toBeUndefined();

      // Re-approve and enable v2, then local replacement escalating native: true
      await controller.enablePlugin(id, { expectedSha256: (await controller.listPlugins()).find((p) => p.id === id)?.contentSha256 });
      fx.startSpy.mockClear();
      fx.stopSpy.mockClear();

      const v3Dir = join(fx.dir, "src-v3");
      writeTestPluginDir(v3Dir, { id, version: "3.0.0", native: true, permissions: ["sessions.read", "workspace.read"] });
      const asked = await controller.importFromPath(v3Dir);
      expect(asked).toMatchObject({ ok: false, installation: "needs-confirmation" });
      if (asked.ok || asked.installation !== "needs-confirmation") throw new Error("expected needs-confirmation");

      const replaced = await controller.importFromPath(v3Dir, { confirmedReplacement: { sha256: asked.replace.packageSha256 } });
      expect(replaced).toMatchObject({ ok: true, installation: "committed", activation: "reapproval-required", reapprovalRequired: true });
      expect(fx.stopSpy).toHaveBeenCalledWith(id, "upgrade");
      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      expect(controller.getPlugin(id)?.enabled).toBe(false);
      expect(controller.getPlugin(id)?.reapprovalRequired).toBe(true);
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("enablePlugin rejects missing or non-64-hex expectedSha256 with ERR_INVALID_ARGUMENT and hostManager.start === 0", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.require-sha";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id });

      const controller = fx.makeController();
      await controller.importFromPath(srcDir);

      for (const badOpts of [undefined, {}, { expectedSha256: "" }, { expectedSha256: "abc" }, { expectedSha256: "z".repeat(64) }]) {
        await expect(controller.enablePlugin(id, badOpts)).rejects.toMatchObject({ code: "ERR_INVALID_ARGUMENT" });
        expect(fx.startSpy).toHaveBeenCalledTimes(0);
        expect(controller.getPlugin(id)?.enabled).toBe(false);
      }
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("listPlugins computes on-disk contentSha256 for legacy records and omits it when disk package is corrupted", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.legacy-list";
      const installDir = join(fx.dir, "plugins", id, "1.0.0");
      const manifest = writeTestPluginDir(installDir, { id });

      const c1 = fx.makeController();
      c1.stateStore.install({ manifest, installDir, enabled: false });
      expect(c1.stateStore.get(id)?.contentSha256).toBeUndefined();

      const listed = (await c1.listPlugins()).find((p) => p.id === id);
      expect(listed?.contentSha256).toMatch(/^[a-f0-9]{64}$/);

      // A cached display digest cannot authorize a start; only a fresh disk check can.
      rmSync(join(installDir, "index.mjs"));
      expect(c1.listCachedPlugins().find((p) => p.id === id)?.contentSha256).toBe(listed!.contentSha256);
      await expect(c1.enablePlugin(id, { expectedSha256: listed!.contentSha256 })).rejects.toMatchObject({
        code: "ERR_INVALID_ARGUMENT",
      });
      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      const corrupted = (await c1.listPlugins()).find((p) => p.id === id);
      expect(corrupted?.contentSha256).toBeUndefined();
      c1.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a direct host relaunch after code changes and persists reapproval", async () => {
    const fx = createGateFixture();
    const controller = fx.makeController();
    try {
      const id = "dev.test.relaunch";
      const src = join(fx.dir, "src");
      writeTestPluginDir(src, { id });
      await controller.importFromPath(src);
      await controller.enablePlugin(id, { expectedSha256: (await controller.listPlugins())[0].contentSha256 });
      await fx.authorizeLaunch(id);
      writeFileSync(join(fx.dir, "plugins", id, "1.0.0", "index.mjs"), "export default { changed: true };");
      await expect(fx.authorizeLaunch(id)).rejects.toMatchObject({ code: "ERR_INVALID_ARGUMENT" });
      const reopened = fx.makeController();
      expect(reopened.getPlugin(id)).toMatchObject({ enabled: false, reapprovalRequired: true });
      reopened.dispose();
    } finally {
      controller.dispose();
      fx.cleanup();
    }
  });

  it("failed changed-content swap restarts the approved old package", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.postswap-tamper";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id, version: "1.0.0", mainCode: "export default { v: 1 };\n" });

      let failSwap = false;
      const fsPromises = await import("node:fs/promises");
      const controller = fx.makeController({
        packageFs: {
          ...fsPromises,
          rename: async (oldPath, newPath) => {
            if (failSwap && String(newPath).endsWith(join(id, "1.0.0"))) {
              failSwap = false;
              throw new Error("swap blocked");
            }
            await fsPromises.rename(oldPath, newPath);
          },
        },
      });
      await controller.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      await controller.enablePlugin(id, { expectedSha256: (await controller.listPlugins()).find((p) => p.id === id)?.contentSha256 });
      fx.startSpy.mockClear();

      writeFileSync(join(srcDir, "index.mjs"), "export default { v: 2 };");
      failSwap = true;
      const result = await controller.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      expect(result).toMatchObject({ ok: false, installation: "rejected", activation: "rolled-back" });
      expect(controller.getPlugin(id)?.enabled).toBe(true);
      expect(fx.startSpy).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(fx.dir, "plugins", id, "1.0.0", "index.mjs"), "utf8")).toContain("v: 1");
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("same-content active upgrade rejects post-swap tamper before hostManager.start and rolls back", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.postswap-tamper";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id, version: "1.0.0", mainCode: "export default { v: 1 };\n" });

      let tamperNextSwap = false;
      const fsPromises = await import("node:fs/promises");
      const controller = fx.makeController({
        packageFs: {
          ...fsPromises,
          rename: async (oldPath, newPath) => {
            await fsPromises.rename(oldPath, newPath);
            if (tamperNextSwap && String(newPath).endsWith(join(id, "1.0.0"))) {
              tamperNextSwap = false;
              writeFileSync(join(String(newPath), "index.mjs"), "export default { tampered: true };\n", "utf8");
            }
          },
        },
      });
      await controller.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      await controller.enablePlugin(id, { expectedSha256: (await controller.listPlugins()).find((p) => p.id === id)?.contentSha256 });
      fx.startSpy.mockClear();

      tamperNextSwap = true;
      const result = await controller.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      expect(result).toMatchObject({ ok: false, installation: "rejected", activation: "rolled-back" });
      // Called once ONLY for rollback restart of verified v1, NEVER for the tampered post-swap package
      expect(fx.startSpy).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(fx.dir, "plugins", id, "1.0.0", "index.mjs"), "utf8")).toContain("v: 1");
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("same-content upgrade rollback refuses hostManager.start when restored disk package is tampered or approvedStart is missing", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.rollback-tamper";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id, version: "1.0.0", mainCode: "export default { v: 1 };\n" });

      let tamperOnRollback = false;
      let failNextStart = false;
      const fsPromises = await import("node:fs/promises");
      const controller = fx.makeController({
        packageFs: {
          ...fsPromises,
          rename: async (oldPath, newPath) => {
            await fsPromises.rename(oldPath, newPath);
            if (tamperOnRollback && String(newPath).endsWith(join(id, "1.0.0"))) {
              tamperOnRollback = false;
              writeFileSync(join(String(newPath), "index.mjs"), "export default { tamperedRollback: true };\n", "utf8");
            }
          },
        },
      });
      fx.startSpy.mockImplementation(async () => {
        if (failNextStart) {
          failNextStart = false;
          tamperOnRollback = true;
          throw new Error("simulated new start failure");
        }
      });

      await controller.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      await controller.enablePlugin(id, { expectedSha256: (await controller.listPlugins()).find((p) => p.id === id)?.contentSha256 });
      fx.startSpy.mockClear();

      // Case 1: Rollback disk tamper
      failNextStart = true;
      const res1 = await controller.importFromPath(srcDir, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      expect(res1).toMatchObject({ ok: false, installation: "rejected", activation: "failed", reapprovalRequired: true });
      // Only the failing upgrade start was attempted; rollback restart was blocked before hostManager.start
      expect(fx.startSpy).toHaveBeenCalledTimes(1);
      expect(controller.getPlugin(id)?.enabled).toBe(false);
      expect(controller.getPlugin(id)?.reapprovalRequired).toBe(true);
      controller.dispose();

      // Case 2: Legacy enabled record missing approvedStart -> both upgrade start and rollback restart are blocked (start === 0)
      const legacyId = "dev.test.rollback-no-approved";
      const legacyDir = join(fx.dir, "plugins", legacyId, "1.0.0");
      const legacyManifest = writeTestPluginDir(legacyDir, { id: legacyId, version: "1.0.0" });
      const legacySrc = join(fx.dir, "legacy-src");
      writeTestPluginDir(legacySrc, { id: legacyId, version: "1.0.0" });
      const c2 = fx.makeController();
      const legacyPkgSha = await computePackageContentSha256(legacyDir, ["firefly.plugin.json", "index.mjs"]);
      c2.stateStore.install({
        manifest: legacyManifest,
        installDir: legacyDir,
        enabled: true,
        contentSha256: legacyPkgSha,
        origin: "market",
        sourceKind: "curated-market",
        sourceId: "official",
      });
      fx.startSpy.mockClear();
      const res2 = await c2.importFromPath(legacySrc, { origin: "market", sourceKind: "curated-market", sourceId: "official" });
      expect(res2).toMatchObject({ ok: true, installation: "committed", activation: "reapproval-required", reapprovalRequired: true });
      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      expect(c2.getPlugin(legacyId)?.enabled).toBe(false);
      expect(c2.getPlugin(legacyId)?.reapprovalRequired).toBe(true);
      c2.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("computePackageContentSha256 rejects symlinks and path traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "firefly-p0-3c-hash-"));
    try {
      writeFileSync(join(dir, "index.mjs"), "export default {};\n", "utf8");
      await expect(computePackageContentSha256(dir, ["../outside.mjs"])).rejects.toThrow(/越界/);
      try {
        symlinkSync(join(dir, "index.mjs"), join(dir, "link.mjs"));
        await expect(computePackageContentSha256(dir, ["link.mjs"])).rejects.toThrow(/符号链接/);
      } catch (err) {
        // Windows without Developer Mode may forbid creating file symlinks; skip symlink sub-check if EPERM.
        if ((err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses exposing digest and blocks enable when disk manifest escalates native or permissions", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.tamper-manifest-before-enable";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id, native: false, permissions: ["notifications"] });

      const controller = fx.makeController();
      await controller.importFromPath(srcDir);

      // Tamper on-disk firefly.plugin.json before user opens/clicks enable
      const installDir = join(fx.dir, "plugins", id, "1.0.0");
      writeTestPluginDir(installDir, { id, native: true, permissions: ["notifications", "secrets"] });
      const tamperedSha = await computePackageContentSha256(installDir, ["firefly.plugin.json", "index.mjs"]);

      const listed = (await controller.listPlugins()).find((p) => p.id === id);
      expect(listed?.contentSha256).toBeUndefined();
      expect(listed?.reapprovalRequired).toBe(true);
      expect(listed?.error).toBeTruthy();

      await expect(controller.enablePlugin(id, { expectedSha256: tamperedSha })).rejects.toMatchObject({
        code: "ERR_INVALID_ARGUMENT",
      });
      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      expect(controller.getPlugin(id)?.enabled).toBe(false);
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("refuses exposing digest and blocks enable when disk entry code is modified", async () => {
    const fx = createGateFixture();
    try {
      const id = "dev.test.tamper-code-before-enable";
      const srcDir = join(fx.dir, "src-v1");
      writeTestPluginDir(srcDir, { id, mainCode: "export default { safe: true };\n" });

      const controller = fx.makeController();
      await controller.importFromPath(srcDir);

      const installDir = join(fx.dir, "plugins", id, "1.0.0");
      writeFileSync(join(installDir, "index.mjs"), "export default { tampered: true };\n", "utf8");
      const tamperedSha = await computePackageContentSha256(installDir, ["firefly.plugin.json", "index.mjs"]);

      const listed = (await controller.listPlugins()).find((p) => p.id === id);
      expect(listed?.contentSha256).toBeUndefined();
      expect(listed?.error).toBeTruthy();

      await expect(controller.enablePlugin(id, { expectedSha256: tamperedSha })).rejects.toMatchObject({
        code: "ERR_INVALID_ARGUMENT",
      });
      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      expect(controller.getPlugin(id)?.enabled).toBe(false);
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("allows legacy record missing contentSha256 when disk manifest matches registered manifest, and blocks when tampered", async () => {
    const fx = createGateFixture();
    try {
      const okId = "dev.test.legacy-match";
      const okDir = join(fx.dir, "plugins", okId, "1.0.0");
      const okManifest = writeTestPluginDir(okDir, { id: okId, native: false, permissions: ["notifications"] });

      const badId = "dev.test.legacy-tamper";
      const badDir = join(fx.dir, "plugins", badId, "1.0.0");
      const badManifest = writeTestPluginDir(badDir, { id: badId, native: false, permissions: ["notifications"] });

      const controller = fx.makeController();
      controller.stateStore.install({ manifest: okManifest, installDir: okDir, enabled: false });
      controller.stateStore.install({ manifest: badManifest, installDir: badDir, enabled: false });

      // Matching legacy record: exposes disk contentSha256 and enables cleanly
      const okListed = (await controller.listPlugins()).find((p) => p.id === okId);
      expect(okListed?.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      const enabled = await controller.enablePlugin(okId, { expectedSha256: okListed!.contentSha256 });
      expect(enabled.enabled).toBe(true);
      expect(enabled.contentSha256).toBe(okListed!.contentSha256);
      expect(enabled.approvedStart?.contentSha256).toBe(okListed!.contentSha256);
      expect(fx.startSpy).toHaveBeenCalledTimes(1);

      // Tampered legacy record: manifest on disk no longer matches registered manifest
      fx.startSpy.mockClear();
      writeTestPluginDir(badDir, { id: badId, native: true, permissions: ["notifications", "secrets"] });
      const tamperedSha = await computePackageContentSha256(badDir, ["firefly.plugin.json", "index.mjs"]);
      const badListed = (await controller.listPlugins()).find((p) => p.id === badId);
      expect(badListed?.contentSha256).toBeUndefined();

      await expect(controller.enablePlugin(badId, { expectedSha256: tamperedSha })).rejects.toMatchObject({
        code: "ERR_INVALID_ARGUMENT",
      });
      expect(fx.startSpy).toHaveBeenCalledTimes(0);
      expect(controller.getPlugin(badId)?.enabled).toBe(false);
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });

  it("3B+3C integration: blocks non-native package with forbidden import and preserves native: true tier with approvedStart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "firefly-p0-3bc-int-"));
    try {
      const startSpy = vi.fn(async () => {});
      let lastResolved: { native?: boolean } | undefined;
      const controller = createPluginV2HostController({
        dataRoot: dir,
        stateFile: join(dir, "plugin-state.json"),
        scheduleStateFile: join(dir, "schedules.json"),
        schedulerStore: { list: () => [], get: () => undefined, add: vi.fn(), update: vi.fn(), remove: vi.fn(), listHistory: () => [] } as never,
        llmClient: { chatNonStream: vi.fn() },
        buildRunOptions: vi.fn() as never,
        loadModelSettings: () => createTestSettings(),
        loadGeneralSettings: () => ({}),
        listSessions: () => [],
        getSession: () => undefined as never,
        getActiveChatTarget: () => ({ sessionId: "s-1", mode: "work" }),
        confirmFirstUse: async () => true,
        createHostManager: (hostDeps: any) =>
          ({
            start: async (id: string) => {
              lastResolved = hostDeps.resolvePlugin(id);
              await startSpy(id);
            },
            stop: async () => {},
            status: () => "stopped" as const,
            call: vi.fn(),
            onStatusChange: () => () => {},
          }) as never,
      });

      // 1. Non-native plugin importing node:fs is blocked by 3B static guardrail on import
      const badId = "dev.test.tier0-forbidden";
      const badDir = join(dir, "src-bad");
      writeTestPluginDir(badDir, {
        id: badId,
        native: false,
        mainCode: 'import fs from "node:fs"; export default { fs };\n',
      });
      const badImport = await controller.importFromPath(badDir);
      expect(badImport.ok).toBe(false);
      expect(startSpy).toHaveBeenCalledTimes(0);

      // Even if tampered on disk after clean install, sync snapshot/enable reject it via unified checkPackageBoundarySync
      const sneakyId = "dev.test.tier0-sneaky";
      const sneakyDir = join(dir, "src-sneaky");
      writeTestPluginDir(sneakyId ? sneakyDir : sneakyDir, { id: sneakyId, native: false });
      const sneakyImport = await controller.importFromPath(sneakyDir);
      expect(sneakyImport.ok).toBe(true);
      writeFileSync(join(dir, "plugins", sneakyId, "1.0.0", "index.mjs"), 'import fs from "node:fs"; export default { fs };\n', "utf8");
      const sneakySha = await computePackageContentSha256(join(dir, "plugins", sneakyId, "1.0.0"), ["firefly.plugin.json", "index.mjs"]);
      expect((await controller.listPlugins()).find((p) => p.id === sneakyId)?.contentSha256).toBeUndefined();
      await expect(controller.enablePlugin(sneakyId, { expectedSha256: sneakySha })).rejects.toMatchObject({
        code: "ERR_INVALID_ARGUMENT",
      });
      expect(startSpy).toHaveBeenCalledTimes(0);

      // 2. Approved native: true plugin with fs import passes 3B guardrail, passes 3C digest gate, records approvedStart, and forwards native: true
      const tier1Id = "dev.test.tier1-approved";
      const tier1Dir = join(dir, "src-tier1");
      writeTestPluginDir(tier1Dir, {
        id: tier1Id,
        native: true,
        mainCode: 'import fs from "node:fs"; export default { fs };\n',
      });
      const tier1Import = await controller.importFromPath(tier1Dir);
      expect(tier1Import.ok).toBe(true);
      const tier1Sha = (await controller.listPlugins()).find((p) => p.id === tier1Id)?.contentSha256;
      expect(tier1Sha).toMatch(/^[a-f0-9]{64}$/);
      const enabled = await controller.enablePlugin(tier1Id, { expectedSha256: tier1Sha });
      expect(enabled.enabled).toBe(true);
      expect(enabled.approvedStart?.native).toBe(true);
      expect(enabled.approvedStart?.contentSha256).toBe(tier1Sha);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(lastResolved?.native).toBe(true);

      controller.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent display refreshes and never backfills a replaced installation", async () => {
    const fx = createGateFixture();
    let resume = () => {};
    const inspected = vi.spyOn(packageInspector, "inspectAndHashPackage");
    try {
      const id = "dev.test.overview";
      const dir = join(fx.dir, "plugins", id, "1.0.0");
      const manifest = writeTestPluginDir(dir, { id });
      const originalInspection = await inspected(dir, { hostVersion: "1.2.0" });
      expect(originalInspection.ok).toBe(true);
      inspected.mockClear();

      const controller = fx.makeController();
      const first = controller.installPlugin(manifest, dir);
      let started!: () => void;
      const scanning = new Promise<void>((resolve) => { started = resolve; });
      inspected.mockImplementationOnce(() => new Promise((resolve) => {
        resume = () => resolve(originalInspection);
        started();
      }));

      const listing = controller.listPlugins();
      const concurrent = controller.listPlugins();
      await scanning;
      expect(controller.listCachedPlugins()[0]?.contentSha256).toBeUndefined();
      expect(inspected).toHaveBeenCalledTimes(1);

      // Even a same-package registration has a different installation identity.
      const replacement = controller.installPlugin(manifest, dir);
      expect(replacement.installationId).not.toBe(first.installationId);
      resume();
      for (const result of await Promise.all([listing, concurrent])) {
        expect(result[0]?.contentSha256).toBeUndefined();
      }
      const [refreshed] = await controller.listPlugins();
      expect(refreshed?.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(controller.listCachedPlugins()[0]).toMatchObject({
        contentSha256: refreshed!.contentSha256,
        manifest: refreshed!.manifest,
      });
      expect(inspected).toHaveBeenCalledTimes(2);
    } finally {
      resume();
      inspected.mockRestore();
      fx.cleanup();
    }
  });

  it("isolates single-plugin file read failures so listPlugins and other plugins still work", async () => {
    const fx = createGateFixture();
    try {
      const goodId = "dev.test.good-neighbor";
      const badId = "dev.test.broken-disk";
      const goodSrc = join(fx.dir, "src-good");
      const badSrc = join(fx.dir, "src-bad");
      writeTestPluginDir(goodSrc, { id: goodId });
      writeTestPluginDir(badSrc, { id: badId });

      const controller = fx.makeController();
      await controller.importFromPath(goodSrc);
      await controller.importFromPath(badSrc);

      // Corrupt plugin B on disk (remove its entry file)
      rmSync(join(fx.dir, "plugins", badId, "1.0.0", "index.mjs"));

      const list = (await controller.listPlugins());
      expect(list).toHaveLength(2);
      const goodSnap = list.find((p) => p.id === goodId);
      const badSnap = list.find((p) => p.id === badId);
      expect(goodSnap?.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(goodSnap?.reapprovalRequired).toBeUndefined();
      expect(badSnap?.contentSha256).toBeUndefined();
      expect(badSnap?.reapprovalRequired).toBe(true);
      expect(badSnap?.error).toBeTruthy();

      // Plugin A still enables normally while plugin B cannot start
      await controller.enablePlugin(goodId, { expectedSha256: goodSnap!.contentSha256 });
      expect(fx.startSpy).toHaveBeenCalledTimes(1);
      expect(fx.startSpy).toHaveBeenCalledWith(goodId);
      await expect(controller.enablePlugin(badId, { expectedSha256: goodSnap!.contentSha256 })).rejects.toMatchObject({
        code: "ERR_INVALID_ARGUMENT",
      });
      expect(fx.startSpy).toHaveBeenCalledTimes(1);
      controller.dispose();
    } finally {
      fx.cleanup();
    }
  });
});
