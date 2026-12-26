import type { IpcMainInvokeEvent, WebContents } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import type { TtsErrorResult } from "../../../shared/tts-types";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import { isPrivateSideSession } from "../../platform/interaction/side-chat-owner";
import type { ChatTtsService } from "./chat-tts-service";

export interface ChatTtsIpcDeps {
  ipc: Pick<IpcScope, "handle">;
  getChatContents: () => WebContents | null | undefined;
  service: ChatTtsService;
}

const FORBIDDEN: TtsErrorResult = {
  ok: false,
  code: "tts_forbidden",
  message: "来源窗口不受信任",
};

export interface ChatTtsIpcRegistration {
  cancelAll(): void;
  dispose(): void;
  /**
   * Binds the chat window's navigation, crash and destroy cancellation before an auto-read
   * run takes the seat, so a reply read aloud without any manual play is still cancelled
   * when its window goes away. Returns false when the id is not the chat window.
   */
  bindOwnerId(ownerId: number): boolean;
}

export function registerChatTtsIpc(deps: ChatTtsIpcDeps): ChatTtsIpcRegistration {
  const owners = new Map<WebContents, () => void>();

  const ownerFor = (event: IpcMainInvokeEvent): WebContents | undefined => {
    const owner = deps.getChatContents();
    if (!owner || owner.isDestroyed() || event.sender !== owner || !event.senderFrame || event.senderFrame !== owner.mainFrame) {
      return undefined;
    }
    return owner;
  };

  const bind = (owner: WebContents): void => {
    if (owners.has(owner)) return;
    const cancel = (): void => deps.service.cancelOwner(owner.id);
    const navigate = (event: { isMainFrame: boolean }): void => {
      if (event.isMainFrame) cancel();
    };
    const destroyed = (): void => {
      cancel();
      owners.get(owner)?.();
    };
    owner.on("did-start-navigation", navigate);
    owner.on("render-process-gone", cancel);
    owner.on("destroyed", destroyed);
    owners.set(owner, () => {
      owner.removeListener("did-start-navigation", navigate);
      owner.removeListener("render-process-gone", cancel);
      owner.removeListener("destroyed", destroyed);
      owners.delete(owner);
    });
  };

  deps.ipc.handle(IPC.CHAT_TTS_PLAY, (event: IpcMainInvokeEvent, req: unknown) => {
    const owner = ownerFor(event);
    if (!owner) return FORBIDDEN;
    // Match the service's canonical session lookup before allowing any service side effect.
    const requested = (req && typeof req === "object" ? req : {}) as { sessionId?: unknown };
    if (typeof requested.sessionId === "string" && isPrivateSideSession(requested.sessionId.trim())) return FORBIDDEN;
    bind(owner);
    return deps.service.playMessage(owner.id, req);
  });

  deps.ipc.handle(IPC.CHAT_TTS_STOP, (event: IpcMainInvokeEvent, req: unknown) => {
    const owner = ownerFor(event);
    if (!owner) return FORBIDDEN;
    return deps.service.stop(owner.id, req);
  });

  return {
    bindOwnerId: (ownerId: number): boolean => {
      const owner = deps.getChatContents();
      if (!owner || owner.isDestroyed() || owner.id !== ownerId) return false;
      bind(owner);
      return true;
    },
    cancelAll: () => deps.service.cancelAll(),
    dispose: () => {
      deps.service.cancelAll();
      for (const unbind of owners.values()) {
        unbind();
      }
    },
  };
}
