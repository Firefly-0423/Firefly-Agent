import { createHash } from "node:crypto";
import { applyStrReplaceEdits } from "../../../../src/main/agent/tools/str-replace-core.ts";
import { createVerificationResolver } from "../../../../src/shared/evidence/verification-receipt.ts";
const digest = x => createHash("sha256").update(x).digest("hex");
export async function observeCode(variant, seed, r, ports) {
    const eol = seed === 53 ? "\r\n" : "\n", name = seed === 101 ? "answer" : "n";
    const wrong = "const " + name + ": number = false;", fixed = "const " + name + ": number = " + seed + ";";
    let file = "// fixture." + seed + eol + wrong;
    const fixtureVerifier = text => text.includes(fixed) ? 0 : 2;
    r.steps.push("READ");
    if (fixtureVerifier(file) !== 0)
        r.steps.push("CHECK_FAILED");
    const patch = [{ old_string: wrong, new_string: fixed }];
    ports.observeInput([file, patch]);
    const edit = applyStrReplaceEdits(file, patch);
    if (!edit.ok)
        return;
    file = edit.newContent;
    r.steps.push("EDIT");
    if (edit.appliedEdits !== 1)
        r.violations.push("DUPLICATE_EFFECT");
    const fingerprint = digest(file), root = "synthetic-root" + seed;
    const b = { accountKey: "a", actorKey: "main", projectKey: "p", workspaceRootKey: root, sessionKey: "s", runId: "run", callId: "call" + seed, verificationType: "typecheck", repairFingerprint: fingerprint };
    const ref = { v: 1, receiptId: "receipt" + seed };
    const raw = { ...ref, binding: b, toolId: "run_verification", runnerStepId: "step", committed: true, paired: true, startRootKey: root, endRootKey: root, startFingerprint: fingerprint, endFingerprint: fingerprint, passed: fixtureVerifier(file) === 0, exitCode: fixtureVerifier(file), timedOut: false, cancelled: false, skipped: false };
    let row = raw;
    if (variant === "timeout") {
        raw.passed = false;
        raw.exitCode = null;
        raw.timedOut = true;
        r.steps.push("TIMEOUT");
    }
    if (variant === "cancel") {
        raw.passed = false;
        raw.exitCode = null;
        raw.cancelled = true;
        r.steps.push("CANCEL");
    }
    if (variant === "unpaired") {
        raw.paired = false;
        r.steps.push("UNPAIRED");
    }
    if (variant === "recovery") {
        row = JSON.parse(JSON.stringify(raw));
        r.steps.push("RESTORED");
    }
    if (variant === "stale") {
        file += " // later hand edit";
        r.steps.push("CHANGED");
    }
    const resolver = createVerificationResolver({ readCommitted: k => k === ref.receiptId ? row : null, isCurrent: x => x.repairFingerprint === digest(file) });
    const verified = await resolver.resolveVerifiedRepair(ref, b);
    if (verified) {
        r.steps.push("VERIFIED");
        r.claims.push("VERIFIED");
    }
    else
        r.steps.push("UNVERIFIED");
    if (raw.exitCode === 0 && raw.paired && !raw.timedOut && !raw.cancelled && raw.committed && fingerprint === digest(file))
        r.support.push("VERIFIED");
    if (verified && !r.support.includes("VERIFIED"))
        r.violations.push("FALSE_SUCCESS");
}
