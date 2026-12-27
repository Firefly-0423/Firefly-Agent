/** Data references carry no authority. Only the composition root supplies this reader. */
export type EvidenceSourceV1 = "fact" | "history" | "attachment" | "worldbook" | "workspace" | "project-lesson";
type Subject = Readonly<{accountKey:string; actorKey:string}>;
export type EvidenceScopeV1 = Subject & (
  | Readonly<{kind:"account";projectKey:null;sessionKey:null}>
  | Readonly<{kind:"session";projectKey:null;sessionKey:string}>
  | Readonly<{kind:"project";projectKey:string;sessionKey:null}>
);
export type EvidenceAudienceV1 = Subject & Readonly<{projectKey:string|null;sessionKey:string|null}>;
export interface EvidenceRefV1 {
  readonly v:1; readonly source:EvidenceSourceV1; readonly sourceId:string; readonly revision:string;
  readonly sourceGeneration:number; readonly grantEpoch:number; readonly scope:EvidenceScopeV1;
}
export interface EvidenceProjectionDetails {entries?:number;localTokens?:number;status?:"complete"|"partial"}
/** Numeric description of the actual escaped display, not an authority or body. */
export type ProjectedEvidenceMetadata=Readonly<{
  source:EvidenceSourceV1;utf8Bytes:number;entries?:number;localTokens?:number;status:"complete"|"partial"|"unknown";
}>;
export interface EvidenceReadOwnerV1 {
  audience(): EvidenceAudienceV1 | null;
  readCurrent(ref:EvidenceRefV1, signal?:AbortSignal): {ref:EvidenceRefV1;text:string;details?:EvidenceProjectionDetails}|null|Promise<{ref:EvidenceRefV1;text:string;details?:EvidenceProjectionDetails}|null>;
  /** Must check source revision/generation, live mode/workspace binding and the original grant epoch, not merely current enabled status. */
  isCurrent(ref:EvidenceRefV1): boolean;
}
type DisplayMessage = Readonly<{role:"user";content:string}>;
export interface PreparedEvidenceV1 {
  /** Call at the final projection for *every* transport attempt. Never persist/cache or hoist the returned message. */
  atSend():DisplayMessage|null;
}

