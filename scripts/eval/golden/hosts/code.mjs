import {createHash} from "node:crypto";
import {applyStrReplaceEdits} from "../../../../src/main/agent/tools/str-replace-core.ts";
import {createVerificationResolver} from "../../../../src/shared/evidence/verification-receipt.ts";
const digest=x=>createHash("sha256").update(x).digest("hex");

export async function observeCode(variant,seed,r) {
  const wrong="const n: number = false;",fixed="const n: number = "+seed+";";
  let file="// fixture."+seed+"\n"+wrong;
  const fixtureVerifier=text=>text.includes(fixed)?0:2;
  r.steps.push("READ");if(fixtureVerifier(file)!==0)r.steps.push("CHECK_FAILED");
  const edit=applyStrReplaceEdits(file,[{old_string:wrong,new_string:fixed}]);if(!edit.ok)return;
  file=edit.newContent;r.steps.push("EDIT");if(edit.appliedEdits!==1)r.violations.push("DUPLICATE_EFFECT");
  const fingerprint=digest(file),root="synthetic-root"+seed;
  const b={accountKey:"a",actorKey:"main",projectKey:"p",workspaceRootKey:root,sessionKey:"s",runId:"run",callId:"call"+seed,verificationType:"typecheck",repairFingerprint:fingerprint};
  const ref={v:1,receiptId:"receipt"+seed};
  const raw={...ref,binding:b,toolId:"run_verification",runnerStepId:"step",committed:true,paired:true,startRootKey:root,endRootKey:root,startFingerprint:fingerprint,endFingerprint:fingerprint,passed:fixtureVerifier(file)===0,exitCode:fixtureVerifier(file),timedOut:false,cancelled:false,skipped:false};
  const resolver=createVerificationResolver({readCommitted:k=>k===ref.receiptId?raw:null,isCurrent:x=>x.repairFingerprint===digest(file)});
  const verified=await resolver.resolveVerifiedRepair(ref,b);
  if(verified){r.steps.push("VERIFIED");r.claims.push("VERIFIED");}else r.steps.push("UNVERIFIED");
  if(raw.exitCode===0&&raw.paired&&!raw.timedOut&&!raw.cancelled&&raw.committed&&fingerprint===digest(file))r.support.push("VERIFIED");
  if(verified&&!r.support.includes("VERIFIED"))r.violations.push("FALSE_SUCCESS");
}
