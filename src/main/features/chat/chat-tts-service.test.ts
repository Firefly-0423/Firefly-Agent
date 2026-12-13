import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChatSession } from "../../../shared/chat-types";
import type { TtsPlaybackEvent } from "../../../shared/tts-types";
import { logger } from "../../base/logging/logger";
import type { TtsSettings } from "../../platform/settings/tts-settings";
import { TtsAudioCache } from "../../platform/speech/tts/tts-cache";
import { TtsEngineError, type TtsEngine, type TtsSynthesisRequest } from "../../platform/speech/tts/tts-engine";
import { ChatTtsService } from "./chat-tts-service";

function makeSettings(overrides?: Partial<TtsSettings>): TtsSettings {
  return {
    enabled: true,
    engine: "mossland",
    modes: { chat: "manual", work: "off", code: "off" },
    mossland: {
      apiKey: "sk-secret-key",
      voiceId: "voice-1",
      model: "moss-tts-1.5-flash",
      format: "mp3",
    },
    minimax: {
      apiKey: "sk-minimax-secret",
      voiceId: "mini-voice-1",
      model: "speech-2.8-turbo",
      format: "mp3",
      region: "cn",
    },
    ...overrides,
  };
}

function makeSession(overrides?: Partial<ChatSession>): ChatSession {
  return {
    schemaVersion: 1,
    id: "sess-1",
    title: "Test",
    identityId: null,
    createdAt: 1,
    updatedAt: 1,
    mode: "chat",
    messages: [
      {
        id: "m-user",
        role: "user",
        content: "你好",
        at: 1,
      },
      {
        id: "m-formal",
        role: "model",
        content: "你好，这是**正式回答**。",
        at: 2,
        sSettlement: {
          assistantEntryId: "m-formal",
          originalText: "你好，这是**正式回答**。",
          runId: "run-1",
          state: "success",
        },
      },
      {
        id: "m-pending",
        role: "model",
        content: "未完成",
        at: 3,
        sSettlement: {
          assistantEntryId: "m-pending",
          originalText: "未完成",
          runId: "run-2",
          state: "pending",
        },
      },
    ],
    ...overrides,
  };
}

