import { expect, it } from "vitest";
import { compactionStrategy, retentionBoundary } from "./compaction-strategy";
import { AutoCompactionFuse } from "./working-context";
import type { ChatMessage } from "../providers/types";

function group(id: string, state: string): ChatMessage[] {
  return [
    { role: "assistant", toolCalls: [{ id, name: "shell_job", arguments: "{}" }] },
    { role: "tool", name: "shell_job", toolCallId: id, content: JSON.stringify({ outcome: "success", output: { status: state } }) },
  ];
}
it("retains the current turn and four older Work/Code turns, and one bridge turn in Chat", () => {
  const messages: ChatMessage[] = Array.from({ length: 8 }, (_, n) => [
    { role: "user" as const, content: "task " + n },
    { role: "assistant" as const, content: "answer " + n },
  ]).flat();
  expect(compactionStrategy("chat")).toEqual({ kind: "SlidingWindow", protectedRecentTurns: 2, overlap: 1 });
  expect(retentionBoundary(messages, "chat")).toBe(12);
  expect(retentionBoundary(messages, "work")).toBe(6);
  expect(retentionBoundary(messages, "code")).toBe(6);
});
it("pins an earlier running tool pair to its entire originating user turn", () => {
  const messages: ChatMessage[] = [{ role: "user", content: "early ordinary turn" },
    { role: "assistant", content: "answer" }, { role: "user", content: "launch bounded synthetic task" }, ...group("job1", "running"),
    ...Array.from({ length: 8 }, (_, n) => ({ role: "user" as const, content: "task " + n }))];
  expect(retentionBoundary(messages, "chat")).toBe(2);
  expect(retentionBoundary(messages, "work")).toBe(2);
});
it("fuses only after three sent, sub-five-percent attempts; recovers on sufficient reduction or below the line", () => {
  const fuse = new AutoCompactionFuse();
  for (let i = 0; i < 10; i++) expect(fuse.shouldTry(false)).toBe(false);
  expect(fuse.diagnostics()).toEqual({ tripped: false, misses: 0, attempts: [] });
  for (let i = 0; i < 3; i++) {
    expect(fuse.shouldTry(true)).toBe(true);
    fuse.record(420_000, 410_000, true);
  }
  expect(fuse.shouldTry(true)).toBe(false);
  expect(fuse.diagnostics()).toEqual({ tripped: true, misses: 3, attempts: Array(3).fill({
    beforeTokens: 420_000, afterTokens: 410_000, reason: "no-benefit",
  }) });
  expect(fuse.shouldTry(false)).toBe(false);
  fuse.record(420_000, 390_000, true);
  expect(fuse.diagnostics()).toEqual({ tripped: false, misses: 0, attempts: [] });
});
