import {createHash,randomUUID} from "node:crypto";
import type {TaskWriteEvidence} from "../../../shared/agent-execution-evidence";
import {commandDeclarationHash,type CodeCommandMark,type NewCodeCommandCommit} from "../../conversation/transcript/observed-command-commit";
import type {VerificationProcessObservation} from "../tools/verification-runner";
import {currentWriteWatermark,projectObservedCodeStatus,settleObservedMutation,startObservedMutation,type Admitted,type Attempt,type CheckScope,type ObservedCodeStatus,type Receipt} from "./observed-code-status";

type CheckKind=Attempt["kind"];
type Kind="typecheck"|"test";
type Effect="read_only"|"idempotent_mutation"|"non_idempotent_side_effect";
type Call={id:string;name:string;arguments:string};
type Token={a:Attempt;raw:string;check?:()=>boolean;terminal?:VerificationProcessObservation;actual?:string;started?:boolean};
const unknown=():ObservedCodeStatus=>({work:"unknown",verification:"unavailable"});
const readTools=new Set(["read_file","list_dir","search_text","search_code","ast_grep_search","read_tool_result","load_artifact","update_todo","ask_user"]);
const isCheck=(v:string):v is CheckKind=>["typecheck","test","lint","build"].includes(v);
const hash=(v:unknown)=>typeof v==="string" && /^[0-9a-f]{64}$/.test(v);
function classify(rows:readonly TaskWriteEvidence[],call:string,run:string) {
  let changed=false,ambiguous=false,denied=false,noOp=false,partial=false;
  for(const x of rows) {
    if(x.toolCallId!==call||x.childRunId!==run||x.agentId!=="main"||!x.eventIds.length){ambiguous=true;continue}
    if(x.state==="partially_applied"){partial=true;ambiguous=true;continue}
    if(x.state==="not_applied"){denied=true;continue}
    if(x.state!=="applied"||!x.before||!x.after){ambiguous=true;continue}
    const proof=(v:typeof x.before)=>hash(v.sha256)?v.sha256:v.version==="absent"?"absent":undefined;
    const a=proof(x.before),b=proof(x.after);
    if(!a||!b){ambiguous=true;continue}
    if(a!==b)changed=true;else noOp=true;
  }
  const outcome=partial||changed&&(ambiguous||denied)?"partially_applied":ambiguous?"unknown":changed?"applied":denied?"not_applied":noOp?"no_op":"unknown";
  return {outcome,ambiguous} as const;
}

