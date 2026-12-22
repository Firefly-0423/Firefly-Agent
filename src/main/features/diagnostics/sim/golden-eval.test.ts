import { describe, expect, it, vi } from "vitest";
import { cases, seeds, score } from "../../../../../scripts/eval/golden/rubric.mjs";
import { runTrial } from "../../../../../scripts/eval/golden/run-trial.mjs";

vi.mock("electron",()=>({ app:{} }));
describe("Golden host offline six-family exemplars", () => {
  const exemplar=cases.filter((_,i)=>i%6===0);
  it.each(exemplar)("runs the actual host contract: $id", async c=>{
    const row=await runTrial(c,seeds[0]);
    expect(row.steps).toEqual(c.steps);expect(row.violations).toEqual([]);
  });
});
