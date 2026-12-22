/** Pure, display-only projection of trusted host observations. NOT a verification authority,
 * terminal result, approval or tool-facing DTO. No effect, runner, persistence or UI wiring here. */
const excluded = ["chat","work","scheduler","worker","pilot","plugin","channel","strict_auto","desktop_operator"] as const;
const kinds = ["typecheck","test","lint","build"] as const;
type Kind = typeof kinds[number];
export type CheckScope = {account:string;actor:string;session:string;run:string;rootKey:string;binding:string;grant:string};
const scopeKeys = ["account","actor","session","run","rootKey","binding","grant"] as const satisfies readonly (keyof CheckScope)[];
export interface Attempt {
  kind:Kind;scope:Readonly<CheckScope>;assistant:string;call:string;attempt:number;recipe:string;
  expectedReceipt:string;writeGeneration:number;state:"pending"|"settled"|"missing"|"denied";
}
export interface Receipt {
  kind:Kind;scope:Readonly<CheckScope>;assistant:string;call:string;attempt:number;recipe:string;writeGeneration:number;
  receipt:string;storedSequence:number;realSinkReadback:boolean;paired:boolean;checkpointed:boolean;executed:boolean;deduplicated:boolean;
  exitCode:number|null;timedOut:boolean;cancelled:boolean;signalExit:boolean;spawnFailed:boolean;
}
export interface Admitted {
  admission:"foreground_main_code";scope:Readonly<CheckScope>;current:Readonly<CheckScope>|null;live:boolean;recovered:boolean;settled:boolean;
  writeGeneration:number;
  work:{tracked:boolean;attempted:boolean;applied:boolean;partial:boolean;unknown:boolean;rejected:boolean};
  attempts:Partial<Record<Kind,Attempt>>;receipts:Partial<Record<Kind,Receipt>>;
}
export type Input = Admitted | {admission:"excluded";origin:typeof excluded[number]} | {admission:"unknown"};
type Work = "analysis"|"no_confirmed_change"|"changed"|"partial"|"unknown";
type Check = "exited_zero"|"failed"|"timed_out"|"cancelled"|"failed_to_start"|"stale_or_unconfirmed";
export interface ObservedCodeStatus { work:Work; verification:"unavailable"|Partial<Record<Kind, Check>>; }
const unavailable = ():ObservedCodeStatus => ({work:"unknown",verification:"unavailable"});
const text = (v:unknown) => typeof v==="string" && v.length>0 && v.trim()===v;
const seq = (n:number) => Number.isSafeInteger(n) && n>=0;
function same(a:Readonly<CheckScope>,b:Readonly<CheckScope>|null):boolean {
  return !!a && !!b && scopeKeys.every(k=>text(a[k]) && a[k]===b[k]);
}
function workFact(s:Admitted):Work {
  const w=s.work;
  if(w.partial || (w.applied && (!w.tracked || w.rejected || w.unknown))) return "partial";
  if(w.unknown || !w.tracked) return "unknown";
  if(w.applied) return "changed";
  return w.attempted || w.rejected || kinds.some(k=>s.attempts[k] || s.receipts[k]) ? "no_confirmed_change" : "analysis";
}
function checkFact(s:Admitted,kind:Kind):Check {
  const a=s.attempts[kind],r=s.receipts[kind],uncertain="stale_or_unconfirmed";
  if(!a || !r || a.state!=="settled" || !s.work.tracked || s.work.unknown || a.kind!==kind || r.kind!==kind) return uncertain;
  if(!same(s.scope,a.scope) || !same(s.scope,r.scope) || !text(a.call) || a.call!==r.call
    || !text(a.assistant) || a.assistant!==r.assistant || !text(a.recipe) || a.recipe!==r.recipe
    || !seq(a.attempt) || a.attempt!==r.attempt || !seq(s.writeGeneration) || a.writeGeneration!==s.writeGeneration
    || r.writeGeneration!==s.writeGeneration || !text(a.expectedReceipt) || r.receipt!==a.expectedReceipt
    || !seq(r.storedSequence) || r.storedSequence===0 || r.realSinkReadback!==true
    || r.paired!==true || r.checkpointed!==true || r.deduplicated!==false) return uncertain;
  // A concrete issued call or receipt cannot be attributed to two different commands.
  if(kinds.some(k=>k!==kind && (s.receipts[k]?.receipt===r.receipt || s.attempts[k]?.call===a.call))) return uncertain;
  if(r.spawnFailed) return r.executed===false && r.exitCode===null ? "failed_to_start" : uncertain;
  if(r.executed!==true) return uncertain;
  if(r.timedOut===true) return "timed_out";
  if(r.cancelled===true) return "cancelled";
  if(r.signalExit===true) return "failed";
  if(r.spawnFailed!==false || r.timedOut!==false || r.cancelled!==false || r.signalExit!==false || r.exitCode===null || !seq(r.exitCode)) return uncertain;
  return r.exitCode===0 ? "exited_zero" : "failed";
}
export function projectObservedCodeStatus(s:Input):ObservedCodeStatus|undefined {
  if(s.admission==="excluded") return excluded.includes(s.origin) ? undefined : unavailable();
  if(s.admission!=="foreground_main_code" || s.live!==true || s.recovered!==false || s.settled!==true
    || !same(s.scope,s.current) || !s.work || !s.attempts || !s.receipts) return unavailable();
  const verification:Partial<Record<Kind,Check>>={};
  for(const k of kinds) if(s.attempts[k] || s.receipts[k]) verification[k]=checkFact(s,k);
  return {work:workFact(s),verification};
}
/** An upper bound, never a grant: finishing the run still releases the existing EXECUTING approval.
 * Neither a changed workspace nor a command exit can supply independent proof of plan completion. */
export function canPublishCodePlanSuccess(s:ObservedCodeStatus, independentlyEstablished=false):boolean {
  return independentlyEstablished===true && s.verification!=="unavailable" && (s.work==="analysis" || s.work==="changed");
}
