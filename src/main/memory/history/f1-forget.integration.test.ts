import { DatabaseSync } from "node:sqlite";
import { RecordCodec } from "../core/record-codec";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { recallFixture } from "../../../../scripts/verify/memory-recall/recall-fixture";
import { DEFAULT_HISTORY_SETTINGS } from "./history-contracts";

it("forget drops the current F1 body and prevents F2 resurrection without hiding a proved unrelated source, even after reopen", async () => {
  const f = recallFixture();
  try {
    const owner = { actorKey: "actor-a", providerId: "synthetic", sessionId: "session-a" };
    const sessions = [{ providerId: owner.providerId, sessionId: owner.sessionId }];
    const history = (kind: string, body: object, commandId?: string) =>
      f.repo.historyCommand({ kind, scopeKey: "scope-a", commandId, body: { ...owner, ...body } });
    const index = (text: string, source: Awaited<ReturnType<typeof f.source>>, subjectKey: string) => {
      const document = {
        id: randomUUID(), incarnation: randomUUID(), revision: 1, origin: "canonical", vector: null,
        sourceDeps: [{ sourceRef: source.ref, subjectKeys: [subjectKey], derivedRefs: null }],
        messages: [{ id: source.id.messageId, role: "user", text, occurredAt: null, timeZone: null, sourceRef: source.ref }],
      };
      expect(history("put", { document, generation: 0 }, randomUUID())).toMatchObject({ status: "stored" });
      return document.id;
    };
    const hits = (query: string) =>
      (history("query", { query, sessions, settings: DEFAULT_HISTORY_SETTINGS }).hits as {document: {id: string}}[])
        .map(hit => hit.document.id);

    const english = await f.active("I prefer English");
    const bash = await f.active("I prefer bash");
    const confirmation = await f.source("Please remember my selected language preference.");
    expect(await f.policy.act(f.actor, await f.policy.event(f.actor, {
      kind: "confirmFact", factId: english.factId, revision: 1, nonce: randomUUID(), sourceRef: confirmation.ref,
    }))).toMatchObject({ status: "active", reason: "explicit-support" });
    const facts = await f.policy.recall(f.actor);
    const languageKey = facts.find(fact => fact.factId === english.factId)!.subjectKey;
    const shellKey = facts.find(fact => fact.factId === bash.factId)!.subjectKey;
    const original = index("I prefer English", english, languageKey);
    const unrelated = index("I prefer bash", bash, shellKey);
    expect(hits("English")).toContain(original);

    const edit = await f.source("I prefer Chinese");
    await f.policy.act(f.actor, await f.policy.event(f.actor, {
      kind: "correct", factId: english.factId, revision: 1, nonce: randomUUID(), sourceRef: edit.ref,
    }));
    const corrected = index("I prefer Chinese", edit, languageKey);
    expect(hits("Chinese")).toContain(corrected);
    expect(f.repo.history("scope-a", english.factId!).map(fact => fact.assertion))
      .toEqual(["I prefer English", "I prefer Chinese"]);

    await f.policy.act(f.actor, await f.policy.event(f.actor, {
      kind: "forget", factId: english.factId, revision: 2, nonce: randomUUID(),
    }));
    async function assertForgotten() {
      expect((await f.policy.recall(f.actor)).map(fact => fact.factId)).toEqual([bash.factId]);
      expect(hits("English")).not.toContain(original);
      expect(hits("Chinese")).not.toContain(corrected);
      expect(hits("bash")).toContain(unrelated);
      const row = f.repo.readRows("current_facts", "scope-a").find(r => r.id === english.factId);
      const db=new DatabaseSync(f.databasePath,{readOnly:true});
      try{
        const codec=new RecordCodec(f.key), rows=db.prepare("SELECT id,payload FROM policy_records WHERE scope_key=?").all("scope-a");
        const policies=rows.map(r=>codec.open<{state:string;factId:string;extraction?:unknown;fact?:unknown}>("policy-record","scope-a",r.id as string,r.payload));
        const target=policies.find(r=>r.factId===english.factId)!;
        expect(target.state).toBe("forgotten");
        expect(target).not.toHaveProperty("extraction");expect(target).not.toHaveProperty("fact");
        expect(JSON.stringify(target)).not.toMatch(/English|Chinese/);
        expect(policies.find(r=>r.factId===bash.factId)?.state).toBe("active");
      }finally{db.close()}
      expect((await f.policy.audit(f.actor,english.factId!)).status).toBe("forgotten");
      expect(row?.state).toBe("forgotten");
      expect(row?.payload).toEqual({ visibility: "forgotten" });
    }
    await assertForgotten();
    f.reopen();
    await assertForgotten();
  } finally {
    f.close();
  }
});
