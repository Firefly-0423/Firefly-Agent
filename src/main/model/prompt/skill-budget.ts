// The app uses Node classic module resolution. Load the pinned package lazily;
// idle/Chat-only runs with no Skills must not initialize the encoder.
let ordinary: ((s:string, options:{allowedSpecial:Set<never>;disallowedSpecial:Set<never>})=>number[])|undefined;
function encode(s:string,opts:typeof options):number[] {
  ordinary ??= (require("gpt-tokenizer/encoding/o200k_base") as {encode:NonNullable<typeof ordinary>}).encode;
  return ordinary(s,opts);
}
import { asRecord, skillToolEnvelope } from "./skill-budget-envelope";
import { createHmac, randomBytes } from "node:crypto";
import type { ChatMessage, ChatRequest } from "../providers/types";

/** Firefly's pinned accounting unit (not a vendor billing estimate). No heuristic fallback. */
const options={ allowedSpecial:new Set<never>(), disallowedSpecial:new Set<never>() };
const fail=():never=>{throw Error("E_SKILL_BUDGET_UNPROVABLE")};
export const SKILL_WIRE_LIMIT=25000;
export const skillTokens=(value:string):number=>{
  if(Buffer.byteLength(value,"utf8")>8*1024*1024) return fail();
  return encode(value,options).length;
};
type Kind="required"|"catalog"|"body"|"reference";
const rank:Record<Kind,number>={required:0,catalog:1,body:2,reference:3};
const prefix="[firefly.skill.v1:";
const frameKey = randomBytes(32);
const stamp = (kind: Kind, value: string) => createHmac("sha256", frameKey).update(kind+"\n"+value).digest("hex");
/** A single, independently parseable data line. It can never span or remove adjacent
 * host instructions, even if the source contains newlines or another section.
 * These labels have no effect on permission or trust. */
export function frameSkillText(kind:Kind,text:string):string {
  if(!text) return "";
  return prefix+kind+":"+stamp(kind,text)+"] "+JSON.stringify(text);
}
/** Only authenticated, fully retained Tier-1 declarations/host policy can enter
 * a user-enabled explicit stable prefix cache. Never cache Skill body/reference data. */
export function cacheableSkillSystemText(raw:string):string|undefined{
 let total=0;const rows:string[]=[];
 for(const line of raw.split("\n")){
  if(!line.includes(prefix)){rows.push(line);continue;}
  const header=/^\[firefly\.skill\.v1:(catalog|required):([a-f0-9]{64})\] /.exec(line);if(!header)return;
  let value:unknown;try{value=JSON.parse(line.slice(header[0].length));}catch{return;}
  if(typeof value!=="string"||stamp(header[1] as Kind,value)!==header[2]||JSON.stringify(value)!==line.slice(header[0].length))return;
  total+=skillTokens(value);if(total>SKILL_WIRE_LIMIT)return;rows.push(value);
 }
 return rows.join("\n");
}
type Part={message:number;block:number;start:number;end:number;original:string;value:string;rank:number;required:boolean;
  render:(s:string)=>string; measure:(s:string)=>number; minimum:string; envelope?:ReturnType<typeof skillToolEnvelope>; framed?:boolean; replacement?:string};
const lex=(a:Part,b:Part)=>a.rank-b.rank||a.message-b.message||a.block-b.block||a.start-b.start;
const trimMarker="[skill tail omitted]";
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
  return skillTokens(JSON.stringify(obj));
}
const toolNames=new Set(["invoke_skill","read_skill_reference"]);
const isPage=(s:string|undefined)=>s==="read_tool_result"||s==="load_artifact";
const budgetOwner=(s:string|undefined)=>toolNames.has(s??"")||isPage(s);
/** Invoked by each serializer BEFORE conversion/cache substitution, after memory
 * projection. Never edit the source transcript, request tools, approvals or call IDs. */
