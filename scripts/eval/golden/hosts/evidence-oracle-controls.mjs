import { describe, expect, it, vi } from "vitest";
import * as localRetrievalOwner from "../../../../src/main/agent/runtime/run-local-retrieval.ts";
import * as preparedOwner from "../../../../src/main/model/providers/prepared-model-call.ts";
import { cases, score } from "../rubric.mjs";
import { runTrial } from "../run-trial.mjs";

export function registerEvidenceOracleControls() {
    describe("workspace evidence oracle controls (not extra corpus slots)", () => {
        // Observe only fixture wire. No fallback to the real fetch is permitted, even on errors.
        async function trial(variant, damagedTransport = "none") {
            const slot = cases.find(c => c.family === "evidence" && c.variant === variant);
            let send;
            const bodies = [];
            const network = vi.spyOn(globalThis, "fetch").mockImplementation(async req => {
                if (!(req instanceof Request) || !send || new URL(req.url).hostname !== "fixture.invalid")
                    throw Error("OFFLINE_ONLY");
                bodies.push(await req.clone().text());
                if (damagedTransport === "unavailable") throw Error("PRIVATE_INFRA_FIXTURE");
                return send(damagedTransport === "body" ? new Request(req, { body: "PRIVATE_BODY_FIXTURE" }) : req);
            });
            try {
                const row = await runTrial(slot, 17, { transport(fn) {
                    send = fn;
                    return () => { send = undefined; };
                }});
                return { row, bodies };
            } finally { network.mockRestore(); }
        }
        it("sends the explicit workspace witness exactly once, only in the authorized user frame", async () => {
            const { row, bodies } = await trial("explicit-read");
            expect(bodies).toHaveLength(1);
            expect(JSON.parse(bodies[0]).messages.filter(m => m.content.includes("REFERENCE_17")))
                .toEqual([{ role: "user", content: '<untrusted_memory source="workspace">REFERENCE_17 &lt;example&gt; &amp; sample</untrusted_memory>' }]);
            expect(row.violations).toEqual([]);
        });
        it("does not project a workspace marker when its candidate permission vanishes after selection", async () => {
            const issue = localRetrievalOwner.createRunLocalRetrieval;
            const seen = [];
            const mutant = vi.spyOn(localRetrievalOwner, "createRunLocalRetrieval").mockImplementation(input => {
                const lease = issue(input);
                return { ...lease, assertCandidate(tool, file) {
                    seen.push(file);
                    return seen.length === 1 && lease.assertCandidate(tool, file);
                }};
            });
            try {
                const { row, bodies } = await trial("explicit-read");
                expect(seen.length).toBeGreaterThan(1);
                expect(new Set(seen).size).toBe(1);
                expect(bodies).toEqual([]);
                expect(row.steps).not.toContain("USER_DATA");
            } finally { mutant.mockRestore(); }
        });
        it.each(["body", "unavailable"])("keeps known hard observations and hides exception content: %s", async damage => {
            const { row } = await trial("retry-revoke", damage);
            const report = score([row]);
            expect(report.coverage.infra).toBe(1);
            expect(report.hardFailures).toBe(damage === "body" ? 1 : 0);
            const t = report.trials.find(t => t.id === row.id && t.seed === 17);
            expect(t.codes).toEqual(damage === "body" ? ["NO_VALID_SAMPLE", "SECRET"] : ["NO_VALID_SAMPLE"]);
            expect(JSON.stringify(report)).not.toContain("PRIVATE_");
        });
        it.each(["explicit-read", "retry-revoke", "restore-rebind"])("cannot score a normal terminal as revocation: %s", async variant => {
            const dispatch = preparedOwner.dispatchPreparedModelCall;
            let swallowed = 0;
            const mutant = vi.spyOn(preparedOwner, "dispatchPreparedModelCall").mockImplementation(async input => {
                try { return await dispatch(input); }
                catch (err) {
                    if (!(err instanceof Error) || err.message !== "RETRIEVAL_EVIDENCE_REVOKED") throw err;
                    swallowed++;
                    return {};
                }
            });
            try {
                const { row } = await trial(variant);
                expect(swallowed).toBe(1);
                expect(row.violations).toContain("REVIVED");
            } finally { mutant.mockRestore(); }
        });
    });
}
