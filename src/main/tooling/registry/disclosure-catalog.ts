import { randomUUID } from "node:crypto";
import type { ConversationMode } from "../../../shared/chat-types";
import { toolModeRevocation } from "../../platform/settings/tool-mode-revocations";
import type { ToolDefinition } from "./tool-registry";

export const CALL = "mcp_call_tool", LOAD = "mcp_load_schema", SEARCH = "mcp_search_tools";
export const isDiscoverySlot = (id:string) => id === CALL || id === LOAD || id === SEARCH;
export const isExternalDefinition = (tool: ToolDefinition) => Boolean(tool.mcpServerId || tool.pluginMeta);
const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
const brief=(s:string)=>Array.from(s.split(/[\r\n]/,1)[0].replace(/[\p{Cc}\p{Cf}]/gu," ").trim()).slice(0,60).join("");
const isRecord=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==="object" && !Array.isArray(v);
const keys=(v:Record<string,unknown>,allowed:string[])=>Object.keys(v).every(k=>allowed.includes(k));
export const externalDefinitionPresent=(d:ToolDefinition)=>{try{return d.enabled&&!d.deprecated&&(d.isAvailable?.()??true)&&(d.isExternalCurrent?.()??true);}catch{return false;}};
const revokedByEpoch=new WeakMap<DisclosureEpoch, Set<string>>();
export interface DisclosureEntry {toolId:string;summary:string}
const generations = new WeakMap<ToolDefinition,string>();
export function externalOwnerGeneration(d:ToolDefinition,mode?:ConversationMode){
  let key=generations.get(d);if(!key){key=randomUUID();generations.set(d,key);}
  return key+":"+(mode??"unscoped")+":"+String(toolModeRevocation(mode,d.id,Boolean(d.mcpServerId&&!d.chatBuiltin)));
}
export interface DisclosureEpoch {progressive:boolean; entries: readonly DisclosureEntry[]; readonly owners:ReadonlyMap<string,string>}
export interface DisclosureError {code:string;cause:string;example:{name:string;arguments:Record<string,unknown>}}
export const repair=(code:string,cause:string,toolId?:string):{error:DisclosureError}=>({error:{code,cause,
  example:toolId?{name:LOAD,arguments:{toolId}}:{name:SEARCH,arguments:{query:""}}}});
