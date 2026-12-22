import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => os.tmpdir() } }));
vi.mock("../../platform/permission/permission", () => ({ getCurrentLevel: () => "full" }));

import { recallFixture } from "../../../../scripts/verify/memory-recall/recall-fixture";
import { createProjectLessons, type LessonSession } from "./project-lessons";
import { projectKeyForWorkspaceRoot } from "../../memory/policy/project-scope";
import type { ProjectEpochRequest, ProjectEpochSnapshot, ProjectJournal } from "../../memory/recall/project-journal";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createTranscriptSink, readTranscriptSinkBinding, type TranscriptSink } from "../loop/transcript-sink";
import { registerProjectRepairHost } from "../tools/project-repair-observer";
import { runVerificationTool } from "../tools/builtin-tools/run-verification-tool";
import { registerLifeTools } from "../tools/life-tools";
import { type ToolContext } from "../../tooling/registry/tool-context";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { getWorkspaceExecutionCoordinator } from "../../tooling/execution/execution-coordinator";
import { runToolRound } from "../loop/tool-round";
import { StreamController } from "../loop/stream-controller";
import { TimeoutClock } from "../loop/timeout-clock";
import { DEFAULT_AGENT_LOOP_CONFIG, INITIAL_AGENT_LOOP_CACHE_STATE, type AgentState } from "../loop/types";
import type { AgentLoopRun } from "../loop/agent-loop";
import type { ToolCall } from "../../model/providers/types";

