// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatTtsApi, TtsPlaybackEvent } from "../../../../../shared/tts-types";
import { ChatTtsService } from "../../../../../main/features/chat/chat-tts-service";
import type { TtsSettings } from "../../../../../main/platform/settings/tts-settings";
import type { TtsSynthesisRequest } from "../../../../../main/platform/speech/tts/tts-engine";
import { AssistantTtsControls, ChatMessageList } from "./ChatMessageList";
import { ChatTtsController, sharedChatTtsController } from "./chat-tts-controller";

describe("AssistantTtsControls & ChatTtsController", () => {
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const audioInstances: Array<{
    play: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    paused: boolean;
    triggerEnded: () => void;
  }> = [];

  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    createdUrls.length = 0;
    revokedUrls.length = 0;
    audioInstances.length = 0;

    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => {
        const url = `blob:chat-tts-${createdUrls.length + 1}`;
        createdUrls.push(url);
        return url;
      }),
      revokeObjectURL: vi.fn((url: string) => {
        revokedUrls.push(url);
      }),
    });

    vi.stubGlobal(
      "Audio",
      class MockAudio {
        paused = true;
        private readonly listeners = new Map<string, Array<() => void>>();
        play = vi.fn(async () => {
          this.paused = false;
        });
        pause = vi.fn(() => {
          this.paused = true;
        });
        removeAttribute = vi.fn();
        load = vi.fn();
        addEventListener(type: string, cb: () => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(cb);
          this.listeners.set(type, list);
        }
        triggerEnded = () => {
          for (const cb of this.listeners.get("ended") ?? []) cb();
        };
        constructor() {
          audioInstances.push(this);
        }
      },
    );
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(["chat", "work", "code"] as const)("lets %s pause, resume and stop only the live automatic reading before the reply settles", async (mode) => {
    let emit!: (event: TtsPlaybackEvent) => void;
    const stop = vi.fn(async () => ({ ok: true }));
    const play = vi.fn();
    vi.stubGlobal("chatTts", { play, stop, onEvent: (cb: typeof emit) => { emit = cb; return () => {}; } });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
    for (const name of ["ResizeObserver", "IntersectionObserver"]) {
      vi.stubGlobal(name, class { observe() {} unobserve() {} disconnect() {} });
    }
    root = createRoot(container);
    const render = (streaming: boolean) => act(async () => {
      root!.render(createElement(ChatMessageList, { mode, preferredAddress: "", conversationId: "session", messages: [
        { id: "old", role: "assistant", content: "Previous answer" },
        { id: "user", role: "user", content: "Ask" },
        { id: "live", role: "assistant", content: "Current answer", streaming },
      ] }));
    });
    const labels = (answer: number) => [...container.querySelectorAll(".ff-message--assistant")[answer]!
      .querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
    const click = (label: string) => act(async () => { container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click(); });
    const segment = (segmentIndex: number): TtsPlaybackEvent => ({ type: "segment", runId: "auto-" + mode, sessionId: "session",
      playbackId: "pb-" + mode, segmentIndex, format: "mp3", mimeType: "audio/mpeg", audioBytes: new Uint8Array([1, 2, 3]) });
    try {
      await render(true);
      expect(labels(1)).toEqual([]);
      await act(async () => { emit(segment(0)); });
      expect(labels(0)).toEqual(["复制", "朗读"]);
      expect(labels(1)).toEqual(["暂停朗读", "停止朗读"]);
      await click("暂停朗读");
      await act(async () => { emit(segment(1)); });
      expect(labels(1)).toEqual(["继续朗读", "停止朗读"]);
      expect(audioInstances[0]!.paused).toBe(true);
      await click("继续朗读");
      expect(audioInstances[0]!.paused).toBe(false);
      await click("停止朗读");
      expect(stop.mock.calls).toEqual([[{}]]);
      await act(async () => { emit(segment(2)); });
      expect(audioInstances).toHaveLength(1);
      expect(labels(1)).toEqual([]);
      await render(false);
      expect(labels(1)).toEqual(mode === "chat" ? ["复制", "朗读", "重新生成最后一条回复"] : ["复制", "朗读"]);
      expect(play).not.toHaveBeenCalled();
    } finally {
      act(() => sharedChatTtsController.dispose());
    }
  });

  it("supports play, pause, resume, stop and revokes Blob URLs", async () => {
    const api: ChatTtsApi = {
      play: vi.fn(async ({ generation }) => ({
        ok: true as const,
        playbackId: "pb-1",
        generation,
        format: "mp3" as const,
        mimeType: "audio/mpeg",
        audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
      })),
      stop: vi.fn(async () => ({ ok: true })),
      onEvent: () => () => {},
    };
    const controller = new ChatTtsController(() => api);

    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AssistantTtsControls, { conversationId: "s1", messageId: "m1", controller }));
    });

    const playBtn = container.querySelector<HTMLButtonElement>('button[aria-label="朗读"]')!;
    await act(async () => {
      playBtn.click();
    });

    expect(createdUrls).toEqual(["blob:chat-tts-1"]);
    expect(audioInstances[0].play).toHaveBeenCalledTimes(1);

    const pauseBtn = container.querySelector<HTMLButtonElement>('button[aria-label="暂停朗读"]')!;
    act(() => {
      pauseBtn.click();
    });
    expect(audioInstances[0].pause).toHaveBeenCalledTimes(1);

    const resumeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="继续朗读"]')!;
    await act(async () => {
      resumeBtn.click();
    });
    expect(audioInstances[0].play).toHaveBeenCalledTimes(2);

    const stopBtn = container.querySelector<HTMLButtonElement>('button[aria-label="停止朗读"]')!;
    act(() => {
      stopBtn.click();
    });
    expect(revokedUrls).toEqual(["blob:chat-tts-1"]);
    expect(api.stop).toHaveBeenCalledWith({});
    controller.dispose();
  });

  it("enforces single-active playback and drops late audio after stop", async () => {
    let resolveFirst!: (val: unknown) => void;
    const play = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(async ({ generation }: { generation: number }) => ({
        ok: true,
        playbackId: "pb-2",
        generation,
        format: "mp3",
        mimeType: "audio/mpeg",
        audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
      }));
    const stop = vi.fn(async () => ({ ok: true }));
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    const api: ChatTtsApi = {
      play: play as ChatTtsApi["play"],
      stop,
      onEvent: (cb) => {
        emitEvent = cb;
        return () => {
          emitEvent = null;
        };
      },
    };
    const controller = new ChatTtsController(() => api);

    const p1 = controller.play("s1", "m1");
    await controller.play("s1", "m2");
    expect(createdUrls).toEqual(["blob:chat-tts-1"]);

    // Late audio for m1 arrives -> dropped
    resolveFirst({
      ok: true,
      playbackId: "pb-1",
      generation: 1,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
    });
    await p1;
    expect(createdUrls).toEqual(["blob:chat-tts-1"]);

    // Main preempts m2 -> stops and revokes Blob URL
    emitEvent?.({ type: "preempted", playbackId: "pb-2", reason: "preempted" });
    expect(revokedUrls).toEqual(["blob:chat-tts-1"]);
    expect(controller.getSnapshot()).toEqual({ activeMessageId: null, autoReading: false, state: "idle", errorMessage: null });
    controller.dispose();
  });

  it("cleans up Blob URLs when component unmounts", async () => {
    const api: ChatTtsApi = {
      play: vi.fn(async ({ generation }) => ({
        ok: true as const,
        playbackId: "pb-unmount",
        generation,
        format: "mp3" as const,
        mimeType: "audio/mpeg",
        audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
      })),
      stop: vi.fn(async () => ({ ok: true })),
      onEvent: () => () => {},
    };
    const controller = new ChatTtsController(() => api);

    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AssistantTtsControls, { conversationId: "s1", messageId: "m1", controller }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="朗读"]')!.click();
    });
    expect(createdUrls).toEqual(["blob:chat-tts-1"]);

    act(() => {
      root!.unmount();
      root = null;
    });
    expect(revokedUrls).toEqual(["blob:chat-tts-1"]);
    controller.dispose();
  });

  it("plays auto-read segments in order and isolates run/session identity after switching or cancelling", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    const stop = vi.fn(async () => ({ ok: true }));
    const api: ChatTtsApi = {
      play: vi.fn(),
      stop,
      onEvent: (cb) => {
        emitEvent = cb;
        return () => {
          emitEvent = null;
        };
      },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");

    // Emit two segments for run-1 while segment 0 is still playing
    emitEvent!({
      type: "segment",
      playbackId: "pb-auto-1",
      runId: "run-1",
      sessionId: "sess-1",
      segmentIndex: 0,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x01]),
    });
    emitEvent!({
      type: "segment",
      playbackId: "pb-auto-1",
      runId: "run-1",
      sessionId: "sess-1",
      segmentIndex: 1,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x02]),
    });

    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    expect(createdUrls).toEqual(["blob:chat-tts-1"]);

    // Switch conversation -> stops active playback, clears queue, ignores late segments from old session/run
    controller.setActiveSessionId("sess-2");
    expect(revokedUrls).toEqual(["blob:chat-tts-1"]);
    expect(stop).toHaveBeenCalled();

    // Late segment from old run-1 in sess-1 -> never plays
    emitEvent!({
      type: "segment",
      playbackId: "pb-auto-1",
      runId: "run-1",
      sessionId: "sess-1",
      segmentIndex: 2,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]),
    });
    expect(audioInstances).toHaveLength(1);

    // Even if switched back to sess-1, a late segment from cancelled run-1 never plays
    controller.setActiveSessionId("sess-1");
    emitEvent!({
      type: "segment",
      playbackId: "pb-auto-1",
      runId: "run-1",
      sessionId: "sess-1",
      segmentIndex: 3,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x04]),
    });
    expect(audioInstances).toHaveLength(1);

    // A new run-2 in sess-1 plays normally
    emitEvent!({
      type: "segment",
      playbackId: "pb-auto-2",
      runId: "run-2",
      sessionId: "sess-1",
      segmentIndex: 0,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x05]),
    });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(2));

    controller.dispose();
  });

  it("shows a current auto-read error that arrives before the first segment", async () => {
    let emitEvent: ((event: TtsPlaybackEvent) => void) | null = null;
    const api: ChatTtsApi = {
      play: vi.fn(),
      stop: vi.fn(async () => ({ ok: true })),
      onEvent: (callback) => {
        emitEvent = callback;
        return () => { emitEvent = null; };
      },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");
    await act(async () => { await Promise.resolve(); });

    emitEvent!({ type: "started", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1" });
    expect(controller.getSnapshot()).toMatchObject({ autoReading: true, state: "synthesizing" });
    emitEvent!({
      type: "error",
      playbackId: "pb-auto",
      runId: "run-auto",
      sessionId: "sess-1",
      code: "tts_auth_failed",
      message: "语音合成认证失败",
    });

    expect(controller.getSnapshot()).toEqual({
      activeMessageId: null,
      autoReading: false,
      state: "error",
      errorMessage: "语音合成认证失败",
      autoReadErrorSessionId: "sess-1",
    });
    controller.dispose();
  });

  it("shows an auto-read error only on the latest answer in its session and clears it for a newer run", async () => {
    let emitEvent: ((event: TtsPlaybackEvent) => void) | null = null;
    const api: ChatTtsApi = {
      play: vi.fn(),
      stop: vi.fn(async () => ({ ok: true })),
      onEvent: (callback) => {
        emitEvent = callback;
        return () => { emitEvent = null; };
      },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");

    root = createRoot(container);
    await act(async () => {
      root!.render(createElement("div", null,
        createElement("div", { "data-message-id": "m-old" },
          createElement(AssistantTtsControls, { conversationId: "sess-1", messageId: "m-old", controller })),
        createElement("div", { "data-message-id": "m-latest" },
          createElement(AssistantTtsControls, { conversationId: "sess-1", messageId: "m-latest", latestAnswer: true, controller })),
        createElement("div", { "data-message-id": "m-other-session" },
          createElement(AssistantTtsControls, { conversationId: "sess-2", messageId: "m-other-session", latestAnswer: true, controller })),
      ));
    });
    const labelsFor = (messageId: string) => {
      const controls = container.querySelector(`[data-message-id="${messageId}"]`);
      return [...(controls?.querySelectorAll("button") ?? [])].map((button) => button.getAttribute("aria-label"));
    };

    await act(async () => {
      emitEvent!({ type: "started", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1" });
      emitEvent!({
        type: "error",
        playbackId: "pb-auto",
        runId: "run-auto",
        sessionId: "sess-1",
        code: "tts_auth_failed",
        message: "语音合成认证失败",
      });
    });

    expect(container.querySelector('[data-message-id="m-latest"] [role="status"]')?.textContent).toBe("语音合成认证失败");
    expect(container.querySelector('[data-message-id="m-old"] [role="status"]')).toBeNull();
    expect(container.querySelector('[data-message-id="m-other-session"] [role="status"]')).toBeNull();
    expect(labelsFor("m-old")).toEqual(["朗读"]);
    expect(labelsFor("m-latest")).toEqual(["朗读"]);
    expect(labelsFor("m-other-session")).toEqual(["朗读"]);
    expect(controller.getSnapshot()).toMatchObject({ state: "error", autoReadErrorSessionId: "sess-1" });

    await act(async () => {
      emitEvent!({ type: "started", playbackId: "pb-new", runId: "run-new", sessionId: "sess-1" });
    });
    expect(controller.getSnapshot()).toMatchObject({ autoReading: true, state: "synthesizing", errorMessage: null });
    expect(controller.getSnapshot()).not.toHaveProperty("autoReadErrorSessionId");
    expect(container.querySelector('[data-message-id="m-latest"] [role="status"]')).toBeNull();
    expect(container.querySelector('[data-message-id="m-latest"] button[aria-label="停止合成"]')).not.toBeNull();

    await act(async () => {
      emitEvent!({
        type: "error",
        playbackId: "pb-new",
        runId: "run-new",
        sessionId: "sess-1",
        code: "tts_network_error",
        message: "网络连接失败",
      });
    });
    expect(container.querySelector('[data-message-id="m-latest"] [role="status"]')?.textContent).toBe("网络连接失败");
    await act(async () => {
      controller.setActiveSessionId("sess-2");
    });
    expect(controller.getSnapshot()).toEqual({ activeMessageId: null, autoReading: false, state: "idle", errorMessage: null });
    expect(container.querySelector('[role="status"]')).toBeNull();
    act(() => controller.dispose());
  });

  it("shows a current auto-read error while waiting between segments", async () => {
    let emitEvent: ((event: TtsPlaybackEvent) => void) | null = null;
    const api: ChatTtsApi = {
      play: vi.fn(),
      stop: vi.fn(async () => ({ ok: true })),
      onEvent: (callback) => {
        emitEvent = callback;
        return () => { emitEvent = null; };
      },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");
    await act(async () => { await Promise.resolve(); });
    emitEvent!({ type: "started", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1" });
    emitEvent!({
      type: "segment",
      playbackId: "pb-auto",
      runId: "run-auto",
      sessionId: "sess-1",
      segmentIndex: 0,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x01]),
    });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    await act(async () => { audioInstances[0]!.triggerEnded(); });
    expect(controller.getSnapshot()).toMatchObject({ state: "idle" });

    emitEvent!({
      type: "error",
      playbackId: "pb-auto",
      runId: "run-auto",
      sessionId: "sess-1",
      code: "tts_network_error",
      message: "网络连接失败",
    });

    expect(controller.getSnapshot()).toEqual({
      activeMessageId: null,
      autoReading: false,
      state: "error",
      errorMessage: "网络连接失败",
      autoReadErrorSessionId: "sess-1",
    });
    controller.dispose();
  });

  it("ignores an auto-read error that arrives after its run was cancelled", async () => {
    let emitEvent: ((event: TtsPlaybackEvent) => void) | null = null;
    const api: ChatTtsApi = {
      play: vi.fn(),
      stop: vi.fn(async () => ({ ok: true })),
      onEvent: (callback) => {
        emitEvent = callback;
        return () => { emitEvent = null; };
      },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");
    await act(async () => { await Promise.resolve(); });
    emitEvent!({ type: "started", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1" });
    controller.stop();
    emitEvent!({
      type: "error",
      playbackId: "pb-auto",
      runId: "run-auto",
      sessionId: "sess-1",
      code: "tts_network_error",
      message: "网络连接失败",
    });

    expect(controller.getSnapshot()).toEqual({
      activeMessageId: null,
      autoReading: false,
      state: "idle",
      errorMessage: null,
    });
    controller.dispose();
  });

  it("starts a new run's first segment in the same window while the old run's segment is still playing", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    const api: ChatTtsApi = { play: vi.fn(), stop: vi.fn(async () => ({ ok: true })), onEvent: (cb) => { emitEvent = cb; return () => { emitEvent = null; }; } };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");
    const segment = (runId: string, playbackId: string, index: number) => ({
      type: "segment" as const, playbackId, runId, sessionId: "sess-1", segmentIndex: index,
      format: "mp3" as const, mimeType: "audio/mpeg", audioBytes: new Uint8Array([0x49, 0x44, 0x33, index]),
    });
    emitEvent!(segment("run-1", "pb-1", 0));
    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    expect(audioInstances[0]!.paused).toBe(false);

    // run-1 is still playing when run-2's first segment arrives: run-2 must start, not wait behind the stopped player.
    emitEvent!(segment("run-2", "pb-2", 0));
    await vi.waitFor(() => expect(audioInstances).toHaveLength(2));
    expect(audioInstances[1]!.play).toHaveBeenCalledTimes(1);
    // The stopped run-1 player finishing late must not advance run-2's queue twice.
    audioInstances[0]!.triggerEnded();
    expect(audioInstances).toHaveLength(2);
    controller.dispose();
  });

  it("shows pause and stop on the latest answer while it is being read automatically, and stops the whole read", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    const stop = vi.fn(async () => ({ ok: true }));
    const api: ChatTtsApi = { play: vi.fn(), stop, onEvent: (cb) => { emitEvent = cb; return () => { emitEvent = null; }; } };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement("div", null,
        createElement(AssistantTtsControls, { key: "old", conversationId: "sess-1", messageId: "m-old", controller }),
        createElement("hr"),
        createElement(AssistantTtsControls, { key: "new", conversationId: "sess-1", messageId: "m-new", latestAnswer: true, controller }),
      ));
    });
    const buttonsAfterRule = () => [...container.querySelectorAll("hr ~ button")].map((b) => b.getAttribute("aria-label"));
    const buttonsBeforeRule = () => [...container.querySelectorAll("button")].filter((b) => !b.matches("hr ~ button")).map((b) => b.getAttribute("aria-label"));
    expect(buttonsAfterRule()).toEqual(["朗读"]);

    await act(async () => {
      emitEvent!({ type: "segment", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1", segmentIndex: 0,
        format: "mp3", mimeType: "audio/mpeg", audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]) });
    });
    await vi.waitFor(() => expect(buttonsAfterRule()).toEqual(["暂停朗读", "停止朗读"]));
    // Older answers are not the one being read.
    expect(buttonsBeforeRule()).toEqual(["朗读"]);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('hr ~ button[aria-label="停止朗读"]')!.click();
    });
    expect(stop).toHaveBeenCalledWith({});
    expect(controller.getSnapshot()).toEqual({ activeMessageId: null, autoReading: false, state: "idle", errorMessage: null });
    expect(buttonsAfterRule()).toEqual(["朗读"]);
    controller.dispose();
  });

  it("stops a newer auto-read run when old audio is playing and its first segment is pending", async () => {
    let resolveSecondSynthesis!: (result: { audio: Buffer; format: "mp3"; mimeType: string }) => void;
    const synthesize = vi.fn((request: TtsSynthesisRequest) =>
      request.text.includes("B")
        ? new Promise<{ audio: Buffer; format: "mp3"; mimeType: string }>((resolve) => {
            resolveSecondSynthesis = resolve;
          })
        : Promise.resolve({ audio: Buffer.from([0x49, 0x44, 0x33, 1]), format: "mp3" as const, mimeType: "audio/mpeg" }),
    );
    const settings: TtsSettings = {
      enabled: true,
      engine: "mossland",
      modes: { chat: "auto", work: "off", code: "off" },
      mossland: { apiKey: "", voiceId: "voice", model: "model", format: "mp3" },
      minimax: { apiKey: "", voiceId: "voice", model: "model", format: "mp3", region: "cn" },
    };
    let playbackId = 0;
    let emitEvent: ((event: TtsPlaybackEvent) => void) | null = null;
    const service = new ChatTtsService({
      getSettings: () => settings,
      getEngine: () => ({ id: "mossland", synthesize }),
      getSession: () => null,
      notifyEvent: (_ownerId, event) => emitEvent?.(event),
      createPlaybackId: () => `pb-${++playbackId}`,
    });
    const api: ChatTtsApi = {
      play: vi.fn(),
      stop: vi.fn(async (request) => service.stop(10, request)),
      onEvent: (callback) => {
        emitEvent = callback;
        return () => {
          emitEvent = null;
        };
      },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");

    expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-a", mode: "chat" })).toBe(true);
    service.pushAutoReadDelta("run-a", "A sentence long enough to play.");
    await service.finishAutoReadRun("run-a");
    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));

    expect(service.startAutoReadRun({ ownerId: 10, sessionId: "sess-1", runId: "run-b", mode: "chat" })).toBe(true);
    service.pushAutoReadDelta("run-b", "B sentence waiting in synthesis.");
    const finishSecondRun = service.finishAutoReadRun("run-b");
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));

    await act(async () => {
      controller.stop();
    });
    expect(api.stop).toHaveBeenLastCalledWith({});

    resolveSecondSynthesis({ audio: Buffer.from([0x49, 0x44, 0x33, 2]), format: "mp3", mimeType: "audio/mpeg" });
    await finishSecondRun;
    await act(async () => {
      await Promise.resolve();
    });

    expect(audioInstances).toHaveLength(1);
    expect(controller.getSnapshot()).toEqual({ activeMessageId: null, autoReading: false, state: "idle", errorMessage: null });
    controller.dispose();
  });

  it("a new auto-read run taking over a playing manual replay drops the replay's queued segments", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    let receivedGen = 0;
    const play = vi.fn(({ generation }: { generation: number }) => {
      receivedGen = generation;
      return new Promise(() => {});
    });
    const api: ChatTtsApi = { play: play as unknown as ChatTtsApi["play"], stop: vi.fn(async () => ({ ok: true })),
      onEvent: (cb) => { emitEvent = cb; return () => { emitEvent = null; }; } };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");

    await act(async () => { void controller.play("sess-1", "m-1"); });
    const manual = (segmentIndex: number): TtsPlaybackEvent => ({ type: "segment", playbackId: "pb-manual", runId: "pb-manual",
      sessionId: "sess-1", messageId: "m-1", generation: receivedGen, segmentIndex, format: "mp3", mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x10 + segmentIndex]) });
    await act(async () => {
      emitEvent!(manual(0));
      emitEvent!(manual(1));
      emitEvent!(manual(2));
    });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));

    const autoBytes = new Uint8Array([0x49, 0x44, 0x33, 0x20]);
    await act(async () => {
      emitEvent!({ type: "segment", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1", segmentIndex: 0,
        format: "mp3", mimeType: "audio/mpeg", audioBytes: autoBytes });
    });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(2));
    expect(controller.getSnapshot()).toEqual({ activeMessageId: null, autoReading: true, state: "playing", errorMessage: null });

    // The auto segment ends: nothing from the superseded replay plays after it.
    await act(async () => { audioInstances[1]!.triggerEnded(); });
    expect(audioInstances).toHaveLength(2);
    expect(controller.getSnapshot().state).toBe("idle");
    controller.dispose();
  });

  it("a newer auto-read run takes over a manual replay that is waiting between its segments", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    let receivedGen = 0;
    let resolvePlay!: (value: unknown) => void;
    const play = vi.fn(({ generation }: { generation: number }) => {
      receivedGen = generation;
      return new Promise((resolve) => { resolvePlay = resolve; });
    });
    const api: ChatTtsApi = { play: play as unknown as ChatTtsApi["play"], stop: vi.fn(async () => ({ ok: true })),
      onEvent: (cb) => { emitEvent = cb; return () => { emitEvent = null; }; } };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");

    let playPromise!: Promise<void>;
    await act(async () => { playPromise = controller.play("sess-1", "m-1"); });
    await act(async () => {
      emitEvent!({ type: "segment", playbackId: "pb-manual", runId: "pb-manual", sessionId: "sess-1", messageId: "m-1",
        generation: receivedGen, segmentIndex: 0, format: "mp3", mimeType: "audio/mpeg", audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x30]) });
    });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    // The first manual segment ends while the next is still being synthesized.
    await act(async () => { audioInstances[0]!.triggerEnded(); });
    expect(controller.getSnapshot()).toMatchObject({ activeMessageId: "m-1", state: "synthesizing" });

    const auto = (segmentIndex: number): TtsPlaybackEvent => ({ type: "segment", playbackId: "pb-auto", runId: "run-auto",
      sessionId: "sess-1", segmentIndex, format: "mp3", mimeType: "audio/mpeg", audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x40 + segmentIndex]) });
    await act(async () => { emitEvent!(auto(0)); });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(2));
    await act(async () => {
      resolvePlay({ ok: false, code: "tts_cancelled", message: "语音合成已取消", generation: receivedGen });
      await playPromise;
    });
    await act(async () => { emitEvent!(auto(1)); });
    await act(async () => { audioInstances[1]!.triggerEnded(); });

    expect(audioInstances).toHaveLength(3);
    expect(controller.getSnapshot()).toEqual({ activeMessageId: null, autoReading: true, state: "playing", errorMessage: null });
    controller.dispose();
  });

  it("a stop before any auto-read segment arrived drops that run's first segment when it lands late", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    const pendingStops: Array<(value: { ok: boolean; stoppedRunId?: string }) => void> = [];
    const resolveStop = (value: { ok: boolean; stoppedRunId?: string }) => { for (const resolve of pendingStops.splice(0)) resolve(value); };
    const stop = vi.fn(() => new Promise<{ ok: boolean; stoppedRunId?: string }>((resolve) => { pendingStops.push(resolve); }));
    const api: ChatTtsApi = { play: vi.fn(), stop, onEvent: (cb) => { emitEvent = cb; return () => { emitEvent = null; }; } };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");
    await act(async () => { resolveStop({ ok: true }); });
    stop.mockClear();
    const autoSegment = (runId: string, segmentIndex: number): TtsPlaybackEvent => ({ type: "segment", playbackId: `pb-${runId}`, runId,
      sessionId: "sess-1", segmentIndex, format: "mp3", mimeType: "audio/mpeg", audioBytes: new Uint8Array([0x49, 0x44, 0x33, segmentIndex]) });

    act(() => { controller.stop(); });
    expect(stop).toHaveBeenCalledTimes(1);
    // Main sent the old run's first segment before it handled the stop.
    await act(async () => { emitEvent!(autoSegment("run-old", 0)); });
    expect(audioInstances).toHaveLength(0);
    await act(async () => { resolveStop({ ok: true, stoppedRunId: "run-old" }); });
    await act(async () => { emitEvent!(autoSegment("run-old", 1)); });

    expect(audioInstances).toHaveLength(0);
    expect(controller.getSnapshot()).toEqual({ activeMessageId: null, autoReading: false, state: "idle", errorMessage: null });

    // A segment of another run held during a stop still plays once the stop is answered.
    act(() => { controller.stop(); });
    await act(async () => { emitEvent!(autoSegment("run-new", 0)); });
    expect(audioInstances).toHaveLength(0);
    await act(async () => { resolveStop({ ok: true, stoppedRunId: "run-old" }); });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    expect(controller.getSnapshot()).toMatchObject({ autoReading: true, state: "playing" });
    controller.dispose();
  });

  it("stopping between two auto-read segments also drops the run's next segment when it arrives late", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    const api: ChatTtsApi = { play: vi.fn(), stop: vi.fn(async () => ({ ok: true })), onEvent: (cb) => { emitEvent = cb; return () => { emitEvent = null; }; } };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");
    const autoSegment = (segmentIndex: number): TtsPlaybackEvent => ({ type: "segment", playbackId: "pb-auto", runId: "run-auto",
      sessionId: "sess-1", segmentIndex, format: "mp3", mimeType: "audio/mpeg", audioBytes: new Uint8Array([0x49, 0x44, 0x33, segmentIndex]) });

    await act(async () => { emitEvent!(autoSegment(0)); });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    // Segment 0 finishes while segment 1 is still being synthesized: the queue is briefly empty.
    await act(async () => { audioInstances[0]!.triggerEnded(); });
    act(() => { controller.stop(); });
    await act(async () => { emitEvent!(autoSegment(1)); });

    expect(audioInstances).toHaveLength(1);
    expect(controller.getSnapshot()).toEqual({ activeMessageId: null, autoReading: false, state: "idle", errorMessage: null });

    // A later, separate auto-read run still plays.
    await act(async () => {
      emitEvent!({ ...autoSegment(0), runId: "run-next", playbackId: "pb-next" });
    });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(2));
    controller.dispose();
  });

  it("a manual request wins over a late segment from the auto-read run that started before it", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    let resolvePlay!: (value: unknown) => void;
    const play = vi.fn(() => new Promise((resolve) => { resolvePlay = resolve; }));
    const api: ChatTtsApi = {
      play: play as unknown as ChatTtsApi["play"],
      stop: vi.fn(async () => ({ ok: true })),
      onEvent: (cb) => { emitEvent = cb; return () => { emitEvent = null; }; },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");

    // The user clicks an older message before the auto-read run has sent its first segment.
    const manual = controller.play("sess-1", "m-history");
    emitEvent!({ type: "segment", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1", segmentIndex: 0,
      format: "mp3", mimeType: "audio/mpeg", audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x01]) });
    expect(audioInstances).toHaveLength(0);
    expect(controller.getSnapshot()).toMatchObject({ activeMessageId: "m-history", autoReading: false, state: "synthesizing" });

    resolvePlay({ ok: true, playbackId: "pb-manual", generation: 1, format: "mp3", mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x02]) });
    await manual;
    expect(audioInstances).toHaveLength(1);
    expect(controller.getSnapshot()).toMatchObject({ activeMessageId: "m-history", state: "playing" });

    // More segments from that older run stay dropped.
    emitEvent!({ type: "segment", playbackId: "pb-auto", runId: "run-auto", sessionId: "sess-1", segmentIndex: 1,
      format: "mp3", mimeType: "audio/mpeg", audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x03]) });
    expect(audioInstances).toHaveLength(1);
    expect(controller.getSnapshot()).toMatchObject({ activeMessageId: "m-history", state: "playing" });
    controller.dispose();
  });

  it("plays segmented manual replay in order while preserving activeMessageId and pause/stop controls", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    const stop = vi.fn(async () => ({ ok: true }));
    let resolvePlay!: (value: unknown) => void;
    let receivedGen = 0;
    const play = vi.fn(({ generation }: { generation: number }) => {
      receivedGen = generation;
      return new Promise((resolve) => {
        resolvePlay = (val) => resolve({ ...(val as Record<string, unknown>), generation });
      });
    });
    const api: ChatTtsApi = {
      play: play as unknown as ChatTtsApi["play"],
      stop,
      onEvent: (cb) => {
        emitEvent = cb;
        return () => {
          emitEvent = null;
        };
      },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");

    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AssistantTtsControls, { conversationId: "sess-1", messageId: "m-1", controller }));
    });

    let playPromise!: Promise<void>;
    await act(async () => {
      playPromise = controller.play("sess-1", "m-1");
    });

    // Manual segments arrive before api.play resolves
    await act(async () => {
      emitEvent!({
        type: "segment",
        playbackId: "pb-manual-seg",
        runId: "pb-manual-seg",
        sessionId: "sess-1",
        messageId: "m-1",
        generation: receivedGen,
        segmentIndex: 0,
        format: "mp3",
        mimeType: "audio/mpeg",
        audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x01]),
      });
      emitEvent!({
        type: "segment",
        playbackId: "pb-manual-seg",
        runId: "pb-manual-seg",
        sessionId: "sess-1",
        messageId: "m-1",
        generation: receivedGen,
        segmentIndex: 1,
        format: "mp3",
        mimeType: "audio/mpeg",
        audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x02]),
      });
    });

    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    expect(controller.getSnapshot()).toEqual({
      activeMessageId: "m-1",
      autoReading: false,
      state: "playing",
      errorMessage: null,
    });
    expect(container.querySelector('button[aria-label="暂停朗读"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="停止朗读"]')).not.toBeNull();

    // Resolving api.play must NOT re-play segment 0
    await act(async () => {
      resolvePlay({
        ok: true,
        playbackId: "pb-manual-seg",
        format: "mp3",
        mimeType: "audio/mpeg",
        audioBytes: new Uint8Array([0x49, 0x44, 0x33, 0x01]),
      });
      await playPromise;
    });
    expect(audioInstances).toHaveLength(1);
    expect(controller.getSnapshot().activeMessageId).toBe("m-1");

    // Pause and resume during segment 0
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="暂停朗读"]')!.click();
    });
    expect(controller.getSnapshot().state).toBe("paused");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="继续朗读"]')!.click();
    });
    expect(controller.getSnapshot().state).toBe("playing");

    // Segment 0 ends -> segment 1 starts
    await act(async () => {
      audioInstances[0]!.triggerEnded();
    });
    await vi.waitFor(() => expect(audioInstances).toHaveLength(2));
    expect(controller.getSnapshot()).toMatchObject({ activeMessageId: "m-1", autoReading: false, state: "playing" });

    // Segment 1 ends -> resets to idle
    await act(async () => {
      audioInstances[1]!.triggerEnded();
    });
    expect(controller.getSnapshot()).toEqual({
      activeMessageId: null,
      autoReading: false,
      state: "idle",
      errorMessage: null,
    });
    controller.dispose();
  });

  it("drops a manual replay segment that arrives after the user stopped it instead of playing it as auto-read", async () => {
    let emitEvent: ((ev: TtsPlaybackEvent) => void) | null = null;
    let receivedGen = 0;
    const play = vi.fn(({ generation }: { generation: number }) => {
      receivedGen = generation;
      return new Promise(() => {});
    });
    const api: ChatTtsApi = {
      play: play as unknown as ChatTtsApi["play"],
      stop: vi.fn(async () => ({ ok: true })),
      onEvent: (cb) => {
        emitEvent = cb;
        return () => {
          emitEvent = null;
        };
      },
    };
    const controller = new ChatTtsController(() => api);
    controller.ensureSubscribed();
    controller.setActiveSessionId("sess-1");

    await act(async () => {
      void controller.play("sess-1", "m-1");
    });
    act(() => {
      controller.stop("m-1");
    });

    const lateSegment = (segmentIndex: number): TtsPlaybackEvent => ({
      type: "segment",
      playbackId: "pb-manual-late",
      runId: "pb-manual-late",
      sessionId: "sess-1",
      messageId: "m-1",
      generation: receivedGen,
      segmentIndex,
      format: "mp3",
      mimeType: "audio/mpeg",
      audioBytes: new Uint8Array([0x49, 0x44, 0x33, segmentIndex]),
    });
    await act(async () => {
      emitEvent!(lateSegment(0));
      emitEvent!(lateSegment(1));
    });

    expect(audioInstances).toHaveLength(0);
    expect(controller.getSnapshot()).toEqual({
      activeMessageId: null,
      autoReading: false,
      state: "idle",
      errorMessage: null,
    });
    controller.dispose();
  });
});
