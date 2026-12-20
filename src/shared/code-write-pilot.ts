export type CodeWritePilotRequest =
  | { action: "status" | "stop"; sessionId: string }
  | { action: "enable"; sessionId: string; otherSessionId: string };
export type CodeWritePilotReason = "selection_required" | "binding_changed" | "not_confirmed" | "unavailable" | "busy"
  | "worktree_unverified" | "different_repository" | "worktree_overlap" | "directory_overlap" | "invalid_directories";
export type CodeWritePilotStatus = { state: "off" } | { state: "on"; relativeDirectory: string }
  | { state: "blocked"; reason: CodeWritePilotReason } | { state: "unavailable" };
