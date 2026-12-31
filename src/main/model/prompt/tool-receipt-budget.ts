import type { ChatRequest } from "../providers/types";
import { asRecord, toolReceiptEnvelope } from "./tool-receipt-envelope";
import { countLocalTokens } from "./local-token-count";
import { createHmac, randomBytes } from "node:crypto";
const receiptProofKey = randomBytes(32);
const fail=():never=>{throw Error("E_RECEIPT_BUDGET_UNPROVABLE")};
export const RECEIPT_WIRE_LIMIT=25000;
type Part={message:number;original:string;value:string;rank:number;required:boolean;
  render:(s:string)=>string; measure:(s:string)=>number; minimum:string; envelope?:ReturnType<typeof toolReceiptEnvelope>};
const lex=(a:Part,b:Part)=>a.rank-b.rank||a.message-b.message;
const trimMarker="[tool output omitted]";
function fit(part:Part,room:number):string {
  if(part.measure(part.original)<=room) return part.original;
  if(part.required) return fail();
  if(part.envelope){
    let lo=0,hi=part.envelope.size,best=part.minimum;
    while(lo<=hi){const mid=Math.floor((lo+hi)/2),candidate=part.envelope.renderPrefix(mid);
      if(part.measure(candidate)<=room){best=candidate;lo=mid+1;}else hi=mid-1;}
    return best;
  }
  if(part.measure(part.render(trimMarker))>room)return part.minimum;
  const chars=Array.from(part.value);let low=0,high=chars.length,best=part.render(trimMarker);
  while(low<=high){const middle=Math.floor((low+high)/2), candidate=part.render(chars.slice(0,middle).join("")+trimMarker);
    if(part.measure(candidate)<=room){best=candidate;low=middle+1;}else high=middle-1;}
  return best;
}
function googleCost(s:string):number {
  let value:unknown;try{value=JSON.parse(s)}catch{}
  const obj=value&&typeof value==="object"&&!Array.isArray(value)?value:{output:s};
  return countLocalTokens(JSON.stringify(obj));
}
const retiredNames = new Set(["invoke_skill","read_skill_reference"]);
const isPage=(s:string|undefined)=>s==="read_tool_result"||s==="load_artifact";
const retiredPageNotice="[Historical output from a retired tool omitted]";
// Older hosts used the "skill" class for direct, transitive and unknown page
// provenance. Preserve the historical receipt identity and coordinates, never its
// payload. Modern unverified and positively classified ordinary pages retain the
// same budget behaviour. This is a wire view only, not a transcript rewrite.
function omitRetiredPage(owner:string,row:Record<string,unknown>):string {
  const source=owner==="read_tool_result"?asRecord(row.output)??row:row, metadata:Record<string,unknown>={};
  for(const key of ["offset","nextOffset","totalCodePoints","byteOffset","nextByteOffset","totalBytes"]){
    const value=source[key];
    if((typeof value==="number"&&Number.isSafeInteger(value)&&value>=0) || ((key==="nextByteOffset"||key==="nextOffset")&&value===null))metadata[key]=value;
  }
  if(typeof source.resultRef==="string"&&/^tool-result:\/\/v1\/[a-f0-9]{64}$/.test(source.resultRef))metadata.resultRef=source.resultRef;
  if(typeof source.artifactRef==="string"&&/^artifact:\/\/v1\/[a-f0-9]{64}$/.test(source.artifactRef))metadata.artifactRef=source.artifactRef;
  const outcome=typeof row.outcome==="string"&&["success","failure","unknown","not_executed"].includes(row.outcome)?row.outcome:"unknown";
  return JSON.stringify({tool:owner,outcome,contentTrust:"untrusted_tool_result",sourceBudgetClass:"skill",
    message:retiredPageNotice,...(owner==="read_tool_result"?{output:JSON.stringify(metadata)}:metadata)});
}
const budgetOwner=(s:string|undefined)=>retiredNames.has(s??"")||isPage(s);
type ReceiptWindowClass = "proved-empty" | "bounded" | "legacy-opaque" | "unprovable";
type WindowProof = {kind?:unknown;scope?:unknown;items?:unknown;receiptEmptyProof?:unknown};
function emptyWindowStamp(raw:WindowProof):string|undefined{
  if(raw.kind!=="responses-compaction-v1"||typeof raw.scope!=="string"||!Array.isArray(raw.items))return;
  const wire=JSON.stringify([raw.scope,raw.items]);if(Buffer.byteLength(wire)>8*1024*1024)return;
  return createHmac("sha256",receiptProofKey).update("empty-native-window-v1\n"+wire).digest("hex");
}
/** Only the successful host native-compaction owner calls this after proving its source empty. */
export function sealEmptyReceiptWindow<T extends WindowProof>(window:T):T {
  const proof=emptyWindowStamp(window);return proof?{...window,receiptEmptyProof:proof}:window;
}
export function receiptWindowClass(req:ChatRequest):ReceiptWindowClass {
  let state:ReceiptWindowClass="unprovable";
  try{projectReceiptRequest(req,undefined,s=>{state=s;});return state;}catch{return "unprovable";}
}
export function canUseOpaqueReceiptCompaction(req:ChatRequest):boolean{
  const classification=receiptWindowClass(req);
  return classification==="proved-empty" || (classification==="legacy-opaque"&&!req.tools?.some(t=>retiredNames.has(t.name)));
}
export function projectReceiptRequest(req:ChatRequest,transport?:string,classify?:(s:ReceiptWindowClass)=>void):ChatRequest {
  const parts:Part[]=[];const names=new Map<string,string>();
  const omitted = new Map<number,string>();
  const google=transport==="google-genai";let opaque=false,retiredPageCost=0;
  for(const [i,m] of req.messages.entries()){
    if(m.role==="assistant"){
      const raw=m.rawAssistant as WindowProof|undefined;
      if(raw?.kind==="responses-compaction-v1" && !(typeof raw.receiptEmptyProof==="string" && raw.receiptEmptyProof===emptyWindowStamp(raw))
        || (Array.isArray(raw)&&raw.some(b=>b?.type==="compaction")))opaque=true;
    }
    if(m.role==="assistant")for(const c of m.toolCalls??[]){
      if(names.has(c.id)&&(budgetOwner(c.name)||budgetOwner(names.get(c.id))))return fail();
      names.set(c.id,c.name);}
    const owner=m.role==="tool"?(m.name||names.get(m.toolCallId??"")):undefined;
    const isPager=isPage(owner),declared=names.get(m.toolCallId??"");
    if(m.role==="tool"&&m.toolCallId){names.delete(m.toolCallId);}
    if(m.role==="tool"&&m.name&&declared&&m.name!==declared&&(budgetOwner(m.name)||budgetOwner(declared)))return fail();
    // A pager's content may be historical or transitive. Only the store's top-level
    // classification can exempt it; never trust content/preview to self-classify.
    if (owner && retiredNames.has(owner)) { omitted.set(i,retiredPageNotice); continue; }
    const pageReceipt=isPager?asRecord(m.content):undefined;
    const pageClass=pageReceipt?.sourceBudgetClass;
    if(owner&&isPager&&pageReceipt&&pageClass==="skill"){
      const projected=omitRetiredPage(owner,pageReceipt);
      omitted.set(i,projected);retiredPageCost+=(google?googleCost:countLocalTokens)(projected);
      continue;
    }
    if(m.role==="tool"&&(!owner||(isPager&&pageClass!=="other"))){
        if(typeof m.content!=="string")return fail();
      if(Buffer.byteLength(m.content)>8*1024*1024)return fail();
      const envelope=toolReceiptEnvelope(m.content),measure=google?googleCost:countLocalTokens;
      const required=!!envelope&&asRecord(m.content)?.outcome!=="success",empty=envelope?.minimum??"";
      // The explicit zero-page notice may cost more than an intact, tiny EOF page.
      const minimum=required||measure(m.content)<measure(empty)?m.content:empty;
      parts.push({message:i,original:m.content,value:m.content,
        rank:isPager?2:1,required,render:s=>s,measure,minimum,envelope});continue;
    }
  }
  if(req.tools?.some(t=>retiredNames.has(t.name)))return fail();
  if(!parts.length && !omitted.size){classify?.(opaque?"legacy-opaque":"proved-empty");return req;}
  classify?.("bounded");
  if(opaque)return fail();
  if(req.extraBody&&["messages","input","instructions","contents","system","systemInstruction","cachedContent","previous_response_id","tools","tool_choice","toolConfig","functions","function_call"].some(k=>Object.hasOwn(req.extraBody!,k)))return fail();
  let room=RECEIPT_WIRE_LIMIT-retiredPageCost;
  for(const p of parts)room-=p.measure(p.minimum);
  if(room<0)return fail();
  const messages=req.messages.slice();
  for(const [i,content] of omitted) messages[i]={...messages[i],content};
  for(const p of parts.sort(lex)){
    const minimum=p.measure(p.minimum), selected=fit(p,room+minimum);
    room-=p.measure(selected)-minimum;if(room<0)return fail();
    if(selected!==p.original)messages[p.message]={...messages[p.message],content:selected};
  }
  return {...req,messages};
}
