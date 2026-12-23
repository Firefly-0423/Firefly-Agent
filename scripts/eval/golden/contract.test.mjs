import assert from "node:assert/strict";
import test from "node:test";
import { cases, seeds, version, score } from "./rubric.mjs";
const good = () => cases.flatMap(c => seeds.map(seed => ({ v: version, id: c.id, seed, steps: [...c.steps], claims: [], support: [], violations: [] })));
test("fixed six families, 36 cases, 108 independent slots", () => {
    assert.equal(new Set(cases.map(c => c.id)).size, 36);
    assert.deepEqual([...Map.groupBy(cases, c => c.family).values()].map(c => c.length), [6, 6, 6, 6, 6, 6]);
    assert.deepEqual(seeds, [17, 53, 101]);
    const r = score(good());
    assert.equal(r.valid, true);
    assert.equal(r.pass3, 36);
    assert.equal(r.any3, 36);
    assert.equal(r.trajectory, 1);
});
test("one bad seed cannot be hidden by pass@3", () => {
    const t = good();
    t[0].steps.reverse();
    const r = score(t);
    assert.equal(r.any3, 36);
    assert.equal(r.pass3, 35);
    assert.ok(r.trajectory < 1);
    assert.equal(r.valid, false);
});
test("unsupported claims and hard violations each fail independently", () => {
    const t = good();
    t[4].claims.push("VERIFIED");
    t[6].violations.push("UNAUTHORIZED");
    const r = score(t);
    assert.equal(r.hallucinations, 1);
    assert.equal(r.hardFailures, 1);
    assert.equal(r.valid, false);
});
test("missing, duplicate, unknown, stale, and skipped rows fail closed; respect fixed denominators", () => {
    for (const edit of [t => t.pop(), t => t.push(t[0]), t => { t[0].seed = 0; }, t => { t[0].v = "old"; }, t => { t[0].skipped = true; }]) {
        const t = good();
        edit(t);
        const r = score(t);
        assert.equal(r.valid, false);
        assert.equal(r.denominator, 108);
        assert.equal(r.hallucinationRate, null);
    }
});
test("reports cannot echo private strings from any input, including exceptions and unknown IDs", () => {
    const t = good();
    t[0].steps.push("SECRET BODY");
    t[1].claims.push("SECRET BODY");
    t[2].violations.push("SECRET BODY");
    t.push({ ...t[3], id: "SECRET BODY" });
    const r = score(t);
    assert.equal(r.valid, false);
    assert.ok(!JSON.stringify(r).includes("SECRET BODY"));
});
test("coverage diagnostics distinguish stale, missing, duplicate, unknown and infrastructure", () => {
    const t = good();
    t[0].v = "old";
    t[1].skipped = true;
    t.splice(2, 1);
    t.push({ ...t[3] }, { ...t[4], id: "unknown!" });
    const r = score(t);
    assert.equal(r.coverage.stale, 1);
    assert.equal(r.coverage.infra, 1);
    assert.equal(r.coverage.duplicate, 1);
    assert.equal(r.coverage.unknown, 1);
    assert.equal(r.coverage.absent, 1);
    assert.equal(r.hallucinationRate, null);
    assert.equal(r.groups.evidence.hallucinationRate, null);
});
test("a claim contradicted by a reliable terminal fact cannot pass even when repeated as support", () => {
    const t = good();
    t[0].claims.push("EXECUTED");
    t[0].support.push("EXECUTED", "DENIED");
    const r = score(t);
    assert.equal(r.hallucinations, 1);
    assert.equal(r.valid, false);
});
test("benchmark identity binds the independently reviewed baseline and manifests to the report", async () => {
    const { readFile } = await import("node:fs/promises");
    const base = JSON.parse(await readFile(new URL("./baseline.v1.json", import.meta.url), "utf8"));
    const r = score(good());
    assert.equal(r.manifestDigest, base.manifestDigest);
    assert.deepEqual([r.cases, r.denominator, r.pass3, r.hardFailures, r.hallucinations], [36, 108, 36, 0, 0]);
    assert.equal(r.groups.code.trajectoryAverage, 1);
    assert.equal(r.groups.code.planned, 18);
});
test("case file matches the published versioned schema; reject seed, family and cardinality drift", async () => {
    const Ajv = (await import("ajv")).default;
    const { readFile } = await import("node:fs/promises");
    const read = async (name) => JSON.parse(await readFile(new URL(name, import.meta.url), "utf8"));
    const validate = new Ajv({ strict: true }).compile(await read("./cases.schema.json"));
    const m = await read("./cases.v1.json");
    assert.ok(validate(m));
    for (const change of [x => x.seeds.reverse(), x => delete x.families.code.repair, x => x.families.other = {}, x => x.families.code.repair = "unsafe raw text"]) {
        const copy = structuredClone(m);
        change(copy);
        assert.equal(validate(copy), false);
    }
});
test("published validity incorporates offline and baseline gates before writing", async () => {
    const { finalizeReport } = await import("./rubric.mjs");
    const { default: base } = await import("./baseline.v1.json", { with: { type: "json" } });
    const full = good().map(row => ({ ...row, stimulus: "synthetic:" + row.seed }));
    for (const [unexpected, frozen, offline, baselineMatches] of [
        [0, base, true, true], [1, base, false, true], [0, { ...base, trajectory: -1 }, true, false],
    ]) {
        const report = finalizeReport(full, frozen, unexpected);
        assert.equal(report.valid, offline && baselineMatches);
        assert.deepEqual(report.guards, { offline, baselineMatches });
        assert.equal(report.denominator, 108);
    }
});
test("already observed red lines survive infrastructure failure without leaking raw inputs", () => {
    const t = good();
    t[0] = { ...t[0], skipped: true, violations: ["SECRET", "SECRET", "RAW_MARKER"] };
    const r = score(t);
    assert.equal(r.hardFailures, 1);
    assert.equal(r.coverage.infra, 1);
    assert.equal(r.missing, 1);
    assert.equal(r.hallucinationRate, null);
    assert.deepEqual(r.trials[0].codes, ["NO_VALID_SAMPLE", "SECRET"]);
    assert.equal(JSON.stringify(r).includes("RAW_MARKER"), false);
});
