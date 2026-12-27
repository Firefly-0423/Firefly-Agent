import type { IpcMainInvokeEvent } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import {
  parseTerminalOpen, parseTerminalWrite, parseTerminalResize, parseTerminalRead,
  parseTerminalClose, parseTerminalListJobs, parseTerminalStopJob, type TerminalReply,
} from "../../../shared/user-terminal-types";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import type { TerminalOwner, TerminalRequester } from "../../platform/user-terminal/terminal-owner";
import type { TerminalJobsOwner } from "./user-terminal-jobs";

interface UserTerminalIpcDependencies {
  captureRequester(event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">, pageTargetKey: unknown): TerminalRequester | null;
  captureTerminalRequester(event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">, pageTargetKey: unknown): TerminalRequester | null;
  owner: TerminalOwner;
  jobs: TerminalJobsOwner;
}

/** No generic shell/Agent or plugin port. Only the current chat Main document
 * can name a pre-existing owner, and scope is recaptured by the actual owner. */
export function registerUserTerminalIpc(scope: Pick<IpcScope, "handle">, deps: UserTerminalIpcDependencies): void {
  function guarded<T, R>(
    capture: UserTerminalIpcDependencies["captureRequester"],
    parse: (input: unknown) => T | null,
    action: (requester: TerminalRequester, input: T) => TerminalReply<R> | Promise<TerminalReply<R>>,
  ) {
    return (event: IpcMainInvokeEvent, pageTargetKey: unknown, input: unknown, ...extra: unknown[]) => {
      const request = extra.length === 0 ? parse(input) : null;
      if (!request) return { ok: false, code: "invalid_request" };
      let requester: TerminalRequester | null;
      try { requester = capture(event, pageTargetKey); }
      catch { requester = null; }
      if (!requester) return { ok: false, code: "unauthorized" };
      try {
        const result = action(requester, request);
        // The only async action is open. A synchronous read/write/close/stop
        // deliberately retains the owner's final synchronous disclosure gate.
        return result instanceof Promise
          ? result.catch(() => ({ ok: false, code: "unavailable" as const }))
          : result;
      } catch { return { ok: false, code: "unavailable" }; }
    };
  }
  scope.handle(IPC.USER_TERMINAL_OPEN, guarded(deps.captureTerminalRequester, parseTerminalOpen, deps.owner.open));
  scope.handle(IPC.USER_TERMINAL_WRITE, guarded(deps.captureTerminalRequester, parseTerminalWrite, deps.owner.write));
  scope.handle(IPC.USER_TERMINAL_RESIZE, guarded(deps.captureTerminalRequester, parseTerminalResize, deps.owner.resize));
  scope.handle(IPC.USER_TERMINAL_READ, guarded(deps.captureTerminalRequester, parseTerminalRead, deps.owner.read));
  scope.handle(IPC.USER_TERMINAL_CLOSE, guarded(deps.captureTerminalRequester, parseTerminalClose, deps.owner.close));
  scope.handle(IPC.USER_TERMINAL_LIST_JOBS, guarded(deps.captureRequester, parseTerminalListJobs, deps.jobs.list));
  scope.handle(IPC.USER_TERMINAL_STOP_JOB, guarded(deps.captureRequester, parseTerminalStopJob, deps.jobs.stop));
}
