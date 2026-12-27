import type {PreparedEvidenceV1} from "../../../shared/evidence/untrusted-memory";

/** Constructed only from a live Main run grant. No part of the callback is a ChatRequest field. */
export type RunEvidenceTarget=Readonly<{
  accountKey:string; actorKey:string; sessionId:string; projectKey:string|null;
  runId:string; modelProfileId:string; grantEpoch:number; assertCurrent():void;
  /** Stable for this authenticated run only; aborts synchronously on quiesce/close. */
  runSignal?:AbortSignal;
  evidenceEpoch?:import("./desktop-evidence-epoch").DesktopEvidenceEpoch;
}>;
export type PrepareRunEvidence=(target:RunEvidenceTarget,signal:AbortSignal)=>Promise<readonly PreparedEvidenceV1[]>;
export function combineRunEvidenceSources(...sources:(PrepareRunEvidence|undefined)[]):PrepareRunEvidence|undefined {
  const enabled=sources.filter((source):source is PrepareRunEvidence=>typeof source==="function");
  return enabled.length?async(target,signal)=>{
    const prepared:PreparedEvidenceV1[]=[];
    for(const source of enabled){target.assertCurrent();prepared.push(...await source(target,signal));target.assertCurrent();}
    return prepared;
  }:undefined;
}
