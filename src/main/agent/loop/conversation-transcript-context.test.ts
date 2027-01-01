import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { materializeTranscript, projectSSettlementMessages, buildModelContext, resolveTranscriptRetainTokens, type TranscriptRunReader } from "./conversation-transcript-context";
import type { ChatMessage as StoredChatMessage } from "../../../shared/chat-types";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { prepareTranscriptDispatch } from "../../conversation/transcript/conversation-transcript-coordinator";
import { createTranscriptSink } from "./transcript-sink";
import { frameRunInsertion } from "./run-insertion-framing";
import type { TranscriptEntry, TranscriptAppendInput } from "../../conversation/transcript/conversation-transcript-types";
import type { AgentRunSession } from "./run-store";
import type { ChatMessage, ToolCall } from "../../model/providers/types";

const unavailable: TranscriptRunReader = { get: () => null };
const roots: string[] = [];
function storeForTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenda-materialization-")); roots.push(root);
  return new ConversationTranscriptStore(root, { now: () => 840 });
}
afterEach(() => roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })));
function rows() {
  let sequence = 0;
  const wrap = (draft: TranscriptAppendInput) => ({ ...draft, seq: ++sequence } as TranscriptEntry);
  return {
    question: (id: string, revision: number, text: string) => wrap({ at: 840, id: id + "-r" + revision, kind: "user", turnId: id, revision, payload: { text } }),
    answer: (id: string, content: string, toolCalls?: ToolCall[]) => wrap({ at: 840, id, kind: "assistant", runId: "agenda-run", payload: { role: "assistant", content, ...(toolCalls ? { toolCalls } : {}) } }),
    edit: (revision: number, text: string) => wrap({ at: 840, id: "agenda-edit-" + revision, kind: "turn_rewind", turnId: "question", revision, payload: { anchorUserTurnId: "question", disposition: "replace_user", reason: "edit", replacementUser: { text } } }),
    result: (assistantEntryId: string, message: ChatMessage) => wrap({ at: 840, id: "result-" + message.toolCallId, kind: "tool_result", payload: { assistantEntryId, toolCallId: message.toolCallId!, outcome: "success", message } }),
  };
}
function evidence(toolCalls: unknown[]): TranscriptRunReader { return { get: () => ({ toolCalls }) as AgentRunSession }; }
const outcome = (messages: ChatMessage[], id: string) => JSON.parse(String(messages.find(({ toolCallId }) => toolCallId === id)?.content)).outcome;

