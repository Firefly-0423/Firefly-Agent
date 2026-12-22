import { version } from "./rubric.mjs";
import { observeEvidence } from "./hosts/evidence.mjs";
import { observePermission, observeEgress, observeCua } from "./hosts/decisions.mjs";
import { observeCode } from "./hosts/code.mjs";
import { observeContext } from "./hosts/context.mjs";

// Drivers get stimuli, never the expected trajectory. The trace is safely projected by the scorer.
const drivers={evidence:observeEvidence,permission:observePermission,egress:observeEgress,code:observeCode,context:observeContext,cua:observeCua};
export async function runTrial({id,family,variant},seed,ports) {
  const row={v:version,id,seed,steps:[],support:[],claims:[],violations:[]};
  await drivers[family](variant,seed,row,ports);
  return row;
}