type SkillWindowClass = "proved-empty" | "skill" | "legacy-opaque" | "unprovable";
type WindowProof = {kind?:unknown;scope?:unknown;items?:unknown;skillEmptyProof?:unknown};
function emptyWindowStamp(raw:WindowProof):string|undefined{
  if(raw.kind!=="responses-compaction-v1"||typeof raw.scope!=="string"||!Array.isArray(raw.items))return;
  const wire=JSON.stringify([raw.scope,raw.items]);if(Buffer.byteLength(wire)>8*1024*1024)return;
  return createHmac("sha256",frameKey).update("empty-native-window-v1\n"+wire).digest("hex");
}
/** Only the successful host native-compaction owner calls this after proving its source empty. */
export function sealEmptySkillWindow<T extends WindowProof>(window:T):T {
  const proof=emptyWindowStamp(window);return proof?{...window,skillEmptyProof:proof}:window;
}
export function skillWindowClass(req:ChatRequest):SkillWindowClass {
  let state:SkillWindowClass="unprovable";
  try{projectSkillRequest(req,undefined,s=>{state=s;});return state;}catch{return "unprovable";}
}
export function canUseOpaqueSkillCompaction(req:ChatRequest):boolean{
  const classification=skillWindowClass(req);
  return classification==="proved-empty" || (classification==="legacy-opaque"&&!req.tools?.some(t=>toolNames.has(t.name)));
}
export function projectSkillRequest(req:ChatRequest,transport?:string,classify?:(s:SkillWindowClass)=>void):ChatRequest {
  const parts:Part[]=[];const names=new Map<string,string>();
  const google=transport==="google-genai";const bodyPages=new Set<string>();let opaque=false;
  for(const [i,m] of req.messages.entries()){
    if(m.role==="assistant"){
      const raw=m.rawAssistant as WindowProof|undefined;
      if(raw?.kind==="responses-compaction-v1" && !(typeof raw.skillEmptyProof==="string" && raw.skillEmptyProof===emptyWindowStamp(raw))
        || (Array.isArray(raw)&&raw.some(b=>b?.type==="compaction")))opaque=true;
    }
    if(m.role==="assistant")for(const c of m.toolCalls??[]){
      if(names.has(c.id)&&(budgetOwner(c.name)||budgetOwner(names.get(c.id))))return fail();
      names.set(c.id,c.name);
      if(c.name==="read_skill_reference"&&asRecord(c.arguments)?.source==="body")bodyPages.add(c.id);}

    const owner=m.role==="tool"?(m.name||names.get(m.toolCallId??"")):undefined;
    const isPager=isPage(owner),declared=names.get(m.toolCallId??"");
    const isBodyPage=bodyPages.has(m.toolCallId??"");
    if(m.role==="tool"&&m.toolCallId){names.delete(m.toolCallId);bodyPages.delete(m.toolCallId);}
    if(m.role==="tool"&&m.name&&declared&&m.name!==declared&&(budgetOwner(m.name)||budgetOwner(declared)))return fail();
    // A pager's content may be historical or transitive. Only the store's top-level
    // classification can exempt it; never trust content/preview to self-classify.
    const pageReceipt=isPager?asRecord(m.content):undefined;
    const pageClass=pageReceipt?.sourceBudgetClass;
    if(m.role==="tool"&&(!owner||toolNames.has(owner)||(isPager&&pageClass!=="other"))){
      if(m.name&&names.get(m.toolCallId??"")&&m.name!==names.get(m.toolCallId??""))return fail();
      if(typeof m.content!=="string")return fail();
      if(Buffer.byteLength(m.content)>8*1024*1024)return fail();
      const envelope=skillToolEnvelope(m.content),measure=google?googleCost:skillTokens;
      const required=!!envelope&&asRecord(m.content)?.outcome!=="success",empty=envelope?.minimum??"";
      // The explicit zero-page notice may cost more than an intact, tiny EOF page.
      const minimum=required||measure(m.content)<measure(empty)?m.content:empty;
      parts.push({message:i,block:-1,start:0,end:m.content.length,original:m.content,value:m.content,
        rank:isPager||owner==="read_skill_reference"&&!isBodyPage?3:2,required,render:s=>s,measure,minimum,envelope});continue;
    }
    if(m.role!=="system"&&!(m.role==="user"&&m.skillBudgetContext)) continue;
    const inspect=(content:string,block:number)=>{
      if(!content.includes(prefix))return;
      let start=0;
      for(const line of content.split("\n")){
        if(line.startsWith(prefix)){
          const header=/^\[firefly\.skill\.v1:(required|catalog|body|reference):([a-f0-9]{64})\] /.exec(line);
          if(header){
            const candidate=header[1] as Kind; let v:unknown;
            try {v=JSON.parse(line.slice(header[0].length));}catch{/* authored data, not a frame */}
            if(typeof v==="string" && JSON.stringify(v)===line.slice(header[0].length)){
              // Only a Main-minted exact section can claim priority. A stale audit copy
              // can still be budgeted, but is never elevated by its historical label.
              const kind=stamp(candidate,v)===header[2]?candidate:"reference";
              parts.push({message:i,block,start,end:start+line.length,original:v,value:v,rank:rank[kind],required:kind==="required",
                framed:true,render:s=>s,measure:skillTokens,minimum:""});
            }
          }
        }
        start+=line.length+1;
      }
    };
    if(typeof m.content==="string")inspect(m.content,-1);
    else if(Array.isArray(m.content))m.content.forEach((b,j)=>{if(b.type==="text")inspect(b.text,j)});
  }
  if(!parts.length){
    classify?.(opaque?"legacy-opaque":"proved-empty");
    if(opaque&&req.tools?.some(t=>toolNames.has(t.name)))return fail();
    return req;
  }
  classify?.("skill");
  if(opaque)return fail();
  if(req.extraBody&&["messages","input","instructions","contents","system","systemInstruction","cachedContent","previous_response_id","tools","tool_choice","toolConfig","functions","function_call"].some(k=>Object.hasOwn(req.extraBody!,k)))return fail();
  let room=SKILL_WIRE_LIMIT;
  // Epoch-owned wire prefix: a later receipt, hint or untrusted dynamic body
  // may consume only its residue, never shorten bytes already cached/sent.
  const stable=(p:Part)=>p.framed&&req.messages[p.message].role==="system";
  for(const group of [parts.filter(stable),parts.filter(p=>!stable(p))]){
    for(const p of group)room-=p.measure(p.minimum);
    if(room<0)return fail();
    for(const p of group.sort(lex)){
      const minimum=p.measure(p.minimum);const selected=fit(p,room+minimum);
      room-=p.measure(selected)-minimum;if(room<0)return fail();
      if(p.framed||selected!==p.original)p.replacement=selected;
    }
  }
  const changed=parts.filter(p=>p.replacement!==undefined);
  if(!changed.length)return req;
  const messages=req.messages.slice();
  const bySlot=new Map<string,Part[]>();for(const p of changed){const k=p.message+":"+p.block;const group=bySlot.get(k)??[];group.push(p);bySlot.set(k,group);}
  for(const group of bySlot.values()){
    const {message:i,block}=group[0],m=messages[i];const original=block<0?m.content:(Array.isArray(m.content)&&m.content[block].type==="text"?m.content[block].text:undefined);
    if(typeof original!=="string")return fail();
    let text=original;for(const p of [...group].reverse())text=text.slice(0,p.start)+p.replacement+text.slice(p.end);
    if(block<0) messages[i]={...m,content:text};
    else{const copy=(m.content as Exclude<ChatMessage["content"],string|undefined>).slice();copy[block]={type:"text",text};messages[i]={...m,content:copy};}
  }
  return {...req,messages};
}
