import {maskContextSecrets} from "../../memory/core/source-secret-screen";
import fs from "node:fs";import path from "node:path";import {createHash} from "node:crypto";
import {createEvidenceProjector} from "../../../shared/evidence/untrusted-memory";
import {WorldbookManager} from "../../knowledge/rag/worldbook";
import {findPromptPath} from "../../base/storage/external-content-paths";
import type {PrepareRunEvidence} from "./run-evidence-source";
const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
/** Catalogued, first-party configured prompt directory, not workspace input. Never follow aliases. */
function snapshot(resolve:()=>string|null):{root:string;revision:string}|null{
 try{
  const root=resolve();if(!root||!path.isAbsolute(root)||path.relative(fs.realpathSync.native(root),path.resolve(root))!=="")return null;
  const base=fs.lstatSync(root,{bigint:true});if(!base.isDirectory())return null;
  const names=fs.readdirSync(root).filter(s=>s.endsWith(".md")).sort();if(!names.length||names.length>128)return null;
  const state=[root,base.dev.toString(),base.ino.toString()];let size=0;
  for(const name of names){const s=fs.lstatSync(path.join(root,name),{bigint:true});if(!s.isFile()||s.nlink!==1n)return null;
    size+=Number(s.size);if(size>2*1024*1024)return null;
    state.push(JSON.stringify([name,...[s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].map(String)]));}
  return {root,revision:hash(JSON.stringify(state))};
 }catch{return null;}
}
export function worldbookRunEvidence(resolve:()=>string|null,query:string,previous:string,admit:(id:string)=>boolean):PrepareRunEvidence{
 const trigger=query.split(/【本轮文件】|【文档内容】|【图片视觉信息】|【图片附件】/u,1)[0].slice(0,4000);
 return async(target,signal)=>{
  target.assertCurrent();if(signal.aborted||!admit(target.sessionId))return [];
  const stored=snapshot(resolve);if(!stored)return [];
  const {root,revision}=stored;const current=()=>{target.assertCurrent();return !signal.aborted&&admit(target.sessionId)&&snapshot(resolve)?.revision===revision;};
  const scope={kind:"session" as const,accountKey:target.accountKey,actorKey:target.actorKey,projectKey:null,sessionKey:target.sessionId};
  const ref={v:1 as const,source:"worldbook" as const,sourceId:"configured-worldbook",revision,sourceGeneration:0,grantEpoch:target.grantEpoch,scope};
  const projector=createEvidenceProjector({audience:()=>({...scope,projectKey:target.projectKey}),isCurrent:current,async readCurrent(){
    if(!current())return null;const book=new WorldbookManager(root,{debug:false});await book.loadFromDirectory();if(!current())return null;
    book.updateActivation(trigger,previous.slice(0,4000),1);
    const text=[...book.getPermanentEntries(),...book.getActiveEntries(),...book.getCascadeEntries().map(s=>s.content)].join("\n\n").slice(0,12000);
    return text?{ref,text:maskContextSecrets(text)}:null;
  }});
  const prepared=await projector.projectUntrustedMemory(ref,signal);
  // No selection must not register the shared empty projection as a run-owned handle.
  // Keep only the handle, never the text; transport still checks it for every attempted send.
  return prepared.atSend()?[prepared]:[];
 };
}
export const configuredWorldbookEvidence=(query:string,previous:string,admit:(id:string)=>boolean)=>worldbookRunEvidence(()=>findPromptPath("worldbook"),query,previous,admit);
