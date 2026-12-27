import {maskContextSecrets} from "../../memory/core/source-secret-screen";
import {createEvidenceProjector,type PreparedEvidenceV1} from "../../../shared/evidence/untrusted-memory";
import type {ConversationMode,PendingChatAttachment} from "../../../shared/chat-types";
import type {PrepareRunEvidence} from "../memory-runtime/run-evidence-source";
import {createMainRunDocumentProjection,readMainAttachmentGrant,type MainAttachmentGrant} from "../../memory/context/main-attachment-projection";
import {captureProtectedRootObservation} from "../tools/protected-file-targets";
import {retrievalFileVersion} from "./retrieval-file-version";
import {createHash} from "node:crypto";
export function attachmentRunEvidence(grant:MainAttachmentGrant,mode:ConversationMode,liveMode:()=>ConversationMode|undefined,materialize?: (d:PendingChatAttachment,q:string)=>Promise<string>):PrepareRunEvidence{
 const initial=readMainAttachmentGrant(grant);
 const version=(d:PendingChatAttachment)=>{const f=retrievalFileVersion(d.filePath),scope=d.readScope?retrievalFileVersion(d.readScope.path):f;return f&&scope?f+"|"+scope:null;};
 // Work/Code disclose only the user's selected locator here. The tool that actually
 // opens the file enforces identity, original content and the selected line limit.
 const policy=captureProtectedRootObservation();
 const chatProjection=mode==="chat"?createMainRunDocumentProjection(grant):undefined;
 const pins=initial.attachments.map(d=>d.kind==="document"?version(d):null);
 return async(target,signal)=>{
  target.assertCurrent();if(target.sessionId!==initial.sessionId||liveMode()!==mode)return [];
  const output:PreparedEvidenceV1[]=[];
  for(const [i,d] of initial.attachments.entries()){
   if(d.kind!=="document")continue;
   const v=pins[i],owner=()=>{target.assertCurrent();return !signal.aborted&&!target.runSignal?.aborted&&liveMode()===mode&&readMainAttachmentGrant(grant)===initial&&!!v&&policy()==="allowed";};
   if(!owner())throw Error("MEMORY_ATTACHMENT_DENIED");
   const scope={kind:"session" as const,accountKey:target.accountKey,actorKey:target.actorKey,sessionKey:target.sessionId,projectKey:null};
   const ref={v:1 as const,source:"attachment" as const,sourceId:createHash("sha256").update(initial.userTurnId+":"+i).digest("hex"),revision:createHash("sha256").update(v!).digest("hex"),sourceGeneration:initial.userRevision,grantEpoch:target.grantEpoch,scope};
   let route:"MEMORY_ATTACHMENT_DENIED"|"MEMORY_ATTACHMENT_NEEDS_WORK_MODE"|"MEMORY_ATTACHMENT_DOCUMENT_UNAVAILABLE"="MEMORY_ATTACHMENT_DOCUMENT_UNAVAILABLE";
   const projector=createEvidenceProjector({audience:()=>({...scope,projectKey:target.projectKey}),isCurrent:owner,async readCurrent(){
     if(!owner())return null;
     let text:string|undefined;
     if(mode==="chat"){
       try{text=await chatProjection!(i,target.runSignal??signal,async()=>{
         if(!owner()||version(d)!==v||d.readScope||!materialize)throw Error("MEMORY_ATTACHMENT_DENIED");
         const observed=await materialize(d,initial.userText);
         if(!owner()||version(d)!==v)throw Error("MEMORY_ATTACHMENT_DENIED");
         return observed;
       });}
       catch(error){if(error instanceof Error&&(error.message==="MEMORY_ATTACHMENT_NEEDS_WORK_MODE"||error.message==="MEMORY_ATTACHMENT_DENIED"))route=error.message;return null;}
     }else text=JSON.stringify({name:d.name,path:d.readScope?.path??d.filePath,...(d.readScope?{requiredEndLine:d.readScope.endLine,totalLines:d.readScope.totalLines,partialAccepted:d.readScope.partialAccepted}:{})});
     return typeof text==="string"&&text&&owner()?{ref,text:maskContextSecrets(text)}:null;
   }});
   const prepared=await projector.projectUntrustedMemory(ref,signal);if(!prepared.atSend())throw Error(owner()?route:"MEMORY_ATTACHMENT_DENIED");output.push(prepared);
  }return output;
 };
}
