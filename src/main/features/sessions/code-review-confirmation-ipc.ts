import { IPC } from "../../../shared/ipc-channels";
import { CODE_REVIEW_MAX_FILES, type CodeReviewPreviewInput, type CodeReviewTicket } from "../../../shared/code-review-confirmation";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import type { ActiveChatTarget } from "../../platform/interaction/active-chat-target";
import type { createCodeReviewConfirmation } from "./code-review-confirmation";
import { isLocalReviewProfileId } from "../../agent/runtime/local-review-model";

interface ChatContents {
  readonly id: number;
  readonly mainFrame: unknown;
  isDestroyed(): boolean;
}
interface Deps {
  ipc: IpcScope;
  getChatContents(): ChatContents | null | undefined;
  getActiveTarget(): ActiveChatTarget | null;
  captureTargetSignal(): AbortSignal | undefined;
  controller?: ReturnType<typeof createCodeReviewConfirmation>;
}
const record = (value: unknown, keys: readonly string[]): Record<string, unknown> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) return undefined;
  return value as Record<string, unknown>;
};
const sessionId = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 128;
function readPreview(raw: unknown): CodeReviewPreviewInput | undefined {
  const request = record(raw, ["sessionId", "view", "paths"]) ?? record(raw, ["sessionId", "view", "paths", "localModelProfileId"]);
  if (request && Object.hasOwn(request, "localModelProfileId") && !isLocalReviewProfileId(request.localModelProfileId)) return undefined;
  if (!request || !sessionId(request.sessionId) || (request.view !== "workspace" && request.view !== "staged") ||
    !Array.isArray(request.paths) || request.paths.length < 1 || request.paths.length > CODE_REVIEW_MAX_FILES) return undefined;
  const paths = [...request.paths];
  if (paths.some(file => typeof file !== "string" || !file || file.length > 2_048)) return undefined;
  return { sessionId: request.sessionId, view: request.view, paths,
    ...(isLocalReviewProfileId(request.localModelProfileId) ? { localModelProfileId: request.localModelProfileId } : {}) };
}
function readTicket(raw: unknown): CodeReviewTicket | undefined {
  const request = record(raw, ["sessionId", "previewId"]);
  if (!request || !sessionId(request.sessionId) || typeof request.previewId !== "string" || !/^[\da-f-]{36}$/iu.test(request.previewId)) return undefined;
  return { sessionId: request.sessionId, previewId: request.previewId };
}

/** Same main-frame boundary as Code Git; additionally freeze the active Code target for each preview. */
export function registerCodeReviewConfirmationIpc(deps: Deps): { dispose(): void } {
  function rendererGuard(event: unknown, session: string): (() => boolean) | undefined {
    if (!event || typeof event !== "object") return undefined;
    const { sender, senderFrame } = event as { sender?: unknown; senderFrame?: unknown };
    const active = deps.getActiveTarget();
    if (!senderFrame || !active || active.sessionId !== session || active.mode !== "code") return undefined;
    const validate = () => {
      try {
        const chat = deps.getChatContents(), current = deps.getActiveTarget();
        return !!chat && !chat.isDestroyed() && chat === sender && chat.mainFrame === senderFrame &&
          current?.webContentsId === chat.id && active.webContentsId === chat.id &&
          current.sessionId === session && current.mode === "code" && current.rendererTargetId === active.rendererTargetId;
      } catch { return false; }
    };
    return validate() ? validate : undefined;
  }
  deps.ipc.handle(IPC.CODE_REVIEW_PREVIEW, (event, payload: unknown) => {
    const list = record(payload, ["sessionId", "action"]);
    if (list && sessionId(list.sessionId) && list.action === "list-local-models")
      return rendererGuard(event, list.sessionId) ? deps.controller?.listLocalModels() ?? [] : [];
    const request = readPreview(payload);
    if (!request) return { status: "invalid-scope" };
    const current = rendererGuard(event, request.sessionId);
    if (!current) return { status: "forbidden" };
    if (!deps.controller) return { status: "unavailable" };
    const targetSignal = deps.captureTargetSignal();
    return targetSignal ? deps.controller.preview(request, current, targetSignal) : { status: "stale" };
  });
  deps.ipc.handle(IPC.CODE_REVIEW_CONFIRM, (event, payload: unknown) => {
    const ticket = readTicket(payload);
    if (!ticket) return { status: "invalid-scope" };
    if (!rendererGuard(event, ticket.sessionId)) return { status: "forbidden" };
    return deps.controller ? deps.controller.confirm(ticket) : { status: "unavailable" };
  });
  deps.ipc.handle(IPC.CODE_REVIEW_CANCEL, (event, payload: unknown) => {
    const ticket = readTicket(payload);
    if (!ticket) return { status: "invalid-scope" };
    if (!rendererGuard(event, ticket.sessionId)) return { status: "forbidden" };
    return deps.controller ? deps.controller.cancel(ticket) : { status: "unavailable" };
  });
  return { dispose: () => deps.controller?.dispose() };
}