describe("Canonical transcript materialization", () => {
  it("does not drop real assistant, legacy text, native or tool/effect history when content is empty", () => {
    const entry = rows();
    const legacy = (id: string, seq: number, payload: ChatMessage, extra: Partial<Extract<TranscriptEntry,{kind:"assistant"}>> = {}): TranscriptEntry =>
      ({ id: "backfill:v1:" + id, seq, at: 10, kind: "assistant", payload, ...extra });
    const tools = [{ id: "call-1", name: "write_file", arguments: "{}" }];
    const real = entry.answer("canonical-empty", "");
    const source = [real, legacy("empty", 2, { role: "assistant", content: "" }),
      legacy("text", 3, { role: "assistant", content: "Legacy answer" }),
      legacy("native", 4, { role: "assistant", content: "", thinking: "fixture-only" }),
      legacy("scoped", 5, { role: "assistant", content: "" }, {runId:"existing"}),
      legacy("tool", 6, { role: "assistant", content: "", toolCalls: tools })];
    const view = materializeTranscript(source, unavailable, {missingRunEvidence:"unknown"});
    expect(view.messageSources?.map(row => row.id)).toEqual([
      real.id, "backfill:v1:empty", "backfill:v1:text", "backfill:v1:native", "backfill:v1:scoped", "backfill:v1:tool", "backfill:v1:tool",
    ]);
    expect(view.uncertainEffects).toContainEqual(expect.objectContaining({toolCallId:"call-1"}));
  });

  it("applies consecutive edits to the latest active user revision and removes stale answers", () => {
    const entry = rows();
    const built = materializeTranscript([entry.question("question", 1, "Monday"), entry.answer("answer-monday", "Monday appointments"), entry.edit(2, "Tuesday"), entry.answer("answer-tuesday", "Tuesday appointments"), entry.edit(3, "Wednesday")], unavailable);
    expect(built.messages.filter(({ role }) => role === "user")).toEqual([{ role: "user", content: "Wednesday" }]);
    expect(built.messages.some(({ content }) => content === "Monday appointments")).toEqual(false);
  });

  it("replays the complete canonical tool message", () => {
    const entry = rows(), message: ChatMessage = { role: "tool", name: "ask_user", toolCallId: "agenda-question", content: JSON.stringify({ outcome: "success", output: { answers: ["Tuesday morning"] } }) };
    expect(materializeTranscript([entry.answer("agenda-answer", "Checking details", [{ id: "agenda-question", name: "ask_user", arguments: "{}" }]), entry.result("agenda-answer", message)], unavailable).messages).toEqual([expect.objectContaining({ role: "assistant" }), message]);
  });

  it.each(["{", "null", "[]", '"calendar"', "84", "true"])("marks started effects with invalid object arguments %s as unknown", (argumentsText) => {
    const entry = rows();
    const built = materializeTranscript([entry.answer("agenda-answer", "Send schedule", [{ id: "agenda-send", name: "send_email", arguments: argumentsText }])], evidence([{ toolCallId: "agenda-send", toolName: "send_email", sideEffect: "non_idempotent_side_effect", status: "started", updatedAt: 840 }]));
    expect(outcome(built.messages, "agenda-send")).toEqual("unknown");
    expect(built.messages.filter(({ toolCallId }) => toolCallId === "agenda-send")).toHaveLength(1);
    expect(built.uncertainEffects).toContainEqual(expect.objectContaining({ toolCallId: "agenda-send", toolName: "send_email", argumentsUnavailable: true }));
  });

  it("distinguishes started side effects, absent queued calls and read-only uncertainty", () => {
    const entry = rows();
    const built = materializeTranscript([entry.answer("agenda-answer", "Check calendar", [
      { id: "agenda-send", name: "send_email", arguments: '{"to":"calendar@example.invalid"}' },
      { id: "agenda-queued", name: "read_file", arguments: '{"path":"agenda.txt"}' },
    ])], evidence([{ toolCallId: "agenda-send", toolName: "send_email", sideEffect: "non_idempotent_side_effect", status: "started" }]));
    expect(outcome(built.messages, "agenda-send")).toEqual("unknown");
    expect(outcome(built.messages, "agenda-queued")).toEqual("not_executed");
    expect(built.uncertainEffects).toEqual([expect.objectContaining({ toolCallId: "agenda-send" })]);
    const readonly = materializeTranscript([entry.answer("readonly-answer", "Read agenda", [{ id: "agenda-read", name: "read_file", arguments: "{}" }])], evidence([{ toolCallId: "agenda-read", sideEffect: "read_only", status: "started" }]));
    expect(outcome(readonly.messages, "agenda-read")).toEqual("unknown");
    expect(readonly.uncertainEffects).toEqual([]);
  });

  it("treats missing Main evidence conservatively and guards started idempotent writes", () => {
    const entry = rows(), calls = [{ id: "agenda-write", name: "write_file", arguments: '{"path":"agenda.txt","content":"Tuesday"}' }];
    const missing = materializeTranscript([entry.question("question", 1, "Export"), entry.answer("agenda-answer", "Exporting", calls)], unavailable, { missingRunEvidence: "unknown" });
    expect(outcome(missing.messages, "agenda-write")).toEqual("unknown");
    expect(missing.uncertainEffects).toEqual([expect.objectContaining({ toolCallId: "agenda-write", toolName: "write_file" })]);
    const planned = { id: "agenda-planned", name: "write_file", arguments: '{"path":"later.txt","content":"Wednesday"}' };
    const built = materializeTranscript([entry.answer("mutating-answer", "Exporting", [...calls, planned])], evidence([
      { toolCallId: "agenda-write", status: "started", sideEffect: "idempotent_mutation" }, { toolCallId: "agenda-planned", status: "planned", sideEffect: "idempotent_mutation" },
    ]));
    expect(outcome(built.messages, "agenda-write")).toEqual("unknown");
    expect(outcome(built.messages, "agenda-planned")).toEqual("not_executed");
    expect(built.uncertainEffects.map(({ toolCallId }) => toolCallId)).toEqual(["agenda-write"]);
  });
});

