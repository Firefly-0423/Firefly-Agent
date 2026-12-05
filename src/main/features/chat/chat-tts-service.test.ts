import { describe, expect, it, vi } from "vitest";
import type { ChatSession } from "../../../shared/chat-types";
import type { TtsPlaybackEvent } from "../../../shared/tts-types";
import type { TtsSettings } from "../../platform/settings/tts-settings";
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
});
