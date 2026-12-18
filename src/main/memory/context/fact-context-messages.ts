import { STORED_FACT_POLICY } from "../../model/context/working-context";
import type {ChatMessage} from "../../model/providers/types";
import type {ContextFact} from "../../model/context/context-contracts";

/** Only this fixed framing is trusted. Stored values never enter a system message. */
export function factContextMessages(facts:ContextFact[], includePolicy=true):ChatMessage[] {
 if(!facts.length)return [];
 return [
  ...(includePolicy ? [{role:"system" as const,content:STORED_FACT_POLICY}] : []),
  {role:"user",content:"User-stated memory with source and time metadata:\n"+JSON.stringify(facts.map(fact=>({
   factId:fact.factId,revision:fact.revision,assertion:fact.assertion,assertionKind:fact.assertionKind,
   time:fact.time,recordedAt:fact.recordedAt,acceptedAt:fact.acceptedAt,supportSourceRefs:fact.supportSourceRefs,
   ...(fact.temporalQuery?{temporalQuery:fact.temporalQuery,interpretation:"Historical validity only; partial overlap does not establish the entire queried period. This is not a current preference."}:{}),
  })))},
 ];
}