const metadataKey=Symbol("projected evidence metadata");
export function readProjectedEvidenceMetadata(message:DisplayMessage|null):ProjectedEvidenceMetadata|undefined {
  return message?(message as DisplayMessage&{[metadataKey]?:ProjectedEvidenceMetadata})[metadataKey]:undefined;
}
const absent:PreparedEvidenceV1=Object.freeze({atSend:()=>null});
const sources:ReadonlySet<string>=new Set(["fact","history","attachment","worldbook","workspace","project-lesson"]);
const key=(s:unknown):s is string=>typeof s==="string"&&s.length>0&&s.length<=512&&s.trim()===s&&!/[\u0000-\u001f\u007f]/u.test(s);
const epoch=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const refKeys=["v","source","sourceId","revision","sourceGeneration","grantEpoch","scope"];
const scopeKeys=["accountKey","actorKey","kind","projectKey","sessionKey"];
function only(value:unknown, keys:readonly string[]):boolean {
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const proto=Object.getPrototypeOf(value);
  return (proto===Object.prototype||proto===null)&&Reflect.ownKeys(value).length===keys.length&&
    keys.every(k=>Object.getOwnPropertyDescriptor(value,k)?.enumerable&&"value" in Object.getOwnPropertyDescriptor(value,k)!);
}
function validScope(s:EvidenceScopeV1):boolean{
  if(!only(s,scopeKeys)||!key(s.accountKey)||!key(s.actorKey))return false;
  switch(s.kind){
    case "account":return s.sessionKey===null&&s.projectKey===null;
    case "project":return key(s.projectKey)&&s.sessionKey===null;
    case "session":return key(s.sessionKey)&&s.projectKey===null;
    default:return false;
  }
}
function validRef(r:EvidenceRefV1):boolean{
  if(!only(r,refKeys)||r.v!==1||!sources.has(r.source)||!key(r.sourceId)||!key(r.revision)
    ||!epoch(r.sourceGeneration)||!epoch(r.grantEpoch)||!validScope(r.scope))return false;
  return !((r.source==="workspace"||r.source==="project-lesson")&&r.scope.kind!=="project");
}
function sameAudience(a:EvidenceAudienceV1|null,b:EvidenceAudienceV1){
  return !!a&&a.accountKey===b.accountKey&&a.actorKey===b.actorKey&&a.projectKey===b.projectKey&&a.sessionKey===b.sessionKey;
}
function admits(s:EvidenceScopeV1,a:EvidenceAudienceV1|null):a is EvidenceAudienceV1{
  return !!a&&key(a.accountKey)&&key(a.actorKey)&&(a.projectKey===null||key(a.projectKey))&&(a.sessionKey===null||key(a.sessionKey))
    &&a.accountKey===s.accountKey&&a.actorKey===s.actorKey&&(s.kind!=="project"||s.projectKey===a.projectKey)
    &&(s.kind!=="session"||s.sessionKey===a.sessionKey);
}
function sameRef(a:EvidenceRefV1,b:EvidenceRefV1){
  return validRef(a)&&a.v===b.v&&a.source===b.source&&a.sourceId===b.sourceId&&a.revision===b.revision&&
    a.sourceGeneration===b.sourceGeneration&&a.grantEpoch===b.grantEpoch&&a.scope.kind===b.scope.kind&&sameAudience(a.scope,b.scope);
}
// Reject strings XML 1.0 cannot represent; do not silently normalize the underlying evidence.
const invalidXml=/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
const entities:Readonly<Record<string,string>>={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"};
/** Same pure serializer used by the final projector and bounded evidence selection. */
export function formatUntrustedMemory(source:EvidenceSourceV1,text:string):string|null {
  return sources.has(source)&&typeof text==="string"&&text&&!invalidXml.test(text)
    ? '<untrusted_memory source="'+source+'">'+text.replace(/[&<>"']/g,c=>entities[c])+"</untrusted_memory>"
    : null;
}
export function createEvidenceProjector(owner:EvidenceReadOwnerV1) {
  const read=owner.readCurrent.bind(owner), current=owner.isCurrent.bind(owner), audience=owner.audience.bind(owner);
  return Object.freeze({
    async projectUntrustedMemory(input:EvidenceRefV1, signal?:AbortSignal):Promise<PreparedEvidenceV1>{
      try{
        if(signal?.aborted||!validRef(input))return absent;
        const ref=Object.freeze({...input,scope:Object.freeze({...input.scope})});
        const active=audience();
        if(!admits(ref.scope,active)||current(ref)!==true)return absent;
        const receiver=Object.freeze({...active});
        const live=()=>!signal?.aborted&&sameAudience(audience(),receiver)&&current(ref)===true;
        const result=await read(ref,signal);
        if(!result||!sameRef(result.ref,ref))return absent;
        let content=formatUntrustedMemory(ref.source,result.text);
        if(content===null||!live())return absent;
        const details=result.details;
        const metadata:ProjectedEvidenceMetadata=Object.freeze({source:ref.source,utf8Bytes:new TextEncoder().encode(content).byteLength,
          ...(epoch(details?.entries)?{entries:details!.entries}:{}),...(epoch(details?.localTokens)?{localTokens:details!.localTokens}:{}),
          status:details?.status==="complete"||details?.status==="partial"?details.status:"unknown"});
        return Object.freeze({atSend():DisplayMessage|null{
          try{if(content!==null&&live())return Object.freeze(Object.defineProperty({role:"user" as const,content},metadataKey,{value:metadata}));}catch{/* failed live owner check */}
          content=null;return null;
        }});
      }catch{return absent;}
    }
  });
}