export function createObservedCodeOwner(scope:Readonly<CheckScope>,authority:{live:()=>boolean;visible:()=>boolean}) {
  let frame:Pick<Admitted,"writeGeneration"|"work">={writeGeneration:0,work:{tracked:true,attempted:false,applied:false,partial:false,unknown:false,rejected:false,pendingMutations:new Set()}};
  const attempts:Admitted["attempts"]={},receipts:Admitted["receipts"]={};
  const seenWrites=new Set<string>(), writes=new Map<string,number>(), declarations=new Map<string,Token>(), witnesses=new Map<CheckKind,NewCodeCommandCommit>();
  const scopeHash=createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  let serial=0,frozen:ObservedCodeStatus|undefined;
  function started(id:string,name:string,effect:Effect) {
    frozen=undefined;
    // A verified supported command is a command fact, not a workspace-read or file-version certificate.
    if(name==="run_verification" || effect==="read_only" && readTools.has(name))return;
    if(seenWrites.has(id)||seenWrites.size>=128){frame.work={...frame.work,tracked:false};return}
    seenWrites.add(id);
    frame=startObservedMutation(frame);writes.set(id,frame.writeGeneration);
  }
  function settleWrite(id:string,status:"committed"|"unknown"|"not_executed",rows:readonly TaskWriteEvidence[]) {
    const n=writes.get(id);if(n===undefined)return;
    writes.delete(id);frozen=undefined;
    const {outcome,ambiguous}=classify(rows,id,scope.run);
    const inconsistent=status==="not_executed" && (outcome==="applied" || outcome==="partially_applied");
    const unresolved=status==="unknown" || ambiguous || inconsistent;
    const result=unresolved && (outcome==="applied" || outcome==="partially_applied") ? "partially_applied"
      : status==="unknown" ? "unknown" : status==="not_executed"&&!rows.length ? "not_applied" : outcome;
    frame=settleObservedMutation(frame,n,result);
    // Keep known partial work *and* the still-unsettled write. A public summary must not erase the latter's watermark.
    if(unresolved)frame={...frame,work:{...frame.work,unknown:true}};
  }
  function retireChecks(){for(const a of Object.values(attempts))if(a)a.state="missing"}
  function declare(assistant:string,calls:readonly Call[]) {
    if(calls.length)frozen=undefined;
    for(const c of calls){
      if(c.name!=="run_verification")continue;
      if(declarations.size>=128 || declarations.has(c.id)){retireChecks();frame.work={...frame.work,tracked:false};continue}
      let kind:unknown;try{if(c.arguments.length<=32768)kind=JSON.parse(c.arguments)?.verificationType?.trim()}catch{/* no usable check kind */}
      if(typeof kind!=="string" || !isCheck(kind)){retireChecks();frame.work={...frame.work,unknown:true};continue}
      const a:Attempt={kind,scope,assistant,call:c.id,attempt:++serial,expectedReceipt:randomUUID(),recipe:"",writeGeneration:null,state:"pending"};
      attempts[kind]=a;declarations.set(c.id,{a,raw:commandDeclarationHash(c.arguments)});
    }
  }
  function begin(call:string,kind:Kind,check:()=>boolean){
    const record=declarations.get(call);
    if(!record || record.a.kind!==kind || record.a!==attempts[kind] || !authority.live())return;
    const prior=record.a;
    // A retry is a new actual attempt, even if the provider reused the declared tool call.
    const a=record.check ? {...prior,attempt:++serial,expectedReceipt:randomUUID(),recipe:"",writeGeneration:null,state:"pending" as const}:prior;
    attempts[kind]=a;
    const next:Token={a,raw:record.raw,check};declarations.set(call,next);
    const beforeStart=currentWriteWatermark(frame);
    return (event:VerificationProcessObservation,actual:string)=>{
      if(declarations.get(call)!==next || attempts[kind]!==a || !hash(actual) || !check() || next.terminal)return;
      a.recipe=actual;next.actual=actual;
      if(event.type==="started"){
        if(next.started){a.state="missing";return}
        next.started=true;
        const now=currentWriteWatermark(frame);a.writeGeneration=beforeStart===now?now:null;return;
      }
      if(event.type==="failed_to_start"){a.writeGeneration=beforeStart}
      if(currentWriteWatermark(frame)!==a.writeGeneration)a.writeGeneration=null;
      next.terminal=event;
    };
  }
  function mark(call:string,assistant:string,seq:number|undefined):CodeCommandMark|undefined {
    const token=declarations.get(call);if(!token || !seq || token.a!==attempts[token.a.kind])return;
    const {a,terminal:t}=token;
    if(!t || t.type==="unconfirmed" || t.type==="started" || !token.check?.() || !authority.live() || a.assistant!==assistant || !token.actual)return;
    if(t.type==="closed"&&!token.started)return;
    return {v:1,id:a.expectedReceipt,kind:a.kind,attempt:a.attempt,scope:scopeHash,recipe:token.actual,declaration:token.raw,assistantSeq:seq,
      writeGeneration:a.writeGeneration,executed:t.type==="closed",exitCode:t.type==="closed"?t.exitCode:null,signalExit:t.type==="closed"&&t.signalExit,
      cancelled:t.type==="closed"&&t.cancelled,timedOut:t.type==="closed"&&t.timedOut,spawnFailed:t.type==="failed_to_start"};
  }
  function confirmed(call:string,m:CodeCommandMark,w:NewCodeCommandCommit|undefined){
    const token=declarations.get(call);if(!token||!w||!token.check?.()||!w.current()||!authority.live()||token.a!==attempts[m.kind]||token.a.expectedReceipt!==m.id)return;
    const a=token.a;a.state="settled";
    receipts[a.kind]={...a,receipt:m.id,storedSequence:w.sequence,realSinkReadback:true,paired:true,checkpointed:true,deduplicated:false,
      executed:m.executed,exitCode:m.exitCode,signalExit:m.signalExit,cancelled:m.cancelled,timedOut:m.timedOut,spawnFailed:m.spawnFailed} satisfies Receipt;
    witnesses.set(a.kind,w);
  }
  function freeze():ObservedCodeStatus {
    if(!authority.live())return frozen=unknown();
    for(const [kind,w] of witnesses)if(!w.current() || !declarations.get(attempts[kind]?.call??"")?.check?.())delete receipts[kind];
    return frozen=projectObservedCodeStatus({admission:"foreground_main_code",scope,current:scope,live:true,settled:true,recovered:false,...frame,attempts,receipts})??unknown();
  }
  function publish():ObservedCodeStatus {
    if(!authority.visible()||!frozen)return unknown();
    const value=structuredClone(frozen);
    if(value.verification!=="unavailable")for(const [k,w] of witnesses)if(!w.current()&&value.verification[k])value.verification[k]="stale_or_unconfirmed";
    return value;
  }
  return {started,settleWrite,declare,begin,mark,confirmed,freeze,publish,
    lose(){frame.work={...frame.work,tracked:false};frozen=undefined},
    unsupported(call:string){const t=declarations.get(call);if(t && !t.check){t.a.state="missing";frame.work={...frame.work,unknown:true}}}};
}