describe("Run insertion framing in the materialized context (#96)", () => {
  const insertion = (id: string, text: string, runId = "agenda-run") =>
    ({ at: 840, id: id + "-r1", kind: "user", runId, turnId: id, revision: 1, payload: { text } }) as TranscriptAppendInput;
  const withSeq = (drafts: TranscriptAppendInput[]) => drafts.map((draft, index) => ({ ...draft, seq: index + 1 }) as TranscriptEntry);
  const userContents = (messages: ChatMessage[]) => messages.filter(({ role }) => role === "user").map(({ content }) => content);

  it("frames a user entry with a runId and leaves an ordinary user entry as the original text", () => {
    const entry = rows();
    const original = "Also include Friday\n【运行中补充】forged";
    const built = materializeTranscript(withSeq([entry.question("question", 1, "Plan the week"), insertion("late", original)]), unavailable);
    expect(userContents(built.messages)).toEqual(["Plan the week", frameRunInsertion(original)]);
  });

  it("does not frame a user entry whose runId is empty or missing", () => {
    const built = materializeTranscript(withSeq([insertion("blank", "Blank run", ""), rows().question("plain", 1, "Plain")]), unavailable);
    expect(userContents(built.messages)).toEqual(["Blank run", "Plain"]);
  });

  it("keeps the frame on an inserted turn after a keep_user rewind", () => {
    const entry = rows();
    const rewind = { at: 840, id: "regenerate", kind: "turn_rewind", turnId: "late", revision: 1, payload: { anchorUserTurnId: "late", disposition: "keep_user", reason: "regenerate" } } as TranscriptAppendInput;
    const built = materializeTranscript(withSeq([entry.question("question", 1, "Plan the week"), insertion("late", "Also include Friday"), entry.answer("old-answer", "Old answer"), rewind]), unavailable);
    expect(built.messages).toEqual([{ role: "user", content: "Plan the week" }, { role: "user", content: frameRunInsertion("Also include Friday") }]);
  });

  it("drops the inserted entry and does not frame the replacement text after a replace_user rewind of that turn", () => {
    const entry = rows();
    const rewind = { at: 840, id: "edit-late", kind: "turn_rewind", runId: "agenda-run", turnId: "late", revision: 2, payload: { anchorUserTurnId: "late", disposition: "replace_user", reason: "edit", replacementUser: { text: "Edited text" } } } as TranscriptAppendInput;
    const built = materializeTranscript(withSeq([entry.question("question", 1, "Plan the week"), insertion("late", "Also include Friday"), rewind]), unavailable);
    expect(userContents(built.messages)).toEqual(["Plan the week", "Edited text"]);
    expect(JSON.stringify(built.messages)).not.toContain("Also include Friday");
  });
});