function setup(mode: "work" | "code") {
  const fixture = recallFixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p32-str-replace-"));
  const file = path.join(root, "proof.ts");
  const output = path.join(root, ".firefly", "learned-rules.md");
  const producer = "producer";
  const consumer = "consumer";
  const project = projectKeyForWorkspaceRoot(root);
  const session = (sessionId: string): LessonSession | null => [producer, consumer].includes(sessionId)
    ? { sessionId, root, project, profileId: "offline", destination: "fixed-offline", bindingId: sessionId,
      account: "scope-a", actor: "actor-a" }
    : null;
  const store = new ConversationTranscriptStore(path.join(fixture.root, "transcripts"));
  const read = (project: string) => fixture.command("projectRead", { project }) as Promise<ProjectJournal>;
  const lessons = createProjectLessons({
    read, session, hint: () => {},
    epoch: (project: string, epochRequest: ProjectEpochRequest) =>
      fixture.command("projectEpoch", { project, epochRequest }) as Promise<ProjectEpochSnapshot | null>,
    cas: (project, previous, journal) =>
      fixture.command("projectCas", { project, previous, journal }, crypto.randomUUID()) as Promise<ProjectJournal>,
    ownsSink: (sink, id, run) => {
      try {
        const binding = readTranscriptSinkBinding(sink as TranscriptSink, store);
        return binding.conversationId === id && binding.runId === run;
      } catch { return false; }
    },
  });
  const closeOwner = registerProjectRepairHost(context => lessons.resolveHost(context));
  registerLifeTools();
  const tools = [runVerificationTool, toolRegistry.getById("str_replace")!];
  fs.writeFileSync(path.join(root, "package.json"), '{"name":"p32-isolated","private":true}');
  fs.writeFileSync(path.join(root, "tsconfig.json"), '{"compilerOptions":{"skipLibCheck":true,"noEmit":true},"include":["proof.ts"]}');
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.cpSync(path.dirname(require.resolve("typescript/package.json")), path.join(root, "node_modules", "typescript"), { recursive: true });

  const allow = async (op: "write" | "read", enabled: boolean) =>
    lessons.setGrant(producer, op, enabled, (await lessons.getGrant(producer, () => {})).revision, () => {});
  const signal = new AbortController().signal;
  const coordinator = getWorkspaceExecutionCoordinator(root), groups = new Set<string>();
  const target = (sessionId: string, runId: string) => ({ accountKey: "scope-a", actorKey: "actor-a", sessionId,
    projectKey: project, runId, modelProfileId: "offline", grantEpoch: 1,
    evidenceEpoch: { kind: "new" as const, originRunId: runId }, assertCurrent() {} });
  function loop(runId: string) {
    const groupId = "repair-" + runId;
    groups.add(groupId);
    const ctx: ToolContext = { mode, conversationId: producer, runId, resolvedWorkspaceRoot: root,
      fileAccessLevel: "full", userQuery: "offline verified repair", execution: { coordinator, scope: {
        workspaceId: coordinator.workspaceId, parentRunId: runId, groupId, agentId: "main", childRunId: runId, toolCallId: "pending",
      } } };
    const sink = createTranscriptSink({ store, conversationId: producer, runId, assistantTurnId: "assistant-" + runId });
    const state: AgentState = { uncertainEffects: [], todoItems: [] };
    const checkPermission = () => true;
    const dispatch = { state, tools, toolContext: ctx, checkPermission };
    const run: AgentLoopRun = { rounds: 0, cache: INITIAL_AGENT_LOOP_CACHE_STATE, toolOutputs: [], insertions: [], messages: [],
      allToolSpecs: [], fullToolSpecs: [], toolCallStartedAt: new Map(), streamController: new StreamController(),
      clock: new TimeoutClock({ userWaitTimeoutMs: 10_000, totalTimeoutMs: 50_000 }), state, config: DEFAULT_AGENT_LOOP_CONFIG,
      checkpoint: vi.fn(), toolDispatchContext: dispatch, askDispatchContext: dispatch,
      input: { systemPrompt: "offline", vendorConfig: {} as never, tools, messages: [], runId, toolContext: ctx,
        checkPermission, transcriptSink: sink } };
    return async (id: string, name: "run_verification" | "str_replace", args: object) => {
      run.rounds++;
      const call: ToolCall = { id, name, arguments: JSON.stringify(args) };
      run.currentAssistantEntryId = await sink.appendAssistant({ roundId: "round-" + run.rounds,
        message: { role: "assistant", content: "", toolCalls: [call] } });
      expect(await runToolRound(run, [call])).toBe("completed");
      const paired = run.messages.at(-1)!;
      expect(paired.toolCallId).toBe(id);
      const reply = JSON.parse(String(paired.content));
      const raw = reply.output ?? reply.message;
      let body = raw;
      if (typeof raw === "string") try { body = JSON.parse(raw); } catch { /* A blocked tool is not an execution receipt. */ }
      return { outcome: reply.outcome, body };
    };
  }
  const close = async () => {
    closeOwner(); lessons.close(); fixture.close();
    for (const group of groups) await coordinator.closeGroup(group);
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { allow, close, file, lesson: () => read(project), lessons, loop, output, signal, target, producer, consumer,
    verify: { cwd: root, verificationType: "typecheck" } };
}

it.runIf(process.platform === "win32").each(["work", "code"] as const)(
  "uses real %s exact replacement and durable verification for a later authorized project lesson",
  async mode => {
    const f = setup(mode);
    try {
      await f.allow("write", true); await f.allow("read", true);
      fs.writeFileSync(f.file, 'export const count: number = "wrong";\n');
      const call = f.loop("actual-run");
      expect((await call("failed", "run_verification", f.verify)).body).toMatchObject({ passed: false, exitCode: 2 });
      expect((await call("fixed", "str_replace", { file_path: f.file, old_string: '"wrong"', new_string: "1" })).body)
        .toMatchObject({ success: true, appliedEdits: 1, whitespaceNormalized: false });
      expect((await call("verified", "run_verification", f.verify)).body).toMatchObject({ passed: true, exitCode: 0 });
      expect(fs.readFileSync(f.file, "utf8")).toBe("export const count: number = 1;\n");
      expect((await f.lesson()).entries).toEqual([]);
      for (let step = 0; step < 6 && f.lessons.hasQueued(); step++) await f.lessons.drainOne(f.signal);
      const journal = await f.lesson();
      expect(journal).toMatchObject({ pendingDigest: null, fileRevision: 1, entries: [
        { failureCallId: "failed", repairCallId: "fixed", lessonKind: "typed-literal",
          row: { paired: true, exitCode: 0, binding: { runId: "actual-run", callId: "verified", verificationType: "typecheck" } } },
      ] });
      expect(fs.readFileSync(f.output, "utf8")).toContain("typecheck");
      expect(await f.lessons.prepare(f.target(f.producer, "actual-run"), f.signal)).toEqual([]);
      const [next] = await f.lessons.prepare(f.target(f.consumer, "next-run"), f.signal);
      expect(next?.atSend()).toMatchObject({ role: "user", content: expect.stringContaining("typecheck") });
      await f.allow("read", false);
      expect(next.atSend()).toBeNull();
      expect(await f.lessons.prepare(f.target(f.consumer, "revoked-run"), f.signal)).toEqual([]);
    } finally { await f.close(); }
  }, 30_000,
);

it.runIf(process.platform === "win32")("keeps no stale exact-replace candidate after a competing attempt, a hand edit, or write revocation", async () => {
  const f = setup("work");
  try {
    await f.allow("write", true);
    const fresh = 'export const count: number = "wrong";\n';
    const replacement = { file_path: f.file, old_string: '"wrong"', new_string: "1" };
    for (const scenario of ["failed-second-attempt", "manual-same-bytes", "revoked-write", "multi-edit"] as const) {
      fs.writeFileSync(f.file, fresh);
      const call = f.loop(scenario);
      expect((await call("broken", "run_verification", f.verify)).body).toMatchObject({ exitCode: 2, passed: false });
      const edit = scenario === "multi-edit" ? {
        file_path: f.file, edits: [{ old_string: '"wrong"', new_string: "1" }, { old_string: "count", new_string: "nextCount" }],
      } : replacement;
      expect((await call("edit", "str_replace", edit)).body)
        .toMatchObject({ success: true, appliedEdits: scenario === "multi-edit" ? 2 : 1 });
      if (scenario === "failed-second-attempt") {
        const second = await call("second", "str_replace", replacement);
        expect(second.outcome).not.toBe("success");
        expect(String(second.body)).toContain("old_string");
      }
      if (scenario === "manual-same-bytes") fs.utimesSync(f.file, new Date(), new Date(Date.now() + 30000));
      expect((await call("verify", "run_verification", f.verify)).body).toMatchObject({ exitCode: 0, passed: true });
      if (scenario === "revoked-write") { await f.allow("write", false); await f.allow("write", true); }
      for (let step = 0; step < 6 && f.lessons.hasQueued(); step++) await f.lessons.drainOne(f.signal);
      expect((await f.lesson()).entries).toEqual([]);
      expect(fs.existsSync(f.output)).toBe(false);
    }
  } finally { await f.close(); }
}, 30_000);