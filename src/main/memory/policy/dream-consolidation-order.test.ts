import { expect, it } from "vitest";
import { canCoalesceTypedPeers, canReplaceEarlierInference } from "./typed-consolidation";
const older={assertionKind:"inference",referenceTime:1,value:"same-language"} as const;
const newer={...older,referenceTime:3};
const accepted={assertionKind:"user-statement",referenceTime:2,value:"another-language"} as const;
const values=[older,newer,accepted];
const allOrders=values.flatMap(first=>values.filter(second=>first!==second).map(second=>[first,second,values.find(last=>last!==first&&last!==second)!]));
it.each(allOrders)("retains the newer contradictory inference regardless of page/ID order",(...ordered)=>{
 const survivors=new Set(ordered);
 for(const a of ordered)for(const b of ordered){
  if(a===b||!survivors.has(a)||!survivors.has(b))continue;
  if(a.value===b.value&&canCoalesceTypedPeers(a,b))survivors.delete(b);
  if(a===accepted&&a.value!==b.value&&canReplaceEarlierInference(a,b))survivors.delete(b);
 }
 expect(survivors).toEqual(new Set([accepted,newer]));
});