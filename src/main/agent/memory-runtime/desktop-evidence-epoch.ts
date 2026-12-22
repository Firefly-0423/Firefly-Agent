export type DesktopEvidenceEpoch=Readonly<{kind:"new"|"resume";originRunId:string}>;
type Reader={session?(id:string):{runId:string;conversationId?:string}|null};
/** Desktop opens its Main memory owner before the loop's first checkpoint. A resume hint can only narrow. */
export function desktopEvidenceEpoch(reader:Reader|undefined,session:string,run:string,explicit?:string):DesktopEvidenceEpoch|undefined{
 if(!reader?.session||!session||!run)return;
 try{const id=explicit??run,known=reader.session(id);
   if(known)return known.runId===id&&known.conversationId===session?Object.freeze({kind:"resume",originRunId:id}):undefined;
   if(!explicit)return Object.freeze({kind:"new",originRunId:run});
 }catch{/* Corrupt or unavailable owner: do not enroll a new project snapshot. */}
}