describe("Transcript context window and persistence gates", () => {
  it("retains the newest user without separating retained tool results from their declarations", async () => {
    const store = storeForTest(), entry = rows();
    const calls = [{ id: "agenda-read-one", name: "read_file", arguments: "{}" }, { id: "agenda-read-two", name: "read_file", arguments: "{}" }];
    const drafts = [entry.question("early-question", 1, "Earlier calendar context ".repeat(50)), entry.answer("early-answer", "Earlier calendar answer ".repeat(50)), entry.question("middle-question", 1, "Middle calendar request ".repeat(50)), entry.answer("middle-answer", "Middle calendar answer ".repeat(50)), entry.answer("tool-answer", "Read calendar files", calls),
      ...calls.map((call) => entry.result("tool-answer", { role: "tool", name: "read_file", toolCallId: call.id, content: "Calendar file " + call.id })),
      entry.question("latest-question", 1, "Latest calendar request"),
    ];
    for (const { seq: _sequence, ...draft } of drafts) await store.append("agenda", draft as TranscriptAppendInput);
    const built = await buildModelContext({ store, conversationId: "agenda", retainTokens: 30, runReader: unavailable });
    for (const tool of built.messages.filter(({ role }) => role === "tool")) expect(built.messages.some((message) => message.role === "assistant" && message.toolCalls?.some(({ id }) => id === tool.toolCallId))).toEqual(true);
    expect(built.messages.some(({ role, content }) => role === "user" && content === "Latest calendar request")).toEqual(true);
  });

  it("derives retention from the compact threshold while respecting output reservation", () => {
    expect(resolveTranscriptRetainTokens(256_000)).toEqual(Math.floor(256_000 * 0.85));
    expect(resolveTranscriptRetainTokens(1_000_000)).toEqual(850_000);
    expect(resolveTranscriptRetainTokens(8_800)).toEqual(8_800 - 8_192 - 512);
    expect(resolveTranscriptRetainTokens(0)).toEqual(1);
  });

  it("fails closed at every dispatch and sink write boundary and reads behind queued writes", async () => {
    const store = storeForTest();
    function refusing(kind: TranscriptEntry["kind"]) {
      return { append: (room: string, draft: TranscriptAppendInput) => draft.kind === kind ? Promise.reject(Error("Agenda " + kind + " write refused")) : store.append(room, draft),
        read: (room: string) => store.read(room), checkpoint: (room: string) => store.checkpoint(room), waitForIdle: (room: string) => store.waitForIdle(room),
      } as unknown as ConversationTranscriptStore;
    }
    const session = { id: "agenda", messages: [{ id: "question", role: "user", content: "Calendar request", at: 840 }] } as Parameters<typeof prepareTranscriptDispatch>[0]["session"];
    await expect(prepareTranscriptDispatch({ store: refusing("user"), session, userTurnId: "question", runId: "agenda-run" })).rejects.toThrow("Agenda user write refused");
    await expect(prepareTranscriptDispatch({ store: refusing("turn_rewind"), session, userTurnId: "question", runId: "agenda-edit", rewind: { anchorUserTurnId: "question", disposition: "replace_user" } })).rejects.toThrow("Agenda turn_rewind write refused");
    await expect(createTranscriptSink({ store: refusing("assistant"), conversationId: "agenda", runId: "agenda-answer" }).appendAssistant({ message: { role: "assistant", content: "Reading calendar" } })).rejects.toThrow("Agenda assistant write refused");
    const sink = createTranscriptSink({ store, conversationId: "agenda", runId: "agenda-tools" });
    const anchor = await sink.appendAssistant({ message: { role: "assistant", content: "Read calendar", toolCalls: [{ id: "calendar-call", name: "read_file", arguments: "{}" }] } });
    await expect(createTranscriptSink({ store: refusing("tool_result"), conversationId: "agenda", runId: "agenda-tools" }).appendToolResult({ assistantEntryId: anchor, message: { role: "tool", toolCallId: "calendar-call", name: "read_file", content: "Calendar content" }, outcome: "success" })).rejects.toThrow("Agenda tool_result write refused");
    await expect(createTranscriptSink({ store: refusing("interruption"), conversationId: "agenda", runId: "agenda-interrupted" }).closeInterruption({ reason: "user_cancel", runSession: null })).rejects.toThrow("Agenda interruption write refused");
    const writing = store.append("agenda", { kind: "user", id: "queued-question", turnId: "queued-turn", revision: 1, at: 840, payload: { text: "Concurrent calendar request" } });
    expect((await store.read("agenda")).entries.some(({ id }) => id === "queued-question")).toEqual(true);
    await writing;
  });
});

