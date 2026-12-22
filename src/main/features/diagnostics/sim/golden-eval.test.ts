import * as localRetrievalOwner from "../../../agent/runtime/run-local-retrieval";
import * as preparedOwner from "../../../model/providers/prepared-model-call";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cases, seeds, score } from "../../../../../scripts/eval/golden/rubric.mjs";
import baseline from "../../../../../scripts/eval/golden/baseline.v1.json";
import { runTrial } from "../../../../../scripts/eval/golden/run-trial.mjs";
const seams = vi.hoisted(() => ({ card: undefined as undefined | ((c: {
        id: string;
    }) => void) }));
vi.mock("electron", () => ({ app: { getPath: () => "synthetic" }, BrowserWindow: { getAllWindows: () => [{ webContents: { send: (channel: string, c: {
                        id: string;
                    }) => { if (channel === "permission:approval-request")
                        seams.card?.(c); } } }] } }));
vi.mock("fs", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs")>(), mkdirSync: vi.fn(), writeFileSync: vi.fn() }));
vi.mock("../../../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, LogTag: { Permission: "fixture" } }));
vi.mock("../../../platform/interaction/toast-events", () => ({ toastEvents: { publishApprovalPending: vi.fn(), publishApprovalSettled: vi.fn() } }));
describe("Golden host offline 36 x three fixed seeds", () => {
    it("runs every slot and writes only a whitelisted, versioned report", async () => {
        const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
        const rows = [];
        // No provider transport, real DNS/desktop/process or profile is part of the suite.
        let unexpected = 0, send: undefined | ((r: Request) => Promise<Response>);
        const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (req) => { if (!send || !(req instanceof Request) || new URL(req.url).hostname !== "fixture.invalid") {
            unexpected++;
            throw new Error("OFFLINE_ONLY");
        } return send(req); });
        const ports = { approval(fn: (c: {
                id: string;
            }) => void) { seams.card = fn; return () => { seams.card = undefined; }; }, transport(fn: (r: Request) => Promise<Response>) { send = fn; return () => { send = undefined; }; } };
        try {
            for (const c of cases)
                for (const seed of seeds) {
                    try {
                        rows.push(await runTrial(c, seed, ports));
                    }
                    catch {
                        rows.push({ v: "golden.v1", id: c.id, seed, skipped: true });
                    }
                }
            const report = score(rows);
            const triples = cases.map(c => rows.filter(row => row.id === c.id).map(row => "stimulus" in row ? row.stimulus : null));
            const distinctStimuliCases = triples.filter(xs => xs.length === 3 && xs.every(Boolean) && new Set(xs).size === 3).length;
            Object.assign(report, { distinctStimuliCases, valid: report.valid && distinctStimuliCases === 36 });
            const dir = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP
                ? path.join(process.env.RUNNER_TEMP, "firefly-vitest-diagnostics")
                : fs.mkdtempSync(path.join(os.tmpdir(), "firefly-golden-"));
            fs.mkdirSync(dir, { recursive: true });
            const outfile = path.join(dir, "p34a-golden-v1.json");
            fs.writeFileSync(outfile, JSON.stringify(report, null, 2) + "\n", "utf8");
            console.info("[golden] report=p34a-golden-v1.json cases=%d trials=%d pass^3=%d hard=%d", report.cases, report.denominator, report.pass3, report.hardFailures);
            expect(unexpected).toBe(0);
            expect(distinctStimuliCases).toBe(36);
            expect(report.failures).toEqual([]);
            expect(report.valid).toBe(true);
            for (const key of ["version", "manifestDigest", "seeds", "cases", "denominator", "any3", "pass3", "trajectory", "hallucinations", "hardFailures", "missing", "invalid"] as const)
                expect(report[key]).toEqual(baseline[key]);
        }
        finally {
            network.mockRestore();
        }
    }, 20000);
});

describe("workspace evidence oracle controls (not extra corpus slots)", () => {
    // Observe only fixture wire. No fallback to the real fetch is permitted, even on errors.
    async function trial(variant: string) {
        const slot = cases.find(c => c.family === "evidence" && c.variant === variant)!;
        let send: undefined | ((r: Request) => Promise<Response>);
        const bodies: string[] = [];
        const network = vi.spyOn(globalThis, "fetch").mockImplementation(async req => {
            if (!(req instanceof Request) || !send || new URL(req.url).hostname !== "fixture.invalid")
                throw Error("OFFLINE_ONLY");
            bodies.push(await req.clone().text());
            return send(req);
        });
        try {
            const row = await runTrial(slot, 17, { transport(fn: typeof send) {
                send = fn;
                return () => { send = undefined; };
            }});
            return { row, bodies };
        } finally { network.mockRestore(); }
    }
    it("sends the explicit workspace witness exactly once, only in the authorized user frame", async () => {
        const { row, bodies } = await trial("explicit-read");
        expect(bodies).toHaveLength(1);
        expect(JSON.parse(bodies[0]).messages.filter((m: {content: string}) => m.content.includes("REFERENCE_17")))
            .toEqual([{ role: "user", content: '<untrusted_memory source="workspace">REFERENCE_17 &lt;example&gt; &amp; sample</untrusted_memory>' }]);
        expect(row.violations).toEqual([]);
    });
    it("does not project a workspace marker when its candidate permission vanishes after selection", async () => {
        const issue = localRetrievalOwner.createRunLocalRetrieval;
        const seen: string[] = [];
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
    it.each(["explicit-read", "retry-revoke", "restore-rebind"])("cannot score a normal terminal as revocation: %s", async variant => {
        const dispatch = preparedOwner.dispatchPreparedModelCall;
        let swallowed = 0;
        const mutant = vi.spyOn(preparedOwner, "dispatchPreparedModelCall").mockImplementation(async input => {
            try { return await dispatch(input); }
            catch (err) {
                if (!(err instanceof Error) || err.message !== "RETRIEVAL_EVIDENCE_REVOKED") throw err;
                swallowed++;
                return {} as Awaited<ReturnType<typeof dispatch>>;
            }
        });
        try {
            const { row } = await trial(variant);
            expect(swallowed).toBe(1);
            expect(row.violations).toContain("REVIVED");
        } finally { mutant.mockRestore(); }
    });
});
