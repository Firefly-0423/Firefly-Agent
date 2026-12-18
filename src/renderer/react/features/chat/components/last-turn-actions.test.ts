import { expect, test } from "vitest";
import { resolveRevisableLastTurn } from "./last-turn-actions";

type Entry = Parameters<typeof resolveRevisableLastTurn>[0][number];
const question: Entry = { id: "question-final", role: "user", content: "read note" };
const answer: Entry = { id: "reply-final", role: "assistant" };
const history: Entry[] = [{ id: "question-earlier", role: "user" }, { id: "reply-earlier", role: "model" }];

test.each(["assistant", "model"] as const)("selects the last completed %s pair", (role) => {
  expect(resolveRevisableLastTurn([...history, question, { ...answer, role }], "chat"))
    .toStrictEqual({ assistantMessageId: "reply-final", userMessageId: "question-final" });
});

const workspaceReply = {
  ...answer, answersUserMessageId: question.id,
  runSnapshot: { status: "terminal", terminalStatus: "success" },
} satisfies Entry;

test.each(["work", "code"] as const)("selects a successfully completed local text turn in %s", (mode) => {
  expect(resolveRevisableLastTurn([...history, question, workspaceReply], mode))
    .toStrictEqual({ userMessageId: question.id, assistantMessageId: answer.id });
});

test.each(["work", "code"] as const)("refuses unresolved or unbound replies in %s", (mode) => {
  expect(resolveRevisableLastTurn([question, answer], mode)).toBeNull();
  expect(resolveRevisableLastTurn([question, {
    ...workspaceReply, answersUserMessageId: history[0].id,
  }], mode)).toBeNull();
  expect(resolveRevisableLastTurn([question, {
    ...workspaceReply, runSnapshot: { status: "terminal", terminalStatus: "failed" },
  }], mode)).toBeNull();
  expect(resolveRevisableLastTurn([question, {
    ...workspaceReply, streaming: true,
  }], mode)).toBeNull();
  expect(resolveRevisableLastTurn([{
    ...question, channelSource: { channel: "wechat" },
  }, workspaceReply], mode)).toBeNull();
});

test.each(["loading", "streaming", "reasoningStreaming"] as const)("waits for %s to finish", (flag) => {
  expect(resolveRevisableLastTurn([question, { ...answer, [flag]: true }], "chat")).toBeNull();
});

test.each(([
  [], [question], [...history, question], [answer, answer], [question, { ...answer, role: "system" }],
  [{ ...question, channelSource: { channel: "wechat" } }, answer],
  [question, { ...answer, channelSource: { channel: "qq" } }],
] satisfies Entry[][]).map((messages) => ({ messages })))("rejects incomplete, mismatched and mirrored pairs: $messages", ({ messages }) => {
  expect(resolveRevisableLastTurn(messages, "chat")).toBeNull();
});
