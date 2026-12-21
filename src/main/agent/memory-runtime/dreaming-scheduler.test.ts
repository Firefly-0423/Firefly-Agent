import { describe, expect, it, vi } from "vitest";
import { createDreamingScheduler } from "./dreaming-scheduler";
import { DEFAULT_RECALL_POLICY, initializeStrength, isArchiveCandidate } from "../../memory/recall/recall-decay";

describe("P3-2 foreground priority", () => {
  it("does not run on the foreground stack, coalesces triggers, yields to admission, and survives a retry", async () => {
    const jobs: (() => void)[] = []; let unblock!: () => void;
    const signals: AbortSignal[] = []; const outcomes: number[] = [];
    const owner = createDreamingScheduler({
      defer: fn => { jobs.push(fn); return () => { const i=jobs.indexOf(fn); if(i>=0)jobs.splice(i,1); }; },
      step: async signal => { const i=signals.push(signal); if(i===1)await new Promise<void>(r=>{unblock=r;}); if(!signal.aborted) outcomes.push(i); return false; },
    });
    owner.hint(); owner.hint(); expect(jobs).toHaveLength(1);expect(signals).toHaveLength(0);
    jobs.shift()!();await Promise.resolve();expect(signals).toHaveLength(1);
    const exit=owner.enterForeground();expect(signals[0].aborted).toBe(true);
    owner.hint();unblock();await owner.drain();expect(outcomes).toEqual([]);expect(jobs).toHaveLength(0);
    exit();exit();expect(jobs).toHaveLength(1);jobs.shift()!();await owner.drain();expect(outcomes).toEqual([2]);
    owner.close();owner.hint();expect(jobs).toHaveLength(0);
  });
  it("never archives a confirmed fact even if an older policy disabled its optional protection", () => {
    const p={...DEFAULT_RECALL_POLICY,protectExplicitConfirmation:false};
    expect(isArchiveCandidate(initializeStrength(1),400*86_400_000,p,{explicitConfirmation:true,pinned:false,required:false})).toBe(false);
  });
});