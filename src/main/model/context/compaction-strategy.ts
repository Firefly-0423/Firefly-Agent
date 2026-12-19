import type { ChatMessage } from "../providers/types";
import { earliestProtectedToolIndex } from "./working-context";

const TASK_TAIL = Object.freeze({ kind: "TailRetention", protectedRecentTurns: 5, overlap: 0 } as const);
const CHAT_WINDOW = Object.freeze({ kind: "SlidingWindow", protectedRecentTurns: 2, overlap: 1 } as const);

export function compactionStrategy(mode?: string) {
  return mode === "work" || mode === "code" ? TASK_TAIL : CHAT_WINDOW;
}

/** Return the beginning of the oldest protected complete turn, not a raw tool-result cut point. */
export function retentionBoundary(history: readonly ChatMessage[], mode?: string): number {
  const turns: number[] = [];
  for (const [index, message] of history.entries()) {
    if (message.role === "user" && message.visibility !== "internal" && message.internal === undefined) turns.push(index);
  }
  const oldestProtectedTool = earliestProtectedToolIndex(history);
  let protectedTurn = history.length;
  if (oldestProtectedTool !== history.length) {
    protectedTurn = 0;
    for (const start of turns) {
      if (start > oldestProtectedTool) break;
      protectedTurn = start;
    }
  }
  return Math.min(turns.at(-compactionStrategy(mode).protectedRecentTurns) ?? 0, protectedTurn);
}
