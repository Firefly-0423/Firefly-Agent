/** Presentation only. This record describes the original turn, never authorizes a command or confirms file versions. */
const workNames = ["analysis", "no_confirmed_change", "changed", "partial", "unknown"] as const;
export const codeCheckKinds = ["typecheck", "test", "lint", "build"] as const;
const checkNames = ["exited_zero", "failed", "timed_out", "cancelled", "failed_to_start", "stale_or_unconfirmed"] as const;
export interface CodeTurnStatus {
  work: typeof workNames[number];
  verification: "unavailable" | Partial<Record<typeof codeCheckKinds[number], typeof checkNames[number]>>;
}
interface Target { sessionId:string; runId:string; assistantTurnId:string }
export interface CodeTurnPacket extends Target {observation:CodeTurnStatus}
const own = (v:unknown):v is Record<string,unknown> => !!v && typeof v==="object" && !Array.isArray(v);
const member = <T extends string>(set: readonly T[], v:unknown):v is T => typeof v==="string" && set.includes(v as T);
export const unavailableCodeStatus = ():CodeTurnStatus => ({work:"unknown",verification:"unavailable"});
export function decodeCodeStatus(v:unknown):CodeTurnStatus|undefined {
  if(!own(v)||Object.keys(v).length!==2||!member(workNames,v.work)) return;
  if(v.verification==="unavailable")return {work:v.work,verification:"unavailable"};
  if(!own(v.verification))return;
  const checks:Exclude<CodeTurnStatus["verification"],string>={};
  for(const [k,value] of Object.entries(v.verification)) {
    if(!member(codeCheckKinds,k)||!member(checkNames,value))return;
    checks[k]=value;
  }
  return {work:v.work,verification:checks};
}
export function scopedCodeStatus(value:unknown,target:Target,mainOwned:boolean) {
  if(!mainOwned || !own(value) || value.runId!==target.runId || value.sessionId!==target.sessionId
    || value.assistantTurnId!==target.assistantTurnId || !target.runId || !target.sessionId || !target.assistantTurnId)return;
  return decodeCodeStatus(value.observation);
}
/** Old snapshots never publish command checks as current (even if their original process exited zero). */
export function pastCodeStatus(value:unknown):CodeTurnStatus|undefined {
  const status=decodeCodeStatus(value);return status && {work:status.work,verification:"unavailable"};
}
export const holdCodeCandidate=(v:CodeTurnStatus|undefined)=>v?.work==="unknown"||v?.work==="partial";