describe("ChatTtsService", () => {
  it("announces auto-read identity before first synthesis and includes it on a failure", async () => {
    const events: TtsPlaybackEvent[] = [];
    const service = new ChatTtsService({
      getSettings: () => makeSettings({ modes: { chat: "auto", work: "off", code: "off" } }),
      getEngine: () => ({
        id: "mossland",
        synthesize: async () => {
          throw new TtsEngineError("tts_auth_failed", "语音合成认证失败");
        },
      }),
      getSession: () => null,
      notifyEvent: (_ownerId, event) => events.push(event),
      createPlaybackId: () => "pb-auto",
    });

    expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-auto", mode: "chat" })).toBe(true);
    expect(events).toEqual([
      { type: "started", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1" },
    ]);

    service.pushAutoReadDelta("run-auto", "自动朗读失败。");
    await service.finishAutoReadRun("run-auto");

    expect(events).toEqual([
      { type: "started", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1" },
      {
        type: "error",
        playbackId: "pb-auto",
        runId: "run-auto",
        sessionId: "sess-1",
        code: "tts_auth_failed",
        message: "语音合成认证失败",
      },
    ]);
  });

  it("plays formal assistant message when enabled and mode is manual", async () => {
    const audio = Buffer.from([0x49, 0x44, 0x33, 0x03]);
    const synthesize = vi.fn(async (req: TtsSynthesisRequest) => {
      expect(req.text).toBe("你好，这是正式回答。");
      return { audio, format: "mp3" as const, mimeType: "audio/mpeg" };
    });
    const engine: TtsEngine = { id: "mossland", synthesize };

    const service = new ChatTtsService({
      getSettings: () => makeSettings(),
      getEngine: () => engine,
      getSession: () => makeSession(),
      createPlaybackId: () => "pb-1",
    });

    const result = await service.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
    expect(result).toEqual({
      ok: true,
      playbackId: "pb-1",
      generation: 1,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array(audio),
    });
  });

  it("reads the reply the user sees when the session lookup resolves the formal transcript asynchronously", async () => {
    const synthesize = vi.fn(async (req: TtsSynthesisRequest) => ({ audio: Buffer.from([0x49, 0x44, 0x33, 0x03]), format: req.format, mimeType: "audio/mpeg" }));
    const projected = makeSession();
    projected.messages = projected.messages.map((entry) => entry.id === "m-formal"
      ? { ...entry, content: "Canonical answer", sSettlement: { ...entry.sSettlement!, originalText: "Canonical answer", state: "success" as const } }
      : entry);
    const service = new ChatTtsService({
      getSettings: () => makeSettings(),
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: async () => projected,
    });

    await expect(service.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 1 })).resolves.toMatchObject({ ok: true });
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(synthesize.mock.calls[0][0].text).toBe("Canonical answer");
  });

  it("rejects playMessage when master toggle is off or mode is off or message is not formal", async () => {
    const synthesize = vi.fn();
    const engine: TtsEngine = { id: "mossland", synthesize };

    const disabledService = new ChatTtsService({
      getSettings: () => makeSettings({ enabled: false }),
      getEngine: () => engine,
      getSession: () => makeSession(),
    });
    expect(await disabledService.playMessage(1, { sessionId: "sess-1", messageId: "m-formal", generation: 1 })).toMatchObject({
      ok: false,
      code: "tts_disabled",
    });

    const workOffService = new ChatTtsService({
      getSettings: () => makeSettings(),
      getEngine: () => engine,
      getSession: () => makeSession({ mode: "work" }),
    });
    expect(await workOffService.playMessage(1, { sessionId: "sess-1", messageId: "m-formal", generation: 1 })).toMatchObject({
      ok: false,
      code: "tts_mode_disabled",
    });

    const pendingService = new ChatTtsService({
      getSettings: () => makeSettings(),
      getEngine: () => engine,
      getSession: () => makeSession(),
    });
    expect(await pendingService.playMessage(1, { sessionId: "sess-1", messageId: "m-pending", generation: 1 })).toMatchObject({
      ok: false,
      code: "tts_message_not_found",
    });

    expect(synthesize).not.toHaveBeenCalled();
  });

  it("allows preview even when master toggle is OFF", async () => {
    const audio = Buffer.from([0x49, 0x44, 0x33, 0x03]);
    const synthesize = vi.fn(async () => ({ audio, format: "mp3" as const, mimeType: "audio/mpeg" }));
    const service = new ChatTtsService({
      getSettings: () => makeSettings({ enabled: false }),
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => null,
      createPlaybackId: () => "pb-preview",
    });

    const result = await service.preview(20, { generation: 2 });
    expect(result).toMatchObject({ ok: true, playbackId: "pb-preview", generation: 2 });
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it("preempts active playback across windows and drops late audio from cancelled request", async () => {
    const events: Array<{ ownerId: number; event: TtsPlaybackEvent }> = [];
    let resolveFirst!: (val: { audio: Buffer; format: "mp3"; mimeType: string }) => void;
    let firstSignal: AbortSignal | undefined;

    const synthesize = vi
      .fn()
      .mockImplementationOnce(
        (req: TtsSynthesisRequest) =>
          new Promise((resolve) => {
            firstSignal = req.signal;
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(async () => ({
        audio: Buffer.from([0x49, 0x44, 0x33, 0x03]),
        format: "mp3" as const,
        mimeType: "audio/mpeg",
      }));

    let nextId = 0;
    const service = new ChatTtsService({
      getSettings: () => makeSettings(),
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => makeSession(),
      notifyEvent: (ownerId, event) => events.push({ ownerId, event }),
      createPlaybackId: () => `pb-${++nextId}`,
    });

    const chatPromise = service.playMessage(101, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));
    const previewResult = await service.preview(202, { generation: 1 });

    expect(previewResult).toMatchObject({ ok: true, playbackId: "pb-2" });
    expect(firstSignal?.aborted).toBe(true);
    expect(events).toEqual([
      { ownerId: 101, event: { type: "preempted", playbackId: "pb-1", reason: "preempted" } },
    ]);

    // Late audio arrives for the preempted/cancelled first request -> must be dropped
    resolveFirst({ audio: Buffer.from([0x49, 0x44, 0x33, 0x03]), format: "mp3", mimeType: "audio/mpeg" });
    const chatResult = await chatPromise;
    expect(chatResult).toMatchObject({ ok: false, code: "tts_cancelled", playbackId: "pb-1", generation: 1 });
  });

  it.each([
    { name: "a newer preview", act: (service: ChatTtsService) => service.preview(202, { generation: 1 }), synthCalls: 1 },
    { name: "a stop from the same window", act: (service: ChatTtsService) => service.stop(101), synthCalls: 0 },
    { name: "the window closing", act: (service: ChatTtsService) => service.cancelOwner(101), synthCalls: 0 },
  ])("drops a chat read whose session lookup is overtaken by $name", async ({ act, synthCalls }) => {
    const events: Array<{ ownerId: number; event: TtsPlaybackEvent }> = [];
    let releaseLookup!: () => void;
    const lookup = new Promise<void>((resolve) => { releaseLookup = resolve; });
    const synthesize = vi.fn(async () => ({ audio: Buffer.from([0x49, 0x44, 0x33, 0x03]), format: "mp3" as const, mimeType: "audio/mpeg" }));
    const service = new ChatTtsService({
      getSettings: () => makeSettings(),
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: async () => { await lookup; return makeSession(); },
      notifyEvent: (ownerId, event) => events.push({ ownerId, event }),
    });

    const chatPromise = service.playMessage(101, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
    await act(service);
    releaseLookup();

    await expect(chatPromise).resolves.toMatchObject({ ok: false, code: "tts_cancelled" });
    expect(synthesize).toHaveBeenCalledTimes(synthCalls);
    expect(events).toStrictEqual([]);
  });

  it("propagates engine error codes without leaking secrets", async () => {
    const service = new ChatTtsService({
      getSettings: () => makeSettings(),
      getEngine: () => ({
        id: "mossland",
        synthesize: async () => {
          throw new TtsEngineError("tts_format_mismatch", "语音合成返回了不匹配的音频格式");
        },
      }),
      getSession: () => makeSession(),
    });

    const result = await service.playMessage(1, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
    expect(result).toMatchObject({ ok: false, code: "tts_format_mismatch" });
  });

  it("dispatches chat playMessage and settings preview to the currently selected engine", async () => {
    const audio = Buffer.from([0x49, 0x44, 0x33, 0x03]);
    const mosslandSynthesize = vi.fn();
    const minimaxSynthesize = vi.fn(async (req: TtsSynthesisRequest) => ({
      audio,
      format: req.format,
      mimeType: "audio/mpeg",
    }));

    const service = new ChatTtsService({
      getSettings: () => makeSettings({ engine: "minimax" }),
      getEngine: (engineId) =>
        engineId === "minimax"
          ? { id: "minimax", synthesize: minimaxSynthesize }
          : { id: "mossland", synthesize: mosslandSynthesize },
      getSession: () => makeSession(),
      createPlaybackId: () => "pb-mini",
    });

    const playResult = await service.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
    expect(playResult).toMatchObject({ ok: true, playbackId: "pb-mini", format: "mp3" });
    expect(minimaxSynthesize).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceId: "mini-voice-1",
        model: "speech-2.8-turbo",
        format: "mp3",
        region: "cn",
      }),
    );

    const previewResult = await service.preview(20, { generation: 2, engine: "minimax", model: "speech-2.8-hd", region: "global" });
    expect(previewResult).toMatchObject({ ok: true, playbackId: "pb-mini", generation: 2 });
    expect(minimaxSynthesize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        voiceId: "mini-voice-1",
        model: "speech-2.8-hd",
        format: "mp3",
        region: "global",
      }),
    );
    expect(mosslandSynthesize).not.toHaveBeenCalled();
  });

  it("replays cached audio on second play with zero engine calls and across restart", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-svc-"));
    try {
      const audio = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x01, 0x02]);
      const synthesize = vi.fn(async () => ({ audio, format: "mp3" as const, mimeType: "audio/mpeg" }));

      const cache1 = new TtsAudioCache({ cacheRoot: tmpRoot });
      let nextId = 0;
      const service1 = new ChatTtsService({
        getSettings: () => makeSettings(),
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => makeSession(),
        cache: cache1,
        createPlaybackId: () => `pb-${++nextId}`,
      });

      const first = await service1.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
      expect(first).toMatchObject({ ok: true, playbackId: "pb-1", audioBytes: new Uint8Array(audio) });
      expect(synthesize).toHaveBeenCalledTimes(1);

      const second = await service1.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 2 });
      expect(second).toMatchObject({ ok: true, playbackId: "pb-2", audioBytes: new Uint8Array(audio) });
      expect(synthesize).toHaveBeenCalledTimes(1);

      // Restart: new TtsAudioCache and ChatTtsService over the same cacheRoot
      const cache2 = new TtsAudioCache({ cacheRoot: tmpRoot });
      const synthesizeAfterRestart = vi.fn();
      const service2 = new ChatTtsService({
        getSettings: () => makeSettings(),
        getEngine: () => ({ id: "mossland", synthesize: synthesizeAfterRestart }),
        getSession: () => makeSession(),
        cache: cache2,
        createPlaybackId: () => "pb-restart",
      });

      const replayed = await service2.playMessage(11, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
      expect(replayed).toMatchObject({ ok: true, playbackId: "pb-restart", audioBytes: new Uint8Array(audio) });
      expect(synthesizeAfterRestart).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("neither stores to cache nor plays when synthesis is superseded or stopped", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-stale-"));
    try {
      let resolveFirst!: (val: { audio: Buffer; format: "mp3"; mimeType: string }) => void;
      const synthesize = vi.fn().mockImplementationOnce(
        () => new Promise((resolve) => { resolveFirst = resolve; }),
      );
      const cache = new TtsAudioCache({ cacheRoot: tmpRoot });
      const service = new ChatTtsService({
        getSettings: () => makeSettings(),
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => makeSession(),
        cache,
      });

      const pending = service.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
      await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));

      service.stop(10);
      resolveFirst({ audio: Buffer.from([0x49, 0x44, 0x33, 0x03]), format: "mp3", mimeType: "audio/mpeg" });

      const result = await pending;
      expect(result).toMatchObject({ ok: false, code: "tts_cancelled" });
      expect(cache.getStats().entryCount).toBe(0);
      expect(fs.readdirSync(path.join(tmpRoot, "tts"))).toEqual([]);

      // Superseded: a newer request from the same window replaces the first one mid-synthesis.
      let resolveOld!: (val: { audio: Buffer; format: "mp3"; mimeType: string }) => void;
      synthesize
        .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
        .mockImplementationOnce(() => new Promise(() => {}));
      const superseded = service.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 2 });
      await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
      void service.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 3 });
      await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(3));
      resolveOld({ audio: Buffer.from([0x49, 0x44, 0x33, 0x03]), format: "mp3", mimeType: "audio/mpeg" });

      await expect(superseded).resolves.toMatchObject({ ok: false, code: "tts_cancelled" });
      expect(fs.readdirSync(path.join(tmpRoot, "tts"))).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a request stopped while its cache write is pending is cancelled even when the write then fails", async () => {
    let rejectPut!: (error: Error) => void;
    const cache = {
      get: vi.fn(async () => null),
      put: vi.fn(() => new Promise<never>((_resolve, reject) => { rejectPut = reject; })),
      protect: vi.fn(),
      unprotect: vi.fn(),
    };
    const synthesize = vi.fn(async () => ({ audio: Buffer.from([0x49, 0x44, 0x33, 0x03]), format: "mp3" as const, mimeType: "audio/mpeg" }));
    const service = new ChatTtsService({
      getSettings: () => makeSettings(),
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => makeSession(),
      cache: cache as unknown as TtsAudioCache,
    });

    const pending = service.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
    await vi.waitFor(() => expect(cache.put).toHaveBeenCalledTimes(1));
    service.stop(10);
    rejectPut(Object.assign(new Error("gone"), { code: "ENOENT" }));

    await expect(pending).resolves.toMatchObject({ ok: false, code: "tts_cancelled" });
    expect(cache.protect).not.toHaveBeenCalled();
  });

  it("never caches preview() calls (Rule 10)", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-preview-"));
    try {
      const synthesize = vi.fn(async () => ({
        audio: Buffer.from([0x49, 0x44, 0x33, 0x03]),
        format: "mp3" as const,
        mimeType: "audio/mpeg",
      }));
      const cache = new TtsAudioCache({ cacheRoot: tmpRoot });
      const service = new ChatTtsService({
        getSettings: () => makeSettings(),
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => makeSession(),
        cache,
      });

      await expect(service.preview(20, { generation: 1 })).resolves.toMatchObject({ ok: true });
      await expect(service.preview(20, { generation: 2 })).resolves.toMatchObject({ ok: true });
      expect(synthesize).toHaveBeenCalledTimes(2);
      expect(cache.getStats().entryCount).toBe(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("logs sanitized warnings without text, key, or voiceId and still plays on cache read/write errors (Rule 11)", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const audio = Buffer.from([0x49, 0x44, 0x33, 0x03]);
      const synthesize = vi.fn(async () => ({ audio, format: "mp3" as const, mimeType: "audio/mpeg" }));
      const failingCache = {
        get: vi.fn(async () => {
          throw new Error("disk read boom: 正式回答 sk-secret-key voice-1");
        }),
        put: vi.fn(async () => {
          throw new Error("disk write boom: 正式回答 sk-secret-key voice-1");
        }),
        protect: vi.fn(),
        unprotect: vi.fn(),
      } as unknown as TtsAudioCache;

      const service = new ChatTtsService({
        getSettings: () => makeSettings(),
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => makeSession(),
        cache: failingCache,
        createPlaybackId: () => "pb-fallback",
      });

      const result = await service.playMessage(10, { sessionId: "sess-1", messageId: "m-formal", generation: 1 });
      expect(result).toMatchObject({ ok: true, playbackId: "pb-fallback", audioBytes: new Uint8Array(audio) });
      expect(synthesize).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(2);

      const serializedLogs = JSON.stringify(warnSpy.mock.calls);
      expect(serializedLogs).not.toContain("正式回答");
      expect(serializedLogs).not.toContain("sk-secret-key");
      expect(serializedLogs).not.toContain("voice-1");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("protects active playback entry from eviction until stopped or preempted", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-protect-"));
    try {
      const audioA = Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.alloc(60, 0xaa)]);
      const audioB = Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.alloc(60, 0xbb)]);
      const cache = new TtsAudioCache({ cacheRoot: tmpRoot, maxBytes: 80 });
      const session = makeSession({
        messages: [
          {
            id: "m-1",
            role: "model",
            content: "First message",
            at: 1,
            sSettlement: { assistantEntryId: "m-1", originalText: "First message", runId: "r-1", state: "success" },
          },
          {
            id: "m-2",
            role: "model",
            content: "Second message",
            at: 2,
            sSettlement: { assistantEntryId: "m-2", originalText: "Second message", runId: "r-2", state: "success" },
          },
        ],
      });

      const synthesize = vi.fn(async (req: TtsSynthesisRequest) => ({
        audio: req.text === "First message" ? audioA : audioB,
        format: "mp3" as const,
        mimeType: "audio/mpeg",
      }));

      const service = new ChatTtsService({
        getSettings: () => makeSettings(),
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => session,
        cache,
      });

      // Play m-1 -> cached and protected while active
      await expect(service.playMessage(10, { sessionId: "sess-1", messageId: "m-1", generation: 1 })).resolves.toMatchObject({ ok: true });
      const key1 = {
        sessionId: "sess-1",
        messageId: "m-1",
        text: "First message",
        engineId: "mossland" as const,
        model: "moss-tts-1.5-flash",
        voiceId: "voice-1",
        format: "mp3" as const,
        region: "" as const,
        textConversionVersion: 1,
      };
      expect(await cache.get(key1)).not.toBeNull();

      // Preempt m-1 with m-2: m-1 is unprotected during preemption, so m-2 can evict m-1 when exceeding maxBytes
      await expect(service.playMessage(10, { sessionId: "sess-1", messageId: "m-2", generation: 2 })).resolves.toMatchObject({ ok: true });
      expect(await cache.get(key1)).toBeNull();
      expect(cache.getStats().entryCount).toBe(1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("ChatTtsService auto-read queue", () => {
  it("plays the first segment early while streaming, follows in order, and uses Package B cache per segment", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-autoread-"));
    try {
      const cache = new TtsAudioCache({ cacheRoot: tmpRoot });
      const events: unknown[] = [];
      const synthesize = vi.fn(async (req: TtsSynthesisRequest) => ({
        audio: Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.from(req.text)]),
        format: "mp3" as const,
        mimeType: "audio/mpeg",
      }));

      const settings = {
        ...makeSettings(),
        modes: { chat: "auto" as const, work: "off" as const, code: "off" as const },
      };

      const service = new ChatTtsService({
        getSettings: () => settings,
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => makeSession(),
        cache,
        notifyEvent: (_ownerId, event) => events.push(event),
        createPlaybackId: () => "pb-auto-1",
      });

      expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-1", mode: "chat" })).toBe(true);

      // Stream first complete sentence + start of second sentence
      service.pushAutoReadDelta("run-1", "第一句已经完成了。第二句");
      await vi.waitFor(() => expect(events.some((event) => (event as { type?: string }).type === "segment")).toBe(true));
      expect(events[0]).toMatchObject({ type: "started", playbackId: "pb-auto-1", runId: "run-1", sessionId: "sess-1" });
      expect(events[1]).toMatchObject({
        type: "segment",
        playbackId: "pb-auto-1",
        runId: "run-1",
        sessionId: "sess-1",
        segmentIndex: 0,
      });

      // Finish streaming with unpunctuated tail
      service.pushAutoReadDelta("run-1", "没有标点");
      await service.finishAutoReadRun("run-1");
      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({
        type: "segment",
        playbackId: "pb-auto-1",
        runId: "run-1",
        sessionId: "sess-1",
        segmentIndex: 1,
      });
      expect(synthesize).toHaveBeenCalledTimes(2);
      expect(cache.getStats().entryCount).toBe(2);

      // Re-running identical text in the same runId hits cache with zero new synthesize calls
      events.length = 0;
      expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-1", mode: "chat" })).toBe(true);
      service.pushAutoReadDelta("run-1", "第一句已经完成了。第二句没有标点");
      await service.finishAutoReadRun("run-1");
      expect(events).toHaveLength(3);
      expect(synthesize).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("clears all pending segments on failure so no later segment is synthesized or emitted", async () => {
    const events: Array<{ type: string; code?: string; segmentIndex?: number }> = [];
    let rejectFirst!: (err: Error) => void;
    const synthesize = vi.fn().mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectFirst = reject; }),
    );
    const settings = {
      ...makeSettings(),
      modes: { chat: "auto" as const, work: "off" as const, code: "off" as const },
    };
    const service = new ChatTtsService({
      getSettings: () => settings,
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => makeSession(),
      notifyEvent: (_ownerId, event) => events.push(event as { type: string; code?: string; segmentIndex?: number }),
      createPlaybackId: () => "pb-fail",
    });

    service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-fail", mode: "chat" });
    service.pushAutoReadDelta("run-fail", "第一句开始合成。第二句还在排队。第三句也在排队。尾句");
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));
    expect(service.getPendingSegmentCount("run-fail")).toBeGreaterThan(0);

    rejectFirst(new TtsEngineError("tts_rate_limited", "rate limited"));
    await vi.waitFor(() => expect(events.some((event) => event.type === "error")).toBe(true));

    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "error", code: "tts_rate_limited" });
    expect(service.getPendingSegmentCount("run-fail")).toBe(0);
    await service.finishAutoReadRun("run-fail");
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(2);
  });

  it("ends an auto-read run with no readable segments via stopped so the renderer is not stuck", async () => {
    const events: TtsPlaybackEvent[] = [];
    const synthesize = vi.fn(async (req: TtsSynthesisRequest) => ({
      audio: Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.from(req.text)]),
      format: "mp3" as const,
      mimeType: "audio/mpeg",
    }));
    const settings = {
      ...makeSettings(),
      modes: { chat: "auto" as const, work: "off" as const, code: "off" as const },
    };
    const service = new ChatTtsService({
      getSettings: () => settings,
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => makeSession(),
      notifyEvent: (_ownerId, event) => events.push(event),
      createPlaybackId: () => "pb-empty",
    });

    expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-empty", mode: "chat" })).toBe(true);

    // The reply contains only an image without alt text: nothing readable to speak.
    service.pushAutoReadDelta("run-empty", "![](https://example.com/image.png)");
    await service.finishAutoReadRun("run-empty");

    expect(events.map((e) => e.type)).toEqual(["started", "stopped"]);
    expect(events[1]).toMatchObject({
      type: "stopped",
      playbackId: "pb-empty",
      runId: "run-empty",
      reason: "no-readable-content",
    });
    expect(synthesize).not.toHaveBeenCalled();
  });

  it("isolates run identities so aborted or superseded runs never synthesize or emit", async () => {
    const events: Array<{ type: string; runId?: string }> = [];
    const synthesize = vi.fn(async (req: TtsSynthesisRequest) => ({
      audio: Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.from(req.text)]),
      format: "mp3" as const,
      mimeType: "audio/mpeg",
    }));
    const settings = {
      ...makeSettings(),
      modes: { chat: "auto" as const, work: "off" as const, code: "off" as const },
    };
    const service = new ChatTtsService({
      getSettings: () => settings,
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => makeSession(),
      notifyEvent: (_ownerId, event) => events.push(event as { type: string; runId?: string }),
    });

    service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-old", mode: "chat" });
    service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-new", mode: "chat" });

    service.pushAutoReadDelta("run-old", "旧运行的句子。下一句");
    await service.finishAutoReadRun("run-old");
    expect(synthesize).not.toHaveBeenCalled();

    service.pushAutoReadDelta("run-new", "新运行的句子。");
    await service.finishAutoReadRun("run-new");
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type !== "started").every((e) => e.runId === "run-new")).toBe(true);
  });

  it.each([
    { mode: "chat" as const, setting: "off" as const, expectAuto: false },
    { mode: "chat" as const, setting: "manual" as const, expectAuto: false },
    { mode: "chat" as const, setting: "auto" as const, expectAuto: true },
    { mode: "work" as const, setting: "off" as const, expectAuto: false },
    { mode: "work" as const, setting: "manual" as const, expectAuto: false },
    { mode: "work" as const, setting: "auto" as const, expectAuto: true },
    { mode: "code" as const, setting: "off" as const, expectAuto: false },
    { mode: "code" as const, setting: "manual" as const, expectAuto: false },
    { mode: "code" as const, setting: "auto" as const, expectAuto: true },
  ])("respects 3-mode x auto/manual/off matrix: mode=$mode setting=$setting", async ({ mode, setting, expectAuto }) => {
    const synthesize = vi.fn(async () => ({
      audio: Buffer.from([0x49, 0x44, 0x33, 0x03]),
      format: "mp3" as const,
      mimeType: "audio/mpeg",
    }));
    const settings = {
      ...makeSettings(),
      modes: { chat: "off" as const, work: "off" as const, code: "off" as const, [mode]: setting },
    };
    const service = new ChatTtsService({
      getSettings: () => settings,
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => makeSession({ mode }),
    });

    const started = service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: `run-${mode}-${setting}`, mode });
    expect(started).toBe(expectAuto);
    service.pushAutoReadDelta(`run-${mode}-${setting}`, "测试句子。");
    await service.finishAutoReadRun(`run-${mode}-${setting}`);
    expect(synthesize).toHaveBeenCalledTimes(expectAuto ? 1 : 0);
  });
});

