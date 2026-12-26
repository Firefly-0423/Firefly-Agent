import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import { registerChatTtsIpc } from "./chat-tts-ipc";
import type { ChatTtsService } from "./chat-tts-service";

function makeWebContents(id: number): WebContents & EventEmitter {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id,
    isDestroyed: () => false,
    mainFrame: { id: `main-${id}` },
  }) as unknown as WebContents & EventEmitter;
}

describe("registerChatTtsIpc", () => {
  it("rejects unauthorized senders and frames without calling service", async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipc: Pick<IpcScope, "handle"> = {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
        return () => {};
      },
    };

    const chatOwner = makeWebContents(10);
    const otherWindow = makeWebContents(99);
    const service = {
      playMessage: vi.fn(),
      stop: vi.fn(),
      cancelOwner: vi.fn(),
      cancelAll: vi.fn(),
    } as unknown as ChatTtsService;

    registerChatTtsIpc({ ipc, getChatContents: () => chatOwner, service });

    const playHandler = handlers.get(IPC.CHAT_TTS_PLAY)!;
    const stopHandler = handlers.get(IPC.CHAT_TTS_STOP)!;

    // Wrong window
    expect(await playHandler({ sender: otherWindow, senderFrame: otherWindow.mainFrame } as unknown as IpcMainInvokeEvent, {})).toMatchObject({
      ok: false,
      code: "tts_forbidden",
    });
    // Subframe of owner window
    expect(await stopHandler({ sender: chatOwner, senderFrame: { id: "subframe" } } as unknown as IpcMainInvokeEvent, {})).toMatchObject({
      ok: false,
      code: "tts_forbidden",
    });

    expect(service.playMessage).not.toHaveBeenCalled();
    expect(service.stop).not.toHaveBeenCalled();
  });

  it("denies a known authentic private side session before any ordinary TTS service call", async () => {
    const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
    const { createActiveChatTargetRegistry } = await import("../../platform/interaction/active-chat-target");
    const handlers = new Map<string, (...args: any[]) => any>();
    const ipc: Pick<IpcScope, "handle"> = { handle: (channel, handler) => { handlers.set(channel, handler); } };
    const chatOwner = makeWebContents(10), targets = createActiveChatTargetRegistry();
    const caller = { sender: chatOwner, senderFrame: chatOwner.mainFrame } as unknown as IpcMainInvokeEvent;
    targets.setActive({ sender: chatOwner, sessionId: "ordinary-tts-parent", mode: "chat", rendererTargetId: "foreground" });
    const scope = {}, document = new AbortController(), model = new AbortController();
    const privateOwner = createSideChatOwner({
      targets, getChatWindow: () => ({ webContents: chatOwner, isDestroyed: () => false }),
      getDocumentSignal: (_caller, key) => key === "page-key" ? document.signal : undefined,
      readParent: () => ({ id: "ordinary-tts-parent", mode: "chat", modelProfileId: "saved-model", scope, selectionRevision: 0 }),
      createTemporary: modelProfileId => ({ id: "known-private-tts-side", mode: "chat", temporary: true, modelProfileId }),
      acquireModelLease: () => ({ signal: model.signal, release() {} }), onRevoked() {}, onParentAuthorityChanged: () => () => {},
    });
    const playMessage = vi.fn(async () => ({ ok: true }));
    const service = { playMessage, stop: vi.fn(), cancelOwner: vi.fn(), cancelAll: vi.fn() } as unknown as ChatTtsService;
    const registration = registerChatTtsIpc({ ipc, getChatContents: () => chatOwner, service });
    try {
      const side = privateOwner.open(caller, "ordinary-tts-parent", "page-key");
      expect(await handlers.get(IPC.CHAT_TTS_PLAY)!(caller, { sessionId: side.sessionId, messageId: "known-side-answer", generation: 1 }))
        .toMatchObject({ ok: false, code: "tts_forbidden" });
      // The service trims normal IDs before resolving a session. Its IPC guard must match that normalization.
      expect(await handlers.get(IPC.CHAT_TTS_PLAY)!(caller, { sessionId: ` \t${side.sessionId}\r\n `, messageId: "known-side-answer", generation: 1 }))
        .toMatchObject({ ok: false, code: "tts_forbidden" });
      expect(playMessage).not.toHaveBeenCalled();
      expect(chatOwner.listenerCount("render-process-gone")).toBe(0);
      const ordinary = { sessionId: " \tordinary-tts-parent\r\n ", messageId: "ordinary-assistant", generation: 2 };
      expect(await handlers.get(IPC.CHAT_TTS_PLAY)!(caller, ordinary)).toEqual({ ok: true });
      expect(playMessage).toHaveBeenCalledExactlyOnceWith(chatOwner.id, ordinary);
      expect(chatOwner.listenerCount("render-process-gone")).toBe(1);
    } finally { registration.dispose(); await privateOwner.dispose(); targets.dispose(); }
  });

  it("cancels owner playback on main-frame navigation and window destruction", async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipc: Pick<IpcScope, "handle"> = {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
        return () => {};
      },
    };

    const chatOwner = makeWebContents(10);
    const service = {
      playMessage: vi.fn(async () => ({ ok: true })),
      stop: vi.fn(() => ({ ok: true })),
      cancelOwner: vi.fn(),
      cancelAll: vi.fn(),
    } as unknown as ChatTtsService;

    registerChatTtsIpc({ ipc, getChatContents: () => chatOwner, service });

    await handlers.get(IPC.CHAT_TTS_PLAY)!(
      { sender: chatOwner, senderFrame: chatOwner.mainFrame } as unknown as IpcMainInvokeEvent,
      { sessionId: "s1", messageId: "m1", generation: 1 },
    );

    chatOwner.emit("did-start-navigation", { isMainFrame: false });
    expect(service.cancelOwner).not.toHaveBeenCalled();

    chatOwner.emit("did-start-navigation", { isMainFrame: true });
    expect(service.cancelOwner).toHaveBeenCalledWith(10);
  });
  it("binds the chat window's crash, reload and destroy cancellation for an auto-read run without any manual play", () => {
    const ipc: Pick<IpcScope, "handle"> = { handle: () => () => {} };
    const chatOwner = makeWebContents(10);
    const service = {
      playMessage: vi.fn(),
      stop: vi.fn(),
      cancelOwner: vi.fn(),
      cancelAll: vi.fn(),
    } as unknown as ChatTtsService;
    const registration = registerChatTtsIpc({ ipc, getChatContents: () => chatOwner, service });

    // Another window id is never bound.
    expect(registration.bindOwnerId(99)).toBe(false);
    expect(chatOwner.listenerCount("render-process-gone")).toBe(0);

    expect(registration.bindOwnerId(10)).toBe(true);
    expect(registration.bindOwnerId(10)).toBe(true);
    expect(chatOwner.listenerCount("render-process-gone")).toBe(1);

    chatOwner.emit("render-process-gone", {}, { reason: "crashed" });
    expect(service.cancelOwner).toHaveBeenCalledTimes(1);
    expect(service.cancelOwner).toHaveBeenCalledWith(10);

    chatOwner.emit("did-start-navigation", { isMainFrame: true });
    expect(service.cancelOwner).toHaveBeenCalledTimes(2);
    expect(service.playMessage).not.toHaveBeenCalled();
  });
});
