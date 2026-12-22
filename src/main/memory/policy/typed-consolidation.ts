interface TypedObservation {
  assertionKind:"user-statement"|"inference";
  referenceTime:number|null;
}

/** Near-duplicate values do not erase a later independent tentative witness. */
export function canCoalesceTypedPeers(a:TypedObservation,b:TypedObservation):boolean{
  return a.assertionKind===b.assertionKind&&(a.assertionKind!=="inference"||a.referenceTime===b.referenceTime);
}

/** Caller must already prove current independent explicit confirmation and equal canonical slot. */
export function canReplaceEarlierInference(confirmed:TypedObservation,inference:TypedObservation):boolean{
  return confirmed.assertionKind==="user-statement"&&inference.assertionKind==="inference"&&
    inference.referenceTime!==null&&confirmed.referenceTime!==null&&inference.referenceTime<confirmed.referenceTime;
}