import { createHash } from "node:crypto";
import { toolCallFingerprint } from "./types";

export function taskEffectKey(tool: string, args: Record<string, unknown>): string {
  return createHash("sha256").update(toolCallFingerprint(tool, args)).digest("hex");
}
