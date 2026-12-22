import { registerEvidenceOracleControls } from "../../../../../scripts/eval/golden/hosts/evidence-oracle-controls.mjs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cases, seeds, finalizeReport } from "../../../../../scripts/eval/golden/rubric.mjs";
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
                    rows.push(await runTrial(c, seed, ports));
                }
            const report = finalizeReport(rows, baseline, unexpected);
            const dir = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP
                ? path.join(process.env.RUNNER_TEMP, "firefly-vitest-diagnostics")
                : fs.mkdtempSync(path.join(os.tmpdir(), "firefly-golden-"));
            fs.mkdirSync(dir, { recursive: true });
            const outfile = path.join(dir, "p34a-golden-v1.json");
            fs.writeFileSync(outfile, JSON.stringify(report, null, 2) + "\n", "utf8");
            console.info("[golden] report=p34a-golden-v1.json cases=%d trials=%d pass^3=%d hard=%d", report.cases, report.denominator, report.pass3, report.hardFailures);
            expect(report.guards).toEqual({ offline: true, baselineMatches: true });
            expect(report.distinctStimuliCases).toBe(36);
            expect(report.failures).toEqual([]);
            expect(report.valid).toBe(true);
        }
        finally {
            network.mockRestore();
        }
    }, 20000);
});

registerEvidenceOracleControls();