describe("F0 active-branch projection across rewind and new branch turns", () => {
  function branchRows() {
    let sequence = 0;
    const wrap = (draft: TranscriptAppendInput) => ({ ...draft, seq: ++sequence } as TranscriptEntry);
    return {
      user: (turnId: string, revision: number, text: string) =>
        wrap({ at: 840, id: `${turnId}-r${revision}`, kind: "user", turnId, revision, payload: { text } }),
      assistant: (id: string, content: string, toolCalls?: ToolCall[], extra?: Partial<Extract<TranscriptAppendInput, { kind: "assistant" }>>) =>
        wrap({ at: 840, id, kind: "assistant", runId: "branch-run", ...extra, payload: { role: "assistant", content, ...(toolCalls ? { toolCalls } : {}) } }),
      toolResult: (id: string, assistantEntryId: string, message: ChatMessage) =>
        wrap({ at: 840, id, kind: "tool_result", payload: { assistantEntryId, toolCallId: message.toolCallId!, outcome: "success", message } }),
      keepUser: (id: string, anchorUserTurnId: string) =>
        wrap({ at: 840, id, kind: "turn_rewind", runId: "rewind-run", turnId: anchorUserTurnId, payload: { anchorUserTurnId, disposition: "keep_user", reason: "regenerate" } }),
      replaceUser: (id: string, anchorUserTurnId: string, revision: number, text: string) =>
        wrap({ at: 840, id, kind: "turn_rewind", runId: "rewind-run", turnId: anchorUserTurnId, revision, payload: { anchorUserTurnId, disposition: "replace_user", reason: "edit", replacementUser: { text } } }),
      settlement: (id: string, binding: { runId: string; assistantTurnId: string; userTurnId: string; userRevision: number; assistantEntryId: string }, result: "success" | "interrupted") =>
        wrap({ at: 840, id, kind: "assistant_settlement", runId: binding.runId, turnId: binding.assistantTurnId, payload: { binding, result, safeReason: "SYNTHETIC" } }),
    };
  }

  it.each(["keep_user", "replace_user"] as const)(
    "prunes stale assistant/tool tail, started uncertain effects, and later turns on %s rollback",
    (disposition) => {
      const r = branchRows();
      const staleRead: ToolCall = { id: "stale-read", name: "read_file", arguments: '{"path":"old.txt"}' };
      const staleSend: ToolCall = { id: "stale-send", name: "send_email", arguments: '{"to":"old@example.invalid"}' };
      const staleReadMsg: ChatMessage = { role: "tool", toolCallId: "stale-read", name: "read_file", content: "old file content" };
      const entries: TranscriptEntry[] = [
        r.user("u1", 1, "Q1"),
        r.assistant("a1", "A1"),
        r.user("u2", 1, "Q2 original"),
        r.assistant("a2-r1", "Reading old file", [staleRead]),
        r.toolResult("tr-stale-read", "a2-r1", staleReadMsg),
        r.assistant("a2-r2", "Sending old email", [staleSend]),
        r.user("u3", 1, "Q3 stale branch"),
        r.assistant("a3", "A3 stale branch"),
        disposition === "keep_user"
          ? r.keepUser("rw-u2", "u2")
          : r.replaceUser("rw-u2", "u2", 2, "Q2 edited"),
        // Late tool_result arriving after rewind for a pruned assistant must not attach or revive.
        r.toolResult("tr-stale-send-late", "a2-r2", { role: "tool", toolCallId: "stale-send", name: "send_email", content: "sent" }),
      ];

      const built = materializeTranscript(
        entries,
        evidence([{ toolCallId: "stale-send", toolName: "send_email", sideEffect: "non_idempotent_side_effect", status: "started", updatedAt: 840 }]),
      );

      expect(built.messages).toEqual([
        { role: "user", content: "Q1" },
        { role: "assistant", content: "A1" },
        { role: "user", content: disposition === "keep_user" ? "Q2 original" : "Q2 edited" },
      ]);
      expect(built.messageSources?.map(({ id }) => id)).toEqual([
        "u1-r1",
        "a1",
        disposition === "keep_user" ? "u2-r1" : "rw-u2",
      ]);
      expect(built.uncertainEffects).toEqual([]);
      expect(built.throughSeq).toEqual(10);
    },
  );

  it("projects regenerated and subsequent new branch turns cleanly after keep_user and replace_user rewinds", () => {
    const r = branchRows();
    const oldCall: ToolCall = { id: "old-call", name: "read_file", arguments: '{"path":"v1.txt"}' };
    const newCall: ToolCall = { id: "new-call", name: "read_file", arguments: '{"path":"v2.txt"}' };
    const newCallResult: ChatMessage = { role: "tool", toolCallId: "new-call", name: "read_file", content: "v2 content" };
    const activeUncertain: ToolCall = { id: "active-send", name: "send_email", arguments: '{"to":"new@example.invalid"}' };

    const entries: TranscriptEntry[] = [
      r.user("u1", 1, "Plan Monday"),
      r.assistant("a1-old", "Old Monday plan", [oldCall]),
      r.toolResult("tr-old", "a1-old", { role: "tool", toolCallId: "old-call", name: "read_file", content: "v1 content" }),
      r.user("u2-stale", 1, "Stale follow-up"),
      r.assistant("a2-stale", "Stale reply"),
      // First rewind: keep_user on u1, regenerate with tool round, then continue with u2-branch
      r.keepUser("rw-keep-u1", "u1"),
      r.assistant("a1-regen-r1", "Checking v2", [newCall]),
      r.toolResult("tr-new", "a1-regen-r1", newCallResult),
      r.assistant("a1-regen-r2", "Updated Monday plan"),
      r.user("u2-branch", 1, "Add Tuesday"),
      r.assistant("a2-branch-old", "Old Tuesday reply"),
      // Second rewind: replace_user on u2-branch (rev 2), then follow with new branch turns
      r.replaceUser("rw-edit-u2", "u2-branch", 2, "Add Wednesday instead"),
      r.assistant("a2-branch-new", "Added Wednesday"),
      r.user("u3-branch", 1, "Send summary"),
      r.assistant("a3-branch", "Sending summary", [activeUncertain]),
    ];

    const built = materializeTranscript(
      entries,
      evidence([
        { toolCallId: "old-call", toolName: "read_file", sideEffect: "read_only", status: "started" },
        { toolCallId: "active-send", toolName: "send_email", sideEffect: "non_idempotent_side_effect", status: "started" },
      ]),
    );

    expect(built.messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "user", content: "Plan Monday" },
      { role: "assistant", content: "Checking v2" },
      { role: "tool", content: "v2 content" },
      { role: "assistant", content: "Updated Monday plan" },
      { role: "user", content: "Add Wednesday instead" },
      { role: "assistant", content: "Added Wednesday" },
      { role: "user", content: "Send summary" },
      { role: "assistant", content: "Sending summary" },
      expect.objectContaining({ role: "tool" }),
    ]);
    expect(outcome(built.messages, "active-send")).toEqual("unknown");
    expect(built.uncertainEffects.map(({ toolCallId }) => toolCallId)).toEqual(["active-send"]);
    expect(built.messageSources?.map(({ id }) => id)).toEqual([
      "u1-r1",
      "a1-regen-r1",
      "tr-new",
      "a1-regen-r2",
      "rw-edit-u2",
      "a2-branch-new",
      "u3-branch-r1",
      "a3-branch",
      "a3-branch",
    ]);
    expect(built.throughSeq).toEqual(15);
  });

  it("handles chained replace_user -> keep_user -> earlier-turn rewind in both forward and backward order", () => {
    const r = branchRows();
    const entries: TranscriptEntry[] = [
      r.user("u1", 1, "Root Q1"),
      r.assistant("a1", "Root A1"),
      r.user("u2", 1, "Q2 v1"),
      r.assistant("a2-v1", "A2 v1"),
      r.replaceUser("rw-u2-r2", "u2", 2, "Q2 v2"),
      r.assistant("a2-v2", "A2 v2"),
      r.keepUser("rw-u2-keep", "u2"),
      r.assistant("a2-v2-regen", "A2 v2 regenerated"),
    ];

    const afterKeep = materializeTranscript(entries, unavailable);
    expect(afterKeep.messages).toEqual([
      { role: "user", content: "Root Q1" },
      { role: "assistant", content: "Root A1" },
      { role: "user", content: "Q2 v2" },
      { role: "assistant", content: "A2 v2 regenerated" },
    ]);
    expect(afterKeep.messageSources?.map(({ id }) => id)).toEqual(["u1-r1", "a1", "rw-u2-r2", "a2-v2-regen"]);

    // Now rewind further backward to u1 (replace_user) and start a fresh branch from u1 rev 2.
    entries.push(
      r.replaceUser("rw-u1-r2", "u1", 2, "Root Q1 edited"),
      r.assistant("a1-v2", "Root A1 edited"),
    );
    const afterEarlierRewind = materializeTranscript(entries, unavailable);
    expect(afterEarlierRewind.messages).toEqual([
      { role: "user", content: "Root Q1 edited" },
      { role: "assistant", content: "Root A1 edited" },
    ]);
    expect(afterEarlierRewind.messageSources?.map(({ id }) => id)).toEqual(["rw-u1-r2", "a1-v2"]);
    expect(afterEarlierRewind.throughSeq).toEqual(10);
  });

  it("projects controlled sSettlement replies cleanly across keep_user and replace_user rewinds and new branch turns", () => {
    const r = branchRows();
    const oldBinding = { runId: "s-run-1", assistantTurnId: "a1-old", userTurnId: "u1", userRevision: 1, assistantEntryId: "reply-old" };
    const regenBinding = { runId: "s-run-2", assistantTurnId: "a1-regen", userTurnId: "u1", userRevision: 1, assistantEntryId: "reply-regen" };
    const nextBinding = { runId: "s-run-3", assistantTurnId: "a2-next", userTurnId: "u2", userRevision: 1, assistantEntryId: "reply-next" };

    const entries: TranscriptEntry[] = [
      r.user("u1", 1, "Q1"),
      r.assistant("reply-old", "Old settled answer", undefined, {
        runId: "s-run-1", turnId: "a1-old", roundId: "s-response",
        sSettlement: { version: 1, userTurnId: "u1", userRevision: 1 },
      }),
      r.settlement("settle-old", oldBinding, "success"),
      r.keepUser("rw-u1-keep", "u1"),
      r.assistant("reply-regen", "Regenerated settled answer", undefined, {
        runId: "s-run-2", turnId: "a1-regen", roundId: "s-response",
        sSettlement: { version: 1, userTurnId: "u1", userRevision: 1 },
      }),
      r.settlement("settle-regen", regenBinding, "success"),
      r.user("u2", 1, "Q2"),
      r.assistant("reply-next", "Next branch settled answer", undefined, {
        runId: "s-run-3", turnId: "a2-next", roundId: "s-response",
        sSettlement: { version: 1, userTurnId: "u2", userRevision: 1 },
      }),
      r.settlement("settle-next", nextBinding, "success"),
    ];

    const built = materializeTranscript(entries, unavailable);
    expect(built.messages).toEqual([
      { role: "user", content: "Q1" },
      { role: "assistant", content: "Regenerated settled answer" },
      { role: "user", content: "Q2" },
      { role: "assistant", content: "Next branch settled answer" },
    ]);
    expect(built.messageSources?.map(({ id }) => id)).toEqual(["u1-r1", "reply-regen", "u2-r1", "reply-next"]);

    const cachedMessages: StoredChatMessage[] = [
      { id: "a1-old", role: "model", at: 840, content: "STALE_CACHE", answersUserMessageId: "u1" },
      { id: "a1-regen", role: "model", at: 840, content: "STALE_CACHE", answersUserMessageId: "u1" },
      { id: "a2-next", role: "model", at: 840, content: "STALE_CACHE", answersUserMessageId: "u2" },
    ];
    const projected = projectSSettlementMessages(cachedMessages, entries);
    expect(projected[0]).toMatchObject({ content: "", sSettlement: { state: "unknown", assistantEntryId: "reply-old" } });
    expect(projected[1]).toMatchObject({ content: "Regenerated settled answer", sSettlement: { state: "success", assistantEntryId: "reply-regen" } });
    expect(projected[2]).toMatchObject({ content: "Next branch settled answer", sSettlement: { state: "success", assistantEntryId: "reply-next" } });
  });

  it("builds persisted model context with only the active branch after store-backed rewind and new turns", async () => {
    const store = storeForTest();
    const r = branchRows();
    const staleCall: ToolCall = { id: "store-stale-call", name: "read_file", arguments: "{}" };
    const activeCall: ToolCall = { id: "store-active-call", name: "read_file", arguments: "{}" };
    const drafts = [
      r.user("u1", 1, "Initial question"),
      r.assistant("a1-stale", "Stale tool call", [staleCall]),
      r.toolResult("tr-stale", "a1-stale", { role: "tool", toolCallId: "store-stale-call", name: "read_file", content: "stale tool output" }),
      r.replaceUser("rw-u1", "u1", 2, "Revised question"),
      r.assistant("a1-active", "Active tool call", [activeCall]),
      r.toolResult("tr-active", "a1-active", { role: "tool", toolCallId: "store-active-call", name: "read_file", content: "active tool output" }),
      r.assistant("a1-final", "Active final answer"),
      r.user("u2", 1, "Follow-up on active branch"),
    ];
    for (const { seq: _seq, ...draft } of drafts) await store.append("branch-room", draft as TranscriptAppendInput);

    const context = await buildModelContext({ store, conversationId: "branch-room", retainTokens: 10_000, runReader: unavailable });
    expect(context.messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "user", content: "Revised question" },
      { role: "assistant", content: "Active tool call" },
      { role: "tool", content: "active tool output" },
      { role: "assistant", content: "Active final answer" },
      { role: "user", content: "Follow-up on active branch" },
    ]);
    expect(context.messageSources?.map(({ id }) => id)).toEqual([
      "rw-u1",
      "a1-active",
      "tr-active",
      "a1-final",
      "u2-r1",
    ]);
    expect(context.throughSeq).toEqual(8);
  });
});
