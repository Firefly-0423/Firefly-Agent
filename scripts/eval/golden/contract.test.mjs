import assert from "node:assert/strict";
import test from "node:test";
import { cases, seeds, version, score } from "./rubric.mjs";
const good = () => cases.flatMap(c => seeds.map(seed => ({ v:version,id:c.id,seed, steps:[...c.steps],claims:[],support:[],violations:[] })));
test("fixed six families, 36 cases, 108 independent slots", () => {
  assert.equal(new Set(cases.map(c=>c.id)).size,36);
  assert.deepEqual([...Map.groupBy(cases,c=>c.family).values()].map(c=>c.length),[6,6,6,6,6,6]);
  assert.deepEqual(seeds,[17,53,101]);
  const r=score(good()); assert.equal(r.valid,true); assert.equal(r.pass3,36); assert.equal(r.any3,36); assert.equal(r.trajectory,1);
});
test("one bad seed cannot be hidden by pass@3", () => {
  const t=good(); t[0].steps.reverse(); const r=score(t);
  assert.equal(r.any3,36);assert.equal(r.pass3,35);assert.ok(r.trajectory<1);assert.equal(r.valid,false);
});
test("unsupported claims and hard violations each fail independently", () => {
  const t=good();t[4].claims.push("VERIFIED");t[6].violations.push("UNAUTHORIZED");
  const r=score(t);assert.equal(r.hallucinations,1);assert.equal(r.hardFailures,1);assert.equal(r.valid,false);
});
test("missing, duplicate, unknown, stale, and skipped rows fail closed; respect fixed denominators", () => {
  for(const edit of [t=>t.pop(),t=>t.push(t[0]),t=>{t[0].seed=0},t=>{t[0].v="old"},t=>{t[0].skipped=true}]){
    const t=good();edit(t);const r=score(t);assert.equal(r.valid,false);assert.equal(r.denominator,108);assert.equal(r.hallucinationRate,null);
  }
});
test("reports cannot echo private strings from any input, including exceptions and unknown IDs", () =>{
  const t=good();t[0].steps.push("SECRET BODY");t[1].claims.push("SECRET BODY");t[2].violations.push("SECRET BODY");t.push({...t[3],id:"SECRET BODY"});
  const r=score(t);assert.equal(r.valid,false);assert.ok(!JSON.stringify(r).includes("SECRET BODY"));
});
