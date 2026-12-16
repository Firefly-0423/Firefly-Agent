import type {createMainContext} from "./main-context";
import type { ChatMessage } from "../../model/providers/types";
import type { PreparedModelCallInput } from "../../model/providers/prepared-model-call";
import { assertContextSecretFree, maskContextSecrets } from "../core/source-secret-screen";
import {contextFail,type SummaryReceipt} from "../../model/context/context-contracts";

export type RuntimeSummaryProjection = (history: ChatMessage[], signal: AbortSignal | undefined,
  guardSend: NonNullable<PreparedModelCallInput["guardSend"]>) => Promise<ChatMessage[]>;

interface ProjectionOptions {
  readonly run: RuntimeSummaryProjection;
  readonly authorize: <T>(operation: () => Promise<T> | T) => Promise<T>;
  readonly assertCurrent: () => void;
}

/**
 * Select complete historical turns under the Main-owned S budget. Only an explicitly bound
 * Main model option adds a separate, transient projection; the evidence store still saves only canonical refs.
 * The host excludes active/protected recent turns and invokes this only inside its active
 * model-call capture, where prepareS and the model counter are authorized. Keep existing
 * tokens and summary IDs unchanged when the receipt reports no benefit.
 */
export async function prepareRuntimeSummary(
 context:ReturnType<typeof createMainContext>,actor:object,
 input:{sessionId:string;transcriptTokens:object[];summaryIds:string[];leaseMs:number},signal?:AbortSignal,
 projection?: ProjectionOptions,
):Promise<SummaryReceipt & { modelProjection?: ChatMessage[] }>{
 if(signal?.aborted)contextFail("MEMORY_CONTEXT_CANCELLED");
 const lease=await context.prepareSummary(actor,input,signal);
 // Read only authorized, complete canonical turns. Selection never creates new text or roles.
 await context.readSummaryInput(actor,lease,signal);
 const selected=await context.selectSummaryInput(actor,lease,signal);
 if(signal?.aborted)contextFail("MEMORY_CONTEXT_CANCELLED");
 if(!selected.segments)return {status:"no-benefit",summaryId:null,counting:selected.counting};
 let modelProjection: ChatMessage[] | undefined;
 if(projection){
  // Internal work, tool arguments/results, attachments, raw provider blocks, memory records and
  // source metadata are never sent as part of a sidecar. Only authorized visible chat text.
  const source=await context.readSummaryInput(actor,lease,signal);
  const messages=maskContextSecrets(source.flatMap(unit=>unit.messages.flatMap(message=>{
   if((message.role!=="user"&&message.role!=="assistant")||message.visibility==="internal"||!message.text.trim())return [];
   return [{role:message.role,content:message.text} satisfies ChatMessage];
  })));
  if(messages.length){
   let sent=false;
   const guard: NonNullable<PreparedModelCallInput["guardSend"]> = async (send, attempt)=>{
    const claim=await projection.authorize(async()=>{
     if(sent||attempt!==0)contextFail("MEMORY_CONTEXT_SUMMARY_EGRESS_REUSED");
     projection.assertCurrent();
     await context.readSummaryInput(actor,lease,signal);
     if(signal?.aborted)contextFail("MEMORY_CONTEXT_CANCELLED");
     projection.assertCurrent();
     sent=true;
     return {answer:send()};
    });
    return claim.answer;
   };
   try{
    modelProjection=await projection.run(messages,signal,guard);
    if(!sent||!Array.isArray(modelProjection)||modelProjection.length!==1)contextFail("MEMORY_CONTEXT_SUMMARY_EGRESS_INVALID");
    projection.assertCurrent();
    assertContextSecretFree(modelProjection);
   }catch(error){
    if(signal?.aborted)contextFail("MEMORY_CONTEXT_CANCELLED");
    if(error instanceof Error&&error.message==="MEMORY_CONTEXT_TRANSCRIPT_SECRET")throw error;
    contextFail("MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE");
   }
  }
 }
 const receipt=await context.commitSummary(actor,lease,{segments:selected.segments},signal);
 return receipt.status==="committed"&&modelProjection?{...receipt,modelProjection}:receipt;
}
