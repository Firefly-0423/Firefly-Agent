import type { LiveTaskView, SideControlPatch, SideSessionControls } from "./side-session-controls";

/** Narrow renderer/preload contract: the real temporary ChatSession.id never crosses this wire. */
export interface SideChatKey {
  readonly sideId: string;
  readonly generation: number;
}
export interface SideIntent extends SideChatKey { readonly intentId: string }
export interface SideRunIdentity extends SideIntent {
  readonly runId: string;
  readonly assistantTurnId: string;
}
export type SideTerminal = "success" | "cancelled" | "timeout" | "runtime_error";
export interface SideRunEvent extends SideRunIdentity {
  readonly seq: number;
  readonly type: "started" | "text-delta" | "finished" | "error" | "controls";
  readonly text?: string;
  readonly terminal?: SideTerminal;
  readonly safeCode?: string;
}
/** Irreversible document-scoped retirement; contains no turn/run identity or conversation data. */
export interface SideRevokedEvent extends SideChatKey {
  readonly seq: number;
  readonly type: "revoked";
}
export type SideEvent = SideRunEvent | SideRevokedEvent;
export interface SideChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}
export type SideTaskIdentity = { readonly taskId: string; readonly childRunId: string };
export interface SideSnapshot extends SideChatKey {
  readonly controls?: SideSessionControls;
  readonly phase: "idle" | "running" | "terminal" | "unavailable";
  readonly seq: number;
  readonly messages: readonly SideChatMessage[];
  /** Main-issued one-use intent for a new turn; not a renderer-selected authority. */
  readonly nextIntentId?: string;
  readonly truncated?: true;
  readonly intentId?: string;
  readonly runId?: string;
  readonly assistantTurnId?: string;
  readonly terminal?: SideTerminal;
  readonly safeCode?: string;
}
export interface SideChatApi {
  configure(request: SideChatKey & SideControlPatch): Promise<SideSnapshot>;
  taskStatus(request: SideChatKey & SideTaskIdentity): Promise<LiveTaskView>;
  configureTask(request: SideChatKey & SideTaskIdentity & SideControlPatch): Promise<LiveTaskView>;
  open(parentSessionId: string, expectedWorkspaceBindingId?: string): Promise<SideSnapshot>;
  send(request: SideIntent & { text: string }): Promise<SideRunIdentity>;
  status(request: SideChatKey): Promise<SideSnapshot>;
  cancel(request: SideIntent & { runId?: string }): Promise<{ ok: boolean }>;
  close(request: SideChatKey): Promise<{ ok: boolean }>;
  onEvent(listener: (event: SideEvent) => void): () => void;
}
