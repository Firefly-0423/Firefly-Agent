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
