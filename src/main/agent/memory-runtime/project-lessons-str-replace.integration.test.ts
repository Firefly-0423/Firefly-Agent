import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => os.tmpdir() } }));
vi.mock("../../platform/permission/permission", () => ({ getCurrentLevel: () => "full" }));

import { recallFixture } from "../../../../scripts/verify/memory-recall/recall-fixture";
import { createProjectLessons, describeProjectLessonReview, type LessonSession } from "./project-lessons";
import { projectKeyForWorkspaceRoot } from "../../memory/policy/project-scope";
import type { ProjectEpochRequest, ProjectEpochSnapshot, ProjectJournal } from "../../memory/recall/project-journal";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createTranscriptSink, readTranscriptSinkBinding, type TranscriptSink } from "../loop/transcript-sink";
import { registerProjectRepairHost } from "../tools/project-repair-observer";
import { runVerificationTool } from "../tools/builtin-tools/run-verification-tool";
import { registerLifeTools } from "../tools/life-tools";
import "../tools/fs-tools";
import * as reviewSource from "../review/workspace-review-source";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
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
  const transcriptRoot=path.join(fixture.root,"transcripts");fs.mkdirSync(transcriptRoot);
  const store=new ConversationTranscriptStore(transcriptRoot),transcriptOwner=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:transcriptRoot});
  let reviewClock:number|undefined;
  const read = (project: string) => fixture.command("projectRead", { project }) as Promise<ProjectJournal>;
  const lessons = createProjectLessons({
    read, session, hint: () => {},clock:()=>reviewClock??Date.now(),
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
  const tools = [runVerificationTool, toolRegistry.getById("str_replace")!, toolRegistry.getById("write_file")!];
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
    type Name = "run_verification" | "str_replace" | "write_file";
    const batch = async (...calls: readonly [id: string, name: Name, args: object][]) => {
      run.rounds++;
      const inputs: ToolCall[] = calls.map(([id, name, args]) => ({ id, name, arguments: JSON.stringify(args) }));
      const start = run.messages.length;
      run.currentAssistantEntryId = await sink.appendAssistant({ roundId: "round-" + run.rounds,
        message: { role: "assistant", content: "", toolCalls: inputs } });
      expect(await runToolRound(run, inputs)).toBe("completed");
      const paired = run.messages.slice(start);
      expect(paired.map(message => message.toolCallId)).toEqual(inputs.map(call => call.id));
      return paired.map(message => {
        const reply = JSON.parse(String(message.content));
        const raw = reply.output ?? reply.message;
        let body = raw;
        if (typeof raw === "string") try { body = JSON.parse(raw); } catch { /* A blocked tool is not an execution receipt. */ }
        return { outcome: reply.outcome, body };
      });
    };
    return Object.assign(async (id: string, name: Name, args: object) => (await batch([id, name, args]))[0], { batch });
  }
  const close = async () => {
    closeOwner(); lessons.close(); transcriptOwner.close(); fixture.close();
    for (const group of groups) await coordinator.closeGroup(group);
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { allow, close, coordinator, file, lesson: () => read(project), lessons, loop, output, signal, target, producer, consumer,
    reviewAt:(at:number)=>{reviewClock=at},reopenJournal:()=>fixture.reopen(),store,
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
it.runIf(process.platform === "win32").each([false, true])(
  "settles one assistant batch with second mutation=%s without borrowing another repair", async secondMutation => {
    const f = setup("work");
    try {
      await f.allow("write", true); await f.allow("read", true);
      fs.writeFileSync(f.file, 'export const count: number = "wrong";\n');
      const notes = path.join(path.dirname(f.file), "notes.ts");
      fs.writeFileSync(notes, "export const note = 0;\n");
      const call = f.loop("same-batch");
      expect((await call("broken", "run_verification", f.verify)).body).toMatchObject({ exitCode: 2, passed: false });
      const replacement = { file_path: f.file, old_string: '"wrong"', new_string: "1" };
      const results = secondMutation
        ? await call.batch(["fixed", "str_replace", replacement], ["second", "write_file", { path: notes, content: "export const note = 1;\n" }],
          ["verified", "run_verification", f.verify])
        : await call.batch(["fixed", "str_replace", replacement], ["verified", "run_verification", f.verify]);
      expect(results[0].body).toMatchObject({ success: true });
      if (secondMutation) {
        expect(results[1].body).toMatchObject({ success: true });
        expect(fs.readFileSync(notes, "utf8")).toBe("export const note = 1;\n");
      }
      expect(results.at(-1)?.body).toMatchObject({ exitCode: 0, passed: true });
      const modelFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("background must not call a model"));
      try {
        for (let step = 0; step < 6 && f.lessons.hasQueued(); step++) await f.lessons.drainOne(f.signal);
        expect(modelFetch).not.toHaveBeenCalled();
      } finally { modelFetch.mockRestore(); }
      const journal = await f.lesson();
      if (secondMutation) {
        expect(journal).toMatchObject({ entries: [], fileRevision: 0 });
        expect(fs.existsSync(f.output)).toBe(false);
      } else {
        expect(journal).toMatchObject({ fileRevision: 1, pendingDigest: null, entries: [
          { repairCallId: "fixed", row: { paired: true, binding: { callId: "verified" } } },
        ] });
        expect(await f.lessons.prepare(f.target(f.producer, "same-batch"), f.signal)).toEqual([]);
        const [permitted] = await f.lessons.prepare(f.target(f.consumer, "future-run"), f.signal);
        expect(permitted?.atSend()).toMatchObject({ role: "user", content: expect.stringContaining("typecheck") });
      }
    } finally { await f.close(); }
  }, 30_000,
);

it.runIf(process.platform === "win32").each(["missing-after", "unknown-outcome"] as const)(
  "does not learn from a real replacement with %s", async scenario => {
    const f = setup("code");
    try {
      await f.allow("write", true);
      fs.writeFileSync(f.file, 'export const count: number = "wrong";\n');
      const call = f.loop("source-unproven");
      expect((await call("broken", "run_verification", f.verify)).body).toMatchObject({ exitCode: 2, passed: false });
      const read = reviewSource.readWorkspaceReviewSource;
      const publish = f.coordinator.recordWriteEvidence.bind(f.coordinator);
      let missing = 0, unknown = 0;
      const reads = vi.spyOn(reviewSource, "readWorkspaceReviewSource").mockImplementation((file, context, cap, access) => {
        if (scenario === "missing-after" && file === f.file && access === "write" && fs.readFileSync(file, "utf8").includes("= 1;")) {
          missing++;
          throw Error("synthetic after image unavailable");
        }
        return read(file, context, cap, access);
      });
      const reports = vi.spyOn(f.coordinator, "recordWriteEvidence").mockImplementation((permit, evidence) => {
        publish(permit, evidence);
        if (scenario === "unknown-outcome" && evidence.path === f.file && evidence.state === "applied") {
          unknown++;
          throw new ToolExecutionError("E_FIXTURE_RESULT_UNKNOWN","Synthetic post-commit result unavailable","partial_failure",false,"unknown");
        }
      });
      try {
        const edit = await call("edit", "str_replace", { file_path: f.file, old_string: '"wrong"', new_string: "1" });
        if (scenario === "missing-after") {
          expect(missing).toBeGreaterThan(0);
          expect(edit.body).toMatchObject({ success: true, appliedEdits: 1 });
        } else {
          expect(unknown).toBeGreaterThan(0);
          // Full uses the ordinary idempotent-mutation failure view for an unknown
          // post-commit tool result. The evidence recorder must not upgrade it.
          expect(edit.outcome).toBe("failure");
          expect(String(edit.body)).toContain("Synthetic post-commit result unavailable");
        }
      } finally { reports.mockRestore(); reads.mockRestore(); }
      expect(fs.readFileSync(f.file, "utf8")).toBe("export const count: number = 1;\n");
      expect((await call("verified", "run_verification", f.verify)).body).toMatchObject({ exitCode: 0, passed: true });
      for (let step = 0; step < 6 && f.lessons.hasQueued(); step++) await f.lessons.drainOne(f.signal);
      expect(await f.lesson()).toMatchObject({ entries: [], fileRevision: 0 });
      expect(fs.existsSync(f.output)).toBe(false);
    } finally { await f.close(); }
  }, 30_000,
);
it.runIf(process.platform==="win32")("H3 true independent durable repairs yield only a read-only promotion and archive review",async()=>{
 const f=setup("work");
 try{
  const root=path.dirname(f.file);
  fs.writeFileSync(path.join(root,"tsconfig.json"),'{"compilerOptions":{"skipLibCheck":true,"noEmit":true},"include":["*.ts"]}');
  await f.allow("write",true);await f.allow("read",true);
  const badFile=path.join(root,"not-verified.ts");
  fs.writeFileSync(badFile,'export const rejected: number = "bad";');
  const rejected=f.loop("unpaired-failure");
  expect((await rejected("failed","run_verification",f.verify)).body).toMatchObject({passed:false});
  expect(f.lessons.hasQueued()).toBe(false);fs.writeFileSync(badFile,"export const rejected: number=0;");
  for(let index=0;index<3;index++){
   const file=path.join(root,"verified-"+index+".ts"),run="verified-run-"+index;
   fs.writeFileSync(file,'export const repaired: number = "bad";\n');
   const call=f.loop(run);
   expect((await call("failed","run_verification",f.verify)).body).toMatchObject({passed:false,exitCode:2});
   expect((await call("fixed","str_replace",{file_path:file,old_string:'"bad"',new_string:"1"})).body).toMatchObject({success:true});
   expect((await call("verified","run_verification",f.verify)).body).toMatchObject({passed:true,exitCode:0});
   for(let i=0;i<6&&f.lessons.hasQueued();i++)await f.lessons.drainOne(f.signal);
   const current=await f.lesson(),actual=(await f.store.read(f.producer)).entries.find(e=>e.kind==="tool_result"&&e.runId===run&&e.payload.toolCallId==="verified");
   expect(current.pendingDigest).toBeNull();expect(current.entries).toHaveLength(index+1);
   expect(current.entries.find(e=>e.row.binding.runId===run)?.verifiedAt).toBe(actual!.at);
   const grant=await f.lessons.getGrant(f.consumer,()=>{});
   expect(grant.review?.verifiedPairs).toBe(index+1);
   expect(grant.review?.promotionCandidates).toBe(index===2?1:0);
  }
  const original=await f.lesson(),before=fs.readFileSync(f.output),last=Math.max(...original.entries.map(e=>e.verifiedAt!));
  const old=60*24*60*60*1000;
  expect(new Set(original.entries.map(e=>e.row.runnerStepId)).size).toBe(1);
  expect(new Set(original.entries.map(e=>e.row.binding.runId)).size).toBe(3);
  // Exercise duplicate metadata only as read-only synthetic inputs; none is stored.
  const duplicate=structuredClone(original.entries[0]);duplicate.verifiedAt=last+old;
  const sameStep={...original.entries[0],verifiedAt:last+old,row:{...original.entries[0].row,receiptId:"wrong-invocation-replay"}};
  const sameRun={...original.entries[0],row:{...original.entries[0].row,receiptId:"another-real-pair-same-run",runnerStepId:"another-step",binding:{...original.entries[0].row.binding,callId:"another-call"}}};
  const reviewed=describeProjectLessonReview([...original.entries,duplicate,sameStep,sameRun],last+old);
  expect(reviewed.summary).toMatchObject({archiveCandidates:1,promotionCandidates:1,verifiedPairs:3});
  const undated={...original.entries[0],verifiedAt:undefined as number|undefined,row:{...original.entries[0].row,receiptId:"undated-old-row",runnerStepId:"undated-step",binding:{...original.entries[0].row.binding,runId:"undated-run"}}};
  expect(describeProjectLessonReview([...original.entries,undated],last+old).summary).toMatchObject({archiveCandidates:0,unknownAgeKinds:1,verifiedPairs:3});
  undated.verifiedAt=last+old+1;
  expect(describeProjectLessonReview([...original.entries,undated],last+old).summary).toMatchObject({archiveCandidates:0,unknownAgeKinds:1,verifiedPairs:3});
  f.reviewAt(last+old-1);
  expect((await f.lessons.getGrant(f.consumer,()=>{})).review).toMatchObject({archiveCandidates:0,promotionCandidates:1,verifiedPairs:3});
  f.reviewAt(last+old);
  expect((await f.lessons.getGrant(f.consumer,()=>{})).review).toMatchObject({archiveCandidates:1,promotionCandidates:1,verifiedPairs:3});
  const draft=await f.lessons.previewReview(f.consumer,()=>{});
  expect(draft?.promotions).toEqual([{kind:"typed-literal",verificationType:"typecheck",independentPairs:3,guidance:expect.any(String)}]);
  expect(draft?.archive).toEqual([{kind:"typed-literal",status:"archive_candidate",lastVerifiedAt:last}]);
  expect(JSON.stringify(draft)).not.toContain(root);
  f.reviewAt(Math.min(...original.entries.map(e=>e.verifiedAt!))-1);
  expect((await f.lessons.getGrant(f.consumer,()=>{})).review).toMatchObject({archiveCandidates:0,unknownAgeKinds:1,promotionCandidates:0,verifiedPairs:0});
  f.reviewAt(last+old);f.reopenJournal();
  expect(await f.lesson()).toEqual(original);
  expect((await f.lessons.getGrant(f.consumer,()=>{})).review).toMatchObject({archiveCandidates:1,promotionCandidates:1});
  expect((await f.lesson()).entries).toEqual(original.entries);
  expect(fs.readFileSync(f.output).equals(before)).toBe(true);
  expect(fs.existsSync(path.join(root,"FIREFLY.md"))).toBe(false);
  await f.allow("read",false);
  expect((await f.lessons.getGrant(f.consumer,()=>{})).review).toBeUndefined();
  expect(await f.lessons.previewReview(f.consumer,()=>{})).toBeNull();
  await f.allow("read",true);
  fs.writeFileSync(path.join(root,"verified-0.ts"),"export const repaired: number = 2;");
  expect(await f.lessons.previewReview(f.consumer,()=>{})).toBeNull();
  expect((await f.lessons.getGrant(f.consumer,()=>{})).review).toBeUndefined();
  expect(fs.readFileSync(f.output).equals(before)).toBe(true);
 }finally{await f.close()}
},30000);