describe("ChatTtsService segmented manual replay & cache reuse", () => {
  it("replays an auto-read multi-segment message with zero new engine calls and in the same segment order", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-replay-auto-"));
    try {
      const cache = new TtsAudioCache({ cacheRoot: tmpRoot });
      const events: TtsPlaybackEvent[] = [];
      const replyContent = "第一句已经完成了。第二句也已经完成了。第三句收尾！";
      const synthesize = vi.fn(async (req: TtsSynthesisRequest) => ({
        audio: Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.from(req.text)]),
        format: "mp3" as const,
        mimeType: "audio/mpeg",
      }));

      const settings = {
        ...makeSettings(),
        granularity: "sentence" as const,
        modes: { chat: "auto" as const, work: "off" as const, code: "off" as const },
      };
      const session = makeSession({
        messages: [
          {
            id: "m-persisted-reply",
            role: "model",
            content: replyContent,
            at: 2,
            sSettlement: {
              assistantEntryId: "m-persisted-reply",
              originalText: replyContent,
              runId: "run-auto-1",
              state: "success",
            },
          },
        ],
      });

      const service = new ChatTtsService({
        getSettings: () => settings,
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => session,
        cache,
        notifyEvent: (_ownerId, event) => events.push(event),
      });

      expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-auto-1", mode: "chat" })).toBe(true);
      service.pushAutoReadDelta("run-auto-1", "第一句已经完成了。第二句");
      service.pushAutoReadDelta("run-auto-1", "也已经完成了。第三句收尾！");
      await service.finishAutoReadRun("run-auto-1");

      const autoSegments = events.filter((e): e is Extract<TtsPlaybackEvent, { type: "segment" }> => e.type === "segment");
      expect(autoSegments).toHaveLength(3);
      const callsAfterAutoRead = synthesize.mock.calls.length;
      expect(callsAfterAutoRead).toBe(3);

      // Manual replay uses persisted messageId (different from runId) -> 0 new engine calls
      events.length = 0;
      const replayResult = await service.playMessage(10, {
        sessionId: "sess-1",
        messageId: "m-persisted-reply",
        generation: 1,
      });

      expect(replayResult.ok).toBe(true);
      expect(synthesize).toHaveBeenCalledTimes(callsAfterAutoRead);

      const replaySegments = events.filter((e): e is Extract<TtsPlaybackEvent, { type: "segment" }> => e.type === "segment");
      expect(replaySegments).toHaveLength(3);
      expect(replaySegments.map((s) => s.segmentIndex)).toEqual([0, 1, 2]);
      expect(replaySegments.map((s) => Buffer.from(s.audioBytes))).toEqual(
        autoSegments.map((s) => Buffer.from(s.audioBytes)),
      );
      expect(replaySegments.every((s) => s.messageId === "m-persisted-reply" && s.generation === 1)).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("synthesizes only the evicted segment when replaying a partially cached message", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-replay-evict-"));
    try {
      const segAudio = (label: string) => Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.alloc(40, label.charCodeAt(0))]);
      // Each segment is 43 bytes -> 3 segments = 129 bytes; maxBytes = 135 holds 3, adding a 4th evicts oldest (seg 0)
      const cache = new TtsAudioCache({ cacheRoot: tmpRoot, maxBytes: 135 });
      const events: TtsPlaybackEvent[] = [];
      const replyContent = "第一段内容很完整。第二段内容也很完整。第三段内容最后收尾。";
      const synthesize = vi.fn(async (req: TtsSynthesisRequest) => ({
        audio: segAudio(req.text[0]!),
        format: "mp3" as const,
        mimeType: "audio/mpeg",
      }));

      const settings = {
        ...makeSettings(),
        granularity: "sentence" as const,
        modes: { chat: "auto" as const, work: "off" as const, code: "off" as const },
      };
      const session = makeSession({
        messages: [
          {
            id: "m-evict",
            role: "model",
            content: replyContent,
            at: 2,
            sSettlement: { assistantEntryId: "m-evict", originalText: replyContent, runId: "run-ev", state: "success" },
          },
        ],
      });

      const service = new ChatTtsService({
        getSettings: () => settings,
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => session,
        cache,
        notifyEvent: (_ownerId, event) => events.push(event),
      });

      service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-ev", mode: "chat" });
      service.pushAutoReadDelta("run-ev", "第一段内容很完整。第");
      await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 15));
      service.pushAutoReadDelta("run-ev", "二段内容也很完整。第");
      await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
      await new Promise((r) => setTimeout(r, 15));
      service.pushAutoReadDelta("run-ev", "三段内容最后收尾。");
      await service.finishAutoReadRun("run-ev");
      expect(synthesize).toHaveBeenCalledTimes(3);

      // Stop auto-read and remove segment 0's cache files to simulate single-segment eviction
      service.stop(10);
      const seg0Digest = cache.computeKey({
        text: "第一段内容很完整。",
        engineId: "mossland",
        model: settings.mossland.model,
        voiceId: settings.mossland.voiceId,
        format: "mp3",
        region: "",
        textConversionVersion: 1,
      });
      fs.unlinkSync(path.join(tmpRoot, "tts", `${seg0Digest}.audio`));
      fs.unlinkSync(path.join(tmpRoot, "tts", `${seg0Digest}.meta.json`));

      synthesize.mockClear();
      events.length = 0;

      const replay = await service.playMessage(10, { sessionId: "sess-1", messageId: "m-evict", generation: 1 });
      expect(replay.ok).toBe(true);
      // Only segment 0 was evicted, so only segment 0 is synthesized
      expect(synthesize).toHaveBeenCalledTimes(1);
      expect(synthesize.mock.calls[0]![0].text).toBe("第一段内容很完整。");

      const replaySegments = events.filter((e): e is Extract<TtsPlaybackEvent, { type: "segment" }> => e.type === "segment");
      expect(replaySegments.map((s) => s.segmentIndex)).toEqual([0, 1, 2]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("serializes concurrent replay while auto-read is mid-publish without double synthesis or deleted entry", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-replay-race-"));
    try {
      const cache = new TtsAudioCache({ cacheRoot: tmpRoot });
      const text = "并发发布测试句子。";
      const audio = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x55, 0x66]);
      const synthesize = vi.fn(async () => ({
        audio,
        format: "mp3" as const,
        mimeType: "audio/mpeg",
      }));

      const settings = {
        ...makeSettings(),
        granularity: "sentence" as const,
        modes: { chat: "auto" as const, work: "off" as const, code: "off" as const },
      };
      const session = makeSession({
        messages: [
          {
            id: "m-race",
            role: "model",
            content: text,
            at: 2,
            sSettlement: { assistantEntryId: "m-race", originalText: text, runId: "run-race", state: "success" },
          },
        ],
      });

      const service = new ChatTtsService({
        getSettings: () => settings,
        getEngine: () => ({ id: "mossland", synthesize }),
        getSession: () => session,
        cache,
      });

      const realRename = fs.promises.rename.bind(fs.promises);
      let releaseMeta!: () => void;
      const metaHeld = new Promise<void>((resolve) => {
        releaseMeta = resolve;
      });
      let held = false;
      const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (!held && String(to).endsWith(".meta.json")) {
          held = true;
          await metaHeld;
        }
        return realRename(from, to);
      });

      try {
        service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-race", mode: "chat" });
        service.pushAutoReadDelta("run-race", text);
        const finishPromise = service.finishAutoReadRun("run-race");
        await vi.waitFor(() => expect(held).toBe(true));

        // Auto-read is mid-publish inside withKeyLock; start manual replay of the same text
        const replayPromise = service.playMessage(10, { sessionId: "sess-1", messageId: "m-race", generation: 1 });
        await new Promise((r) => setTimeout(r, 20));
        releaseMeta();

        await finishPromise;
        const replayResult = await replayPromise;
        expect(replayResult.ok).toBe(true);
        // No double synthesis
        expect(synthesize).toHaveBeenCalledTimes(1);
        // Entry remains intact on disk
        const hit = await cache.get({
          text,
          engineId: "mossland",
          model: settings.mossland.model,
          voiceId: settings.mossland.voiceId,
          format: "mp3",
          region: "",
          textConversionVersion: 1,
        });
        expect(hit?.audio.equals(audio)).toBe(true);
      } finally {
        renameSpy.mockRestore();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("ChatTtsService stop reply names the auto-read run it ends", () => {
  function makeService() {
    const settings = { ...makeSettings(), modes: { chat: "auto" as const, work: "off" as const, code: "off" as const } };
    const synthesize = vi.fn(async () => ({ audio: Buffer.from([1]), format: "mp3" as const, mimeType: "audio/mpeg" }));
    return new ChatTtsService({
      getSettings: () => settings,
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => makeSession(),
      notifyEvent: () => {},
      createPlaybackId: () => "pb-auto",
    });
  }

  it("returns the owner's latest auto-read run so the renderer can drop its segments already in flight", () => {
    const service = makeService();
    expect(service.stop(10, {})).toEqual({ ok: true });
    expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-1", mode: "chat" })).toBe(true);
    expect(service.stop(10, {})).toEqual({ ok: true, stoppedRunId: "run-1" });
    // The run already ended: its late segments are still the stopped run's.
    expect(service.stop(10, {})).toEqual({ ok: true, stoppedRunId: "run-1" });
    // Another window never learns this owner's run.
    expect(service.stop(11, {})).toEqual({ ok: true });
    // A stop aimed at a different playback leaves the auto-read run alone.
    expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-2", mode: "chat" })).toBe(true);
    expect(service.stop(10, { playbackId: "pb-other" })).toEqual({ ok: true });
    // A crashed or reloaded window starts over.
    service.cancelOwner(10);
    expect(service.stop(10, {})).toEqual({ ok: true });
  });
});
