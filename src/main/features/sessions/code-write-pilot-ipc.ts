import path from "node:path";
import { IPC } from "../../../shared/ipc-channels";
import type { CodeWritePilotRequest, CodeWritePilotStatus } from "../../../shared/code-write-pilot";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import type { ActiveChatTarget } from "../../platform/interaction/active-chat-target";
import type { CodeWritePilot } from "./code-write-pilot";

interface PilotWindow {
  isDestroyed(): boolean;
  readonly webContents: { readonly id: number; readonly mainFrame: unknown; isDestroyed(): boolean };
}
type SelectionConfirmation = Parameters<Parameters<CodeWritePilot["enable"]>[1]>[0];
type ButtonSender = { sender?: unknown; senderFrame?: unknown };
type Binding = { workspaceRoot: string; boundAt: number };
interface Inputs<W extends PilotWindow> {
  ipc: IpcScope;
  pilot: CodeWritePilot;
  available(): boolean;
  getWindow(): W | null | undefined;
  getTarget(): ActiveChatTarget | null;
  getCodeBinding(sessionId: string): Binding | undefined;
  pickDirectory(window: W, workspace: string, index: number): Promise<string | undefined>;
  confirm(window: W, choices: SelectionConfirmation): Promise<boolean>;
}
const unavailable = { state: "unavailable" } as const;
const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id);
function request(value: unknown): CodeWritePilotRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>, count = Object.keys(candidate).length;
  if (!validId(candidate.sessionId) || !Object.hasOwn(candidate, "sessionId") || !Object.hasOwn(candidate, "action")) return undefined;
  if (count === 2 && (candidate.action === "status" || candidate.action === "stop"))
    return { action: candidate.action, sessionId: candidate.sessionId };
  if (count === 3 && candidate.action === "enable" && Object.hasOwn(candidate, "otherSessionId")
    && validId(candidate.otherSessionId) && candidate.otherSessionId !== candidate.sessionId)
    return { action: "enable", sessionId: candidate.sessionId, otherSessionId: candidate.otherSessionId };
  return undefined;
}

/** Desktop dialog routes own selection and confirmation, never execute a file tool or issue a tool approval. */
export function registerCodeWritePilotIpc<W extends PilotWindow>(deps: Inputs<W>): void {
  let selecting = false;
  deps.ipc.handle(IPC.CODE_WRITE_PILOT, async (event: ButtonSender, body: unknown): Promise<CodeWritePilotStatus> => {
    const action = request(body);
    if (!action || !deps.available()) return unavailable;
    const win = deps.getWindow(), frame = event?.senderFrame, target = deps.getTarget();
    const ownsWindow = () => !!win && !win.isDestroyed() && deps.getWindow() === win && !!frame
      && win.webContents === event?.sender && !win.webContents.isDestroyed() && win.webContents.mainFrame === frame;
    if (!ownsWindow() || !win) return unavailable;
    if (action.action === "status") return deps.getCodeBinding(action.sessionId) ? deps.pilot.status(action.sessionId) : unavailable;
    const current = () => {
      const now = deps.getTarget();
      return ownsWindow() && target?.sessionId === action.sessionId && target.mode === "code" && target.webContentsId === win.webContents.id
        && now?.sessionId === target.sessionId && now.mode === target.mode
        && now.webContentsId === target.webContentsId && now.rendererTargetId === target.rendererTargetId;
    };
    if (!current()) return unavailable;
    if (action.action === "stop") return deps.pilot.stop(action.sessionId);

    if (action.action !== "enable" || selecting) return { state: "blocked", reason: "busy" };
    const a = deps.getCodeBinding(action.sessionId), b = deps.getCodeBinding(action.otherSessionId);
    if (!a || !b) return { state: "blocked", reason: "selection_required" };
    const bindingCurrent = () => current() && [action.sessionId, action.otherSessionId].every((sessionId, i) => {
      const earlier = i ? b : a, live = deps.getCodeBinding(sessionId);
      return !!live && live.boundAt === earlier.boundAt && live.workspaceRoot === earlier.workspaceRoot;
    });
    selecting = true;
    try {
      const choices = [];
      const pair = [[action.sessionId, a], [action.otherSessionId, b]] as const;
      for (const [i, [sessionId, bound]] of pair.entries()) {
        const dir = await deps.pickDirectory(win, bound.workspaceRoot, i);
        if (!bindingCurrent()) return { state: "blocked", reason: "binding_changed" };
        if (!dir) return { state: "off" };
        const relative = path.win32.relative(bound.workspaceRoot, dir);
        if (!relative || path.win32.isAbsolute(relative) || relative.split(path.win32.sep).includes(".."))
          return { state: "blocked", reason: "invalid_directories" };
        choices.push({ sessionId, expectedBoundAt: bound.boundAt, relativeDirectory: relative.replace(/\\/g, "/") });
      }
      return await deps.pilot.enable([choices[0], choices[1]], async selected => bindingCurrent()
        && await deps.confirm(win, selected) && bindingCurrent());
    } catch { return { state: "blocked", reason: "unavailable" }; }
    finally { selecting = false; }
  });
}
