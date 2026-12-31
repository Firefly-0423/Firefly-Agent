import {extractPreference} from "../core/extractor";
import {eligibleNaturalSource} from "./natural-event-intake";
import {automaticNaturalProposal} from "./natural-automation";
import type {NaturalProposal} from "./natural-protocol";

/** A workspace is not a source of arbitrary global preferences. Only independently
 * recognizable whole first-person personal statements may cross into this queue. */
export function workspacePersonalAttribute(text:string):"language"|"response-style"|"address"|null {
 if(!eligibleNaturalSource(text))return null;
 const parsed=extractPreference(text);
 if(parsed.kind==="direct"&&["language","response-style","address"].includes(parsed.attribute))
  return parsed.attribute as "language"|"response-style"|"address";
 for(const [attribute,value] of [["language","en"],["language","zh"],["response-style","concise"],["response-style","detailed"]] as const){
  const proposal:NaturalProposal={attribute,value,polarity:"positive",quote:text,span:{start:0,end:text.length}};
  if(automaticNaturalProposal(text,[proposal]))return attribute;
 }
 return null;
}
export function workspacePersonalProposals(text:string,proposals:NaturalProposal[]):NaturalProposal[]{
 const category=workspacePersonalAttribute(text);
 return category===null?[]:proposals.filter(p=>p.attribute===category&&p.quote===text&&p.span.start===0&&p.span.end===text.length);
}
