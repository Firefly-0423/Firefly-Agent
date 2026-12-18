import type {createMainContext} from "./main-context";
import type { ChatMessage } from "../../model/providers/types";
import type { PreparedModelCallInput } from "../../model/providers/prepared-model-call";
import { assertContextSecretFree, maskContextSecrets } from "../core/source-secret-screen";
import {isOllamaContextLimitCode} from "../../../shared/run-failure";
import {ContextError,contextFail,type SummaryReceipt} from "../../model/context/context-contracts";

export interface RuntimeSummaryProjection {
  readonly maxRequests:number;
  readonly run:(history: ChatMessage[], signal: AbortSignal | undefined,
    guardSend: NonNullable<PreparedModelCallInput["guardSend"]>) => Promise<ChatMessage[]>;
}

interface ProjectionOptions extends RuntimeSummaryProjection {
  readonly authorize: <T>(operation: () => Promise<T> | T) => Promise<T>;
  readonly assertCurrent: () => void;
  readonly automatic?: { checkpoint?: { prefix: number; message: ChatMessage }; allTurns: readonly object[]; beforeTokens: number; softTrigger: number; onAttempt(): void };
}

/**
 * Select complete historical turns under the Main-owned S budget. Only an explicitly bound
 * Main model option adds a separate, transient projection; the evidence store still saves only canonical refs.
 * The host excludes active/protected recent turns and invokes this only inside its active
 * model-call capture, where prepareS and the model counter are authorized. Keep existing
 * tokens and summary IDs unchanged when the receipt reports no benefit.
 */
export type RuntimeSummaryResult = SummaryReceipt
 | {status:"not-needed"|"not-attempted";summaryId:null;counting?:NonNullable<SummaryReceipt["counting"]>}
 | {status:"failed";summaryId:null;beforeTokens:number;afterTokens:number}
 | {status:"no-benefit";summaryId:null;beforeTokens:number;afterTokens:number;counting?:never}
 | {status:"projected";summaryId:null;modelProjection:{id:string;token:object;messages:ChatMessage[]};beforeTokens?:number;afterTokens?:number;counting?:NonNullable<SummaryReceipt["counting"]>};

export async function prepareRuntimeSummary(
 context:ReturnType<typeof createMainContext>,actor:object,
 input:{sessionId:string;transcriptTokens:object[];summaryIds:string[];leaseMs:number},signal?:AbortSignal,
 projection?: ProjectionOptions,
):Promise<RuntimeSummaryResult>{
 if(signal?.aborted)contextFail("MEMORY_CONTEXT_CANCELLED");
 const lease=await context.prepareSummary(actor,projection ? {...input, summaryIds:[], leaseMs:240_000} : input,signal);
 if(projection){
  const automatic=projection.automatic;
  const admission=automatic?undefined:await context.measureSummaryInput(actor,lease,signal);
  const counting=admission?.counting;
  if(admission&&!admission.required)return {status:"not-needed",summaryId:null,counting};
  // Internal work, tool arguments/results, attachments, raw provider blocks, memory records and
  // source metadata are never sent as part of a sidecar. Only authorized visible chat text.
  const source=await context.readSummaryInput(actor,lease,signal);
  // Keep the lease over the full prefix, but send only the authorized checkpoint and its tail.
  const checkpoint = automatic?.checkpoint;
  const messages=maskContextSecrets([...(checkpoint ? [checkpoint.message] : []), ...source.slice(checkpoint?.prefix ?? 0).flatMap(unit=>unit.messages.flatMap(message=>{
   if((message.role!=="user"&&message.role!=="assistant")||message.visibility==="internal"||message.internal!==undefined||!message.text.trim())return [];
   return [{role:message.role,content:message.text} satisfies ChatMessage];
  }))]);
  if(messages.length){
   let sent=0, pending=false;
   const guard: NonNullable<PreparedModelCallInput["guardSend"]> = async (send, attempt)=>{
    const claim=await projection.authorize(async()=>{
     if(pending||sent>=projection.maxRequests||attempt!==0)contextFail("MEMORY_CONTEXT_SUMMARY_EGRESS_REUSED");
     projection.assertCurrent();
     await context.assertSummaryLease(actor,lease,signal);
     if(signal?.aborted)contextFail("MEMORY_CONTEXT_CANCELLED");
     projection.assertCurrent();
     pending=true; sent++;
     if(sent===1)automatic?.onAttempt();
     return {answer:send()};
    });
    try { return await claim.answer; } finally { pending=false; }
   };
   try{
    const messagesForModel=await projection.run(messages,signal,guard);
    if(!sent||pending||!Array.isArray(messagesForModel)||messagesForModel.length!==1)contextFail("MEMORY_CONTEXT_SUMMARY_EGRESS_INVALID");
    projection.assertCurrent();
    assertContextSecretFree(messagesForModel);
    const afterTokens=automatic?await context.measureSummaryProjection(actor,lease,automatic.allTurns,messagesForModel,signal):undefined;
    if(automatic&&afterTokens!==undefined&&(afterTokens>=automatic.beforeTokens||
      (afterTokens>=automatic.softTrigger&&automatic.beforeTokens-afterTokens<Math.max(1024,Math.floor(automatic.beforeTokens*0.05)))))
      return {status:"no-benefit",summaryId:null,beforeTokens:automatic.beforeTokens,afterTokens};
    const projected=await context.finishSummaryProjection(actor,lease,signal);
    projection.assertCurrent();
    return {status:"projected",summaryId:null,modelProjection:{...projected,messages:messagesForModel},
      ...(automatic?{beforeTokens:automatic.beforeTokens,afterTokens}:{})};
   }catch(error){
    if(signal?.aborted)contextFail("MEMORY_CONTEXT_CANCELLED");
    if(error instanceof Error&&error.message==="MEMORY_CONTEXT_TRANSCRIPT_SECRET")throw error;
    if(error instanceof ContextError&&isOllamaContextLimitCode(error.code))throw error;
    if(automatic){
     projection.assertCurrent();
     if(error instanceof ContextError && !["MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE","MEMORY_CONTEXT_SUMMARY_EGRESS_INVALID","MEMORY_CONTEXT_SUMMARY_EGRESS_REUSED"].includes(error.code))throw error;
     return sent?{status:"failed",summaryId:null,beforeTokens:automatic.beforeTokens,afterTokens:automatic.beforeTokens}
      :{status:"not-attempted",summaryId:null};
    }
    contextFail("MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE");
   }
  }
  return {status:"not-attempted",summaryId:null,counting};
 }
 const selected=await context.selectSummaryInput(actor,lease,signal);
 if(signal?.aborted)contextFail("MEMORY_CONTEXT_CANCELLED");
 if(!selected.segments)return {status:"no-benefit",summaryId:null,counting:selected.counting};
 return context.commitSummary(actor,lease,{segments:selected.segments},signal);
}
