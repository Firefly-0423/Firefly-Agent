import { describe, expect, it } from "vitest";
import type { ChatMessageItem } from "../components/ChatMessageList";
import { collectWorkspaceOutputs, latestTaskChanges } from "./workspace-artifacts";

const assistant = (id: string, runId?: string, tools: ChatMessageItem["toolExecutions"] = []): ChatMessageItem =>
  ({ id, role: "assistant", content: "", runId, toolExecutions: tools });
const write = {
  id: "edit", name: "edit_file", status: "success" as const,
  changes: [{ file: "example.txt", kind: "modified" as const, insertions: 1, deletions: 0, diff: [{ type: "add" as const, text: "verified" }] }],
};
const old = assistant("m1", "r1", [write]);
const current = assistant("m2", "r2", [write]);
const receipts = (messages: ChatMessageItem[]) => collectWorkspaceOutputs("s", messages);

describe("latestTaskChanges", () => {
  it("opens the active assistant's recorded changes even if a different assistant appears later", () => {
    const messages = [old, current];
    const outputs = receipts(messages);
    expect(latestTaskChanges("s", messages, outputs, { assistantId: "m1", runId: "r1" })).toBe(outputs[0]);
  });

  it("uses the latest visible assistant turn after a run ends, independent of receipt ordering", () => {
    const messages = [old, current, { id: "system", role: "system" as const, content: "notice" }];
    const outputs = receipts(messages).reverse();
    expect(latestTaskChanges("s", messages, outputs)).toBe(outputs[0]);
  });

  it("can locate a prior receipt message belonging to the same run", () => {
    const messages = [old, current, assistant("final", "r2")];
    const outputs = receipts(messages);
    expect(latestTaskChanges("s", messages, outputs)).toBe(outputs[1]);
  });

  it.each([
    assistant("m2", "r2"),
    assistant("m2", "r2", [{ id: "t2", name: "read_file", status: "success" }]),
    assistant("m2", "r2", [{ ...write, status: "running" }]),
    { ...assistant("m2", "r2"), content: "I edited example.txt" },
    assistant("m2"),
    { id: "user", role: "user" as const, content: "another task" },
  ])("never substitutes an older task's file changes for a turn without receipts (%#)", turn => {
    const messages = [old, turn];
    expect(latestTaskChanges("s", messages, receipts(messages))).toBeNull();
  });

  it("does not fall back while the active run lacks a confirmed message and run id pair", () => {
    const messages = [old, current];
    const outputs = receipts(messages);
    for (const owner of [{ assistantId: "m2" }, { assistantId: "m2", runId: "r1" }, { assistantId: "missing", runId: "r1" }]) {
      expect(latestTaskChanges("s", messages, outputs, owner)).toBeNull();
    }
  });

  it("rejects a foreign session receipt even if message and run ids match", () => {
    const messages = [current];
    const foreign = collectWorkspaceOutputs("elsewhere", messages);
    expect(latestTaskChanges("s", messages, foreign)).toBeNull();
    expect(latestTaskChanges(undefined, messages, foreign)).toBeNull();
  });
});