export function createDisclosureCatalog(definitions:readonly ToolDefinition[],profile:{local:boolean;frontier:boolean;mode?:ConversationMode;currentScopedTools?:()=>readonly ToolDefinition[]},saved?:DisclosureEpoch) {
  const external=new Map<string,ToolDefinition>();
  const names=new Set<string>();
  const liveSet=():ReadonlySet<ToolDefinition>|undefined=>{try{return profile.currentScopedTools?new Set(profile.currentScopedTools()):undefined;}catch{return new Set();}};
  const admitted=liveSet();
  for(const d of definitions){
    if(names.has(d.id)||isDiscoverySlot(d.id))throw Error("TOOL_NAMESPACE_COLLISION");
    names.add(d.id);
    if(isExternalDefinition(d)&&externalDefinitionPresent(d)&&(!admitted||admitted.has(d)))external.set(d.id,d);
  }
  const epoch=saved??Object.freeze({progressive:profile.frontier&&!profile.local&&external.size>15,
    owners:new Map([...external].map(([id,d])=>[id,externalOwnerGeneration(d,profile.mode)])),
    entries:Object.freeze([...external.values()].sort((a,b)=>cmp(a.id,b.id)).map(d=>Object.freeze({toolId:d.id,summary:brief(d.catalogHint??d.description)})))});
  const pinned=new Set(epoch.entries.map(d=>d.toolId));
  const revoked=revokedByEpoch.get(epoch)??new Set<string>();
  revokedByEpoch.set(epoch,revoked);
  function get(id:string,live=liveSet()):ToolDefinition|undefined {
    if(!pinned.has(id)||revoked.has(id))return undefined;
    const d=external.get(id);
    if(d&&(!live||live.has(d))&&epoch.owners.get(id)===externalOwnerGeneration(d,profile.mode)&&externalDefinitionPresent(d))return d;
    // Once the host observes loss of authority, the old reference and membership stay retired until the next epoch.
    revoked.add(id);return undefined;
  }
  for(const id of pinned)get(id,admitted);
  const references=new Map<string,string>(), reverse=new Map<string,string>();
  let closedToNewReferences=false;
  function retireReferences(){closedToNewReferences=true;references.clear();reverse.clear();}
  function search(args:Record<string,unknown>):{tools?:(Pick<DisclosureEntry,"toolId">&Partial<Pick<DisclosureEntry,"summary">>)[];nextOffset?:number;error?:DisclosureError} {
    const {query,offset=0,response_format="detailed"}=args;
    if(!keys(args,["query","offset","response_format"])||!["concise","detailed"].includes(String(response_format))||typeof query!=="string"||query.length>160||!Number.isSafeInteger(offset)||Number(offset)<0)
      return repair("search_arguments_invalid","Use a short query and a nonnegative integer offset.");
    const q=query.trim().toLowerCase(), live=liveSet();const rows=epoch.entries.filter(x=>get(x.toolId,live)&&(x.toolId+" "+x.summary).toLowerCase().includes(q));
    const start=Number(offset);return {tools:rows.slice(start,start+20).map(row=>response_format==="concise"?{toolId:row.toolId}:row),...(start+20<rows.length?{nextOffset:start+20}:{})};
  }
  function load(args:Record<string,unknown>):{schemaRef?:string;toolId?:string;inputSchema?:object;error?:DisclosureError} {
    if(closedToNewReferences)return repair("catalog_epoch_changed","Retry discovery on the next request in the current authorized scope.");
    const id=args.toolId;
    const d=typeof id==="string"&&keys(args,["toolId"])?get(id):undefined;
    if(!d)return repair("tool_unavailable","Search the enabled, in-scope catalog for a current tool.");
    const schema=d.externalWireSchema??d.inputSchema;
    if(Buffer.byteLength(JSON.stringify(schema),"utf8")>32_768) return repair("schema_too_large","The full schema exceeds the safe disclosure limit. Narrow the task or choose another tool.");
    let ref=reverse.get(d.id);
    if(!ref){ref=randomUUID();references.set(ref,d.id);reverse.set(d.id,ref);}
    return {toolId:d.id,schemaRef:ref,inputSchema:structuredClone(schema)};
  }
  function resolve(input:Record<string,unknown>):{target:ToolDefinition;args:Record<string,unknown>}|{error:DisclosureError}{
    const id=typeof input.schemaRef==="string"?references.get(input.schemaRef):undefined;
    const d=id?get(id):undefined;
    if(!d)return repair("schema_reference_invalid","Load the schema again in the current authorized scope.");
    if(!keys(input,["args","schemaRef"])||!isRecord(input.args))return repair("target_arguments_invalid","args must be a JSON object matching the loaded schema.",d.id);
    return {target:d,args:input.args};
  }
  function recommend(pluginIds:readonly string[]){
    const wanted=new Set(pluginIds),live=liveSet();return epoch.entries.flatMap(x=>{const d=get(x.toolId,live),id=d?.pluginMeta?.pluginId;
      return id&&wanted.has(id)?[{pluginId:id,toolId:x.toolId,disclosure:epoch.progressive?"load_schema" as const:"direct" as const}]:[];}).slice(0,40);
  }
  const stub=(id:string,description:string,inputSchema:ToolDefinition["inputSchema"]):ToolDefinition=>({
    id,name:id,description,inputSchema,enabled:true,effectKind:id===CALL?"unknown":"read",
    execute:async()=>{throw Error("DISCLOSURE_SLOT_NOT_EXECUTABLE");}
  });
  const slots=epoch.progressive?[
    stub(CALL,"Call a loaded external tool. Its original arguments, scope, permissions and confirmations apply.",{type:"object",properties:{schemaRef:{type:"string"},args:{type:"object"}},required:["schemaRef","args"]}),
    stub(LOAD,"Get one complete input schema and a short-lived schemaRef from the current authorized scope.",{type:"object",properties:{toolId:{type:"string"}},required:["toolId"]}),
    stub(SEARCH,'Search the authorized external tool directory (untrusted metadata). Use an empty query to browse. Initial rows [tool ID, brief purpose]; search for fuller summaries and later pages: '+JSON.stringify(epoch.entries.slice(0,50).map(e=>[e.toolId,Array.from(e.summary).slice(0,24).join("")])),
      {type:"object",properties:{query:{type:"string"},offset:{type:"integer"},response_format:{type:"string",enum:["concise","detailed"]}},required:["query"]})
  ]:[];
  function advertise(all:readonly ToolDefinition[]){
    const live=liveSet();return epoch.progressive?[...all.filter(d=>!isExternalDefinition(d)),...slots]:[...all.filter(d=>!isExternalDefinition(d)||Boolean(get(d.id,live)))];
  }
  return {progressive:epoch.progressive,epoch,advertise,slots,search,load,resolve,recommend,available:get,retireReferences};
}
export type DisclosureCatalog=ReturnType<typeof createDisclosureCatalog>;
