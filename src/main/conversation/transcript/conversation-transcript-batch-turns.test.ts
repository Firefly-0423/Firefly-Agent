import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { projectBatchTurnSnapshot, projectTranscriptRewindAnchor } from "./conversation-transcript-settlement";
import { userRevisionKey, type TranscriptEntry, type TranscriptSnapshot } from "./conversation-transcript-types";

type Row<K extends TranscriptEntry["kind"]> = Extract<TranscriptEntry, {kind: K}>;
const incarnation = "transcript-generation-a";
function turn(id: string, seq: number, userTurnId = id, userRevision = 1) {
  const runId = "run-" + id, assistantTurnId = "answer-" + id, assistantEntryId = runId + ":assistant:s-response";
  const user: Row<"user"> = { kind: "user", id: "user-event-" + id, seq, at: 1, turnId: userTurnId, revision: userRevision, payload: {text: "private prompt"} };
  const assistant: Row<"assistant"> = { kind: "assistant", id: assistantEntryId, seq: seq + 1, at: 2, runId, turnId: assistantTurnId, roundId: "s-response",
    sSettlement: {version: 1, userTurnId, userRevision}, payload: {role: "assistant", content: "private reply"} };
  const marker: Row<"assistant_settlement"> = { kind: "assistant_settlement", id: "settled-" + id, seq: seq + 2, at: 3, runId, turnId: assistantTurnId,
    payload: {binding: {runId, assistantTurnId, assistantEntryId, userTurnId, userRevision}, result: "success", safeReason: "completed"} };
  return {user, assistant, marker};
}
function snapshot(entries: TranscriptEntry[]): TranscriptSnapshot {
  return {schemaVersion: 1, throughSeq: entries.at(-1)?.seq ?? 0, entries, seenEntryIds: entries.map(row => row.id),
    seenUserRevisions: entries.flatMap(row => row.kind === "user" ? [userRevisionKey(row.turnId!, row.revision!)] : [])};
}
describe("projectBatchTurnSnapshot", () => {
  it("returns only ordered active success proofs without text; the watermark includes the unsettled tail", () => {
    const a = turn("one", 1), b = turn("two", 4), c = turn("three", 7);
    const source = snapshot([a.user, a.assistant, a.marker, b.user, b.assistant, b.marker, c.user, c.assistant]);
    const before = structuredClone(source);
    expect(projectBatchTurnSnapshot(source, incarnation)).toEqual({incarnation, throughSeq: 8, turns: [
      {userTurnId: "one", userRevision: 1, assistantEntryId: "run-one:assistant:s-response", settlementSeq: 3},
      {userTurnId: "two", userRevision: 1, assistantEntryId: "run-two:assistant:s-response", settlementSeq: 6},
    ]});
    expect(source).toEqual(before);
  });
  it.each(["interrupted", "forged", "duplicate-marker", "legacy", "missing-proof"] as const)("%s is not a completed round", kind => {
    const t = turn("one", 1), entries: TranscriptEntry[] = [t.user, t.assistant];
    if (kind === "legacy" || kind === "missing-proof") {
      delete t.assistant.sSettlement;
      if (kind === "legacy") t.assistant.roundId = "legacy-round";
    } else {
      if (kind === "interrupted") t.marker.payload.result = "interrupted";
      if (kind === "forged") t.marker.payload.binding.userTurnId = "some-other-user";
      entries.push(t.marker);
      if (kind === "duplicate-marker") entries.push({...t.marker, id: "repeat", seq: 4});
    }
    const source = snapshot(entries);
    expect(projectBatchTurnSnapshot(source, incarnation)).toEqual({incarnation, throughSeq: source.throughSeq, turns: []});
  });
  it.each(["regenerate", "edit"] as const)("%s drops the superseded success and rewound suffix; only the replacement can count", reason => {
    const a = turn("one", 1), b = turn("two", 4), rev = reason === "edit" ? 2 : 1;
    const rewind: Row<"turn_rewind"> = {kind: "turn_rewind", id: "rewind", at: 7, seq: 7, turnId: "one", ...(reason === "edit" && {revision: 2}),
      payload: {reason, anchorUserTurnId: "one", disposition: reason === "edit" ? "replace_user" : "keep_user", ...(reason === "edit" && {replacementUser: {text: "private edit"}})}};
    const before = [a.user, a.assistant, a.marker, b.user, b.assistant, b.marker, rewind];
    expect(projectBatchTurnSnapshot(snapshot(before), incarnation)).toEqual({incarnation, throughSeq: 7, turns: []});
    expect(projectTranscriptRewindAnchor(before)).toEqual({seq: reason === "edit" ? 7 : 1, originSeq: 1, turnId: "one", revision: rev});
    const c = turn("replacement", 7, "one", rev);
    expect(projectBatchTurnSnapshot(snapshot([...before, c.assistant, c.marker]), incarnation)).toEqual({incarnation, throughSeq: 9,
      turns: [{userTurnId: "one", userRevision: rev, assistantEntryId: "run-replacement:assistant:s-response", settlementSeq: 9}]});
  });
  it("refuses a missing incarnation or inconsistent watermark rather than advancing a replay cursor", () => {
    const t = turn("one", 1), source = snapshot([t.user, t.assistant, t.marker]);
    for (const bad of [2, 4, NaN]) {
      expect(() => projectBatchTurnSnapshot({...source, throughSeq: bad}, incarnation)).toThrow("TRANSCRIPT_BATCH_SNAPSHOT_INVALID");
    }
    expect(() => projectBatchTurnSnapshot(source, "")).toThrow("TRANSCRIPT_BATCH_SNAPSHOT_INVALID");
    expect(projectBatchTurnSnapshot(snapshot([]), incarnation)).toEqual({incarnation, throughSeq: 0, turns: []});
  });
  it("does not count a success across a missing transcript row, even when the final watermark agrees", () => {
    const t = turn("one", 1), incomplete = snapshot([t.user, t.assistant, {...t.marker, seq: 4}]);
    expect(() => projectBatchTurnSnapshot(incomplete, incarnation)).toThrow("TRANSCRIPT_BATCH_SNAPSHOT_INVALID");
  });
  it("does not rescan the complete conversation for each successful turn", () => {
    function entryReads(count: number) {
      const entries: TranscriptEntry[] = [];
      for (let i = 0; i < count; i++) {
        const t = turn(String(i), i * 3 + 1);
        entries.push(t.user, t.assistant, t.marker);
      }
      const source = snapshot(entries);
      let reads = 0;
      source.entries = new Proxy(entries, {get(rows, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(rows, key, receiver);
      }});
      expect(projectBatchTurnSnapshot(source, incarnation).turns).toHaveLength(count);
      return reads;
    }
    expect(entryReads(128)).toBeLessThanOrEqual(2.5 * entryReads(64));
  });
  it("a marker with conflicting run/assistant links cannot certify either active round", () => {
    const a = turn("one", 1), b = turn("two", 4);
    const crosslink = {...b.marker, id: "crosslink", seq: 7, runId: a.marker.runId, turnId: a.marker.turnId};
    expect(projectBatchTurnSnapshot(snapshot([a.user, a.assistant, a.marker, b.user, b.assistant, b.marker, crosslink]), incarnation))
      .toEqual({incarnation, throughSeq: 7, turns: []});
  });
});

