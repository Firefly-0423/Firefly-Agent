import { createHash } from "node:crypto";
import { toolCallFingerprint } from "./types";

export function taskEffectKey(tool: string, args: Record<string, unknown>, workspaceRoot?: string): string {
  // Execution knobs are not a different Shell action. Omitted defaults match an explicit default.
  const payload = tool === "run_shell" ? {
    command: typeof args.command === "string" ? args.command.trim() : args.command,
    cwd: args.cwd || workspaceRoot,
    shell: args.shell ?? "cmd",
  } : args;
  return createHash("sha256").update(toolCallFingerprint(tool, payload)).digest("hex");
}
