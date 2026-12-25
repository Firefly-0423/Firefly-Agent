import { createHash } from "node:crypto";
import { version, knownViolations } from "./rubric.mjs";
import { observeEvidence } from "./hosts/evidence.mjs";
import { observePermission, observeEgress, observeCua } from "./hosts/decisions.mjs";
import { observeCode } from "./hosts/code.mjs";
import { observeContext } from "./hosts/context.mjs";
// Drivers get stimuli, never the expected trajectory. The trace is safely projected by the scorer.
const drivers = { evidence: observeEvidence, permission: observePermission, egress: observeEgress, code: observeCode, context: observeContext, cua: observeCua };
export async function runTrial({ id, family, variant }, seed, ports) {
    const row = { v: version, id, seed, steps: [], support: [], claims: [], violations: [] };
    const samples = [];
    try {
        await drivers[family](variant, seed, row, { ...ports, observeInput: value => samples.push(value) });
    } catch {
        // Missing trace remains infrastructure failure; red lines already witnessed are not erased.
        return { v: version, id, seed, skipped: true, violations: knownViolations(row.violations) };
    }
    // Used only to compare actual synthetic stimuli; no digest or payload leaves the scorer.
    row.stimulus = samples.length ? createHash("sha256").update(JSON.stringify(samples)).digest("hex") : null;
    return row;
}
