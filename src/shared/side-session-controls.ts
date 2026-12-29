import type { TaskSessionStatus } from "./task-session";

/** Existing Firefly permission levels, shared by the UI and the host policy. */
export type SideFileAccessLevel = "read-only" | "per-action" | "full";
export interface SideControlPatch {
  readonly modelProfileId?: string;
  readonly fileAccessLevel?: SideFileAccessLevel;
}
export interface SideSessionControls {
  readonly mode?: "chat" | "work" | "code";
  readonly modelProfileId: string;
  readonly fileAccessLevel: SideFileAccessLevel;
  readonly parentFileAccessLevel: SideFileAccessLevel;
  readonly roleFileAccessCeiling?: SideFileAccessLevel;
  readonly workspaceBound: boolean;
  readonly pending?: SideControlPatch;
}
export interface LiveTaskView {
  readonly taskId: string;
  readonly childRunId: string;
  readonly agentId: string;
  readonly description: string;
  readonly status: TaskSessionStatus;
  readonly progress: { rounds: number; tools: number; completedTodos: number; totalTodos: number; stage?: "model" | "tools" | "done"; activeTools?: readonly string[] };
  readonly controls: SideSessionControls;
}
