import * as chatsStore from "../features/sessions/chats-store";
import { isPrivateSideSession } from "../platform/interaction/side-chat-owner";

// A known private ID remains private if a downstream ordinary service normalizes whitespace.
// Non-private IDs still reach the existing store unchanged.
const privateId = (id:string) => typeof id === "string" && isPrivateSideSession(id.trim());

/** Public composition projections only; genuine side runtime keeps its own authenticated store path. */
export const readOrdinarySession: typeof chatsStore.getSession = id =>
  privateId(id) ? null : chatsStore.getSession(id);
export const readOrdinaryWorkspaceSession: typeof chatsStore.getSessionForWorkspaceAccess = id =>
  privateId(id) ? null : chatsStore.getSessionForWorkspaceAccess(id);
export const listOrdinarySessions: typeof chatsStore.listSessions = options =>
  chatsStore.listSessions(options).filter(session => !privateId(session.id));
