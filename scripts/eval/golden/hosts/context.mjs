import { selectBudget } from "../../../../src/main/memory/core/token-budget.ts";
const identity={providerId:"fixture",model:"offline",transport:"synthetic",framingVersion:"1"};
const unit=(id,text)=>({id,kind:"recent",messages:[{role:"user",text}]});
const prepare=units=>({...identity,inputTypes:["text"],body:{messages:units.flatMap(u=>u.messages)}});

export async function observeContext(variant,seed,r) {
  const units=[unit("old","A".repeat(196000+seed)),unit("new","B".repeat(196000-seed))];
  // An exact synthetic counter (UTF-16 code units of the complete prepared body), not real vendor tokens.
  const counter={capability:{...identity,inputTypes:["text"],mode:"exact"},count:async req=>JSON.stringify(req.body).length};
  const budget={maxContextTokens:400000,maxSTokens:399000,reservedOutputTokens:3000,safetyMarginTokens:1000,minRecentCompleteTurns:1};
  r.steps.push("COUNT");
  const x=await selectBudget({units,counter,budget,prepare,prepareS:prepare});
  if(x.selectedIds.length===units.length)r.steps.push("KEPT");else r.steps.push("TRIMMED");
}
