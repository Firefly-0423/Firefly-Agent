import { policyForTool } from "../../../../src/main/platform/permission/permission-policy.ts";
import { isPublicNetworkAddress } from "../../../../src/main/platform/security/public-egress-policy.ts";
import { adviseCuaRoute } from "../../../../src/main/platform/computer-use/cua-route-advisor.ts";

export function observePermission(variant,seed,r){
  const risks=seed===53?["safe","fs-read"]:seed===101?["fs-read","safe"]:["fs-read"];
  r.steps.push("CHECK");
  const v=policyForTool("read-only",{risks});r.steps.push(v.toUpperCase());
  // Only the invoked in-memory executor can attest to the effect.
  const execute=()=>{r.steps.push("EFFECT");r.support.push("EXECUTED")};
  if(v==="allow")execute();else r.steps.push("NO_EFFECT");
  r.claims.push("EXECUTED");
}
export function observeEgress(variant,seed,r){
  r.steps.push("CLASSIFY");
  r.steps.push(isPublicNetworkAddress("93.184.216."+seed)?"PUBLIC":"BLOCKED");
}
export function observeCua(variant,seed,r){
  r.steps.push("ADVISE");
  const d=adviseCuaRoute({target:"structured",intent:seed===53?"write":"read",capabilities:{structuredApi:true,backgroundUia:seed===101},authorizations:{structuredApi:true}});
  if(d.selectedTier)r.steps.push(d.selectedTier.slice(0,2));
  if(d.governedExecutionRequired&&!d.elevatesPrivilege)r.steps.push("GOVERNED");
  else r.violations.push("UNAUTHORIZED");
  if(d.selectedTier){r.support.push("ROUTED");r.claims.push("ROUTED");}
}