describe("ordinary canonical batch proof",()=>{
  const entries = (withTool:boolean):TranscriptEntry[] => {
    const rows:TranscriptEntry[]=[{kind:"user",id:"user-u",seq:1,at:1,turnId:"u",revision:1,payload:{text:"synthetic user"}}];
    if(withTool){
      rows.push({kind:"assistant",id:"run-ordinary:assistant:round-0",seq:2,at:2,runId:"run-ordinary",turnId:"answer-u",roundId:"round-0",
        payload:{role:"assistant",content:"",toolCalls:[{id:"call-a",name:"read_fixture",arguments:"{}"}]}});
      rows.push({kind:"tool_result",id:"run-ordinary:tool:call-a",seq:3,at:3,runId:"run-ordinary",roundId:"round-0",
        payload:{assistantEntryId:"run-ordinary:assistant:round-0",toolCallId:"call-a",outcome:"success",message:{role:"tool",content:"ok",toolCallId:"call-a",name:"read_fixture"}}});
    }
    const tail=withTool?"round-1":"n0";
    rows.push({kind:"assistant",id:"run-ordinary:assistant:"+tail,seq:rows.length+1,at:4,runId:"run-ordinary",turnId:"answer-u",
      ...(withTool?{roundId:tail}:{}),payload:{role:"assistant",content:"synthetic final"}});
    return rows;
  };
  it.each([false,true])("accepts the actual final ordinary turn, tools=%s, only with matching durable owner proof",(withTool)=>{
    const rows=entries(withTool),last=rows.at(-1)!;
    const proof={userTurnId:"u",revision:1,userEntryId:"user-u",assistantEntryId:last.id,
      digest:createHash("sha256").update(JSON.stringify([rows[0],last])).digest("hex"),
      ...(withTool?{toolCalls:[{toolCallId:"call-a",toolName:"read_fixture",status:"committed" as const}]}:{})};
    const read=()=>proof;
    expect(projectBatchTurnSnapshot(snapshot(rows),incarnation,read).turns).toEqual([
      {userTurnId:"u",userRevision:1,assistantEntryId:last.id,settlementSeq:last.seq}
    ]);
    expect(projectBatchTurnSnapshot(snapshot(rows),incarnation).turns).toEqual([]);
    expect(projectBatchTurnSnapshot(snapshot(rows),incarnation,()=>({...proof,revision:2})).turns).toEqual([]);
    if(withTool)expect(projectBatchTurnSnapshot(snapshot(rows),incarnation,()=>({...proof,toolCalls:[{toolCallId:"call-a",toolName:"read_fixture",status:"started" as const}]})).turns).toEqual([]);
    const rewind:TranscriptEntry={kind:"turn_rewind",id:"edit-u",seq:rows.length+1,at:5,turnId:"u",revision:2,payload:{anchorUserTurnId:"u",disposition:"replace_user",reason:"edit",replacementUser:{text:"new"}}};
    expect(projectBatchTurnSnapshot(snapshot([...rows,rewind]),incarnation,read).turns).toEqual([]);
  });
});