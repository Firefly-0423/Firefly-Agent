import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {readLessonWorkspaceFile,writeLessonWorkspaceRules,type WorkspaceSnapshot} from "./workspace-handle";
import type {ToolContext,StrictWorkspacePolicy} from "../../tooling/registry/tool-context";
const fixed=".firefly/learned-rules.md";
const sha=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
const versionOf = (s: WorkspaceSnapshot) => s.kind === "file" && s.bytes && s.identity ? sha(JSON.stringify(s.identity)) + ":" + sha(s.bytes) : null;
export interface RepairRoot {path:string;key:string;identity:{deviceId:string;fileId:string}}
const norm=(p:string)=>path.resolve(p).toLowerCase();
export function inspectRepairRoot(root:string):RepairRoot|null{
 try{if(process.platform!=="win32"||!path.isAbsolute(root))return null;
  const rootPath=path.resolve(root),s=fs.lstatSync(rootPath,{bigint:true});
  if(!s.isDirectory()||s.isSymbolicLink()||norm(fs.realpathSync.native(rootPath))!==norm(rootPath))return null;
  const identity={deviceId:s.dev.toString(16).padStart(32,"0"),fileId:s.ino.toString(16).padStart(32,"0")};
  return {path:rootPath,identity,key:"root-"+sha(JSON.stringify([norm(rootPath),identity]))};
 }catch{return null}
}
export const isRepairSource=(file:string)=>typeof file==="string"&&file.length<=384&&/^(?:[\w -]+\/)*[\w .-]+\.(?:[cm]?[jt]sx?|rs)$/i.test(file)&&file.split("/").every(p=>!p.startsWith(".")&&!/^(?:node_modules|build|dist|target)$/i.test(p));
export function makeScopedRepairFiles(root:RepairRoot,live:()=>boolean,sessionId:string){
 const valid=()=>live()&&inspectRepairRoot(root.path)?.key===root.key;
 // A private native *file* context; never a tool-dispatch permit. Its fixed writer has no caller-supplied path.
 const policy:StrictWorkspacePolicy={taskId:"project-lesson",runId:"project-lesson",grantId:"private-project-lesson",grantGeneration:1,rootPath:root.path,rootIdentity:root.identity,policyVersion:"project-lesson-v1",allowedToolIds:new Set(),allowReplay:false,isGrantActive:valid};
 const ctx:ToolContext={userQuery:"",conversationId:sessionId,mode:"work",fileAccessLevel:"per-action",resolvedWorkspaceRoot:root.path,strictWorkspacePolicy:policy};
 const filePath=(f:string)=>path.join(root.path,...f.split("/"));
 const stamp=(f:string)=>{try{if(!valid())return null;const parts=f.split("/");let at=root.path;
  for(const [i,p] of parts.entries()){at=path.join(at,p);const s=fs.lstatSync(at,{bigint:true});
   if(s.isSymbolicLink()||i<parts.length-1&&!s.isDirectory())return null;
   if(i===parts.length-1){if(!s.isFile()||s.nlink!==1n||s.size>262144n)return null;
    const identity={deviceId:s.dev.toString(16).padStart(32,"0"),fileId:s.ino.toString(16).padStart(32,"0")};
    return {identity:sha(JSON.stringify(identity)),stamp:sha([s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].map(String).join(":"))};}
  }return null;}catch{return null}};
 return {
  async sourceVersion(f:string){
   if(!valid()||!isRepairSource(f))return null;
   try{const s=await readLessonWorkspaceFile(filePath(f),ctx,262144);return valid()?versionOf(s):null}catch{return null}
  },
  sampleSource(f:string){return isRepairSource(f)?stamp(f):null},
  sourceStamp(f:string){return isRepairSource(f)?stamp(f)?.stamp??null:null},
  ruleStamp(){return stamp(fixed)?.stamp??null},
  async rulesWitness(){
   if(!valid())return null;
   try{
    const first=stamp(fixed);if(!first)return null;
    const s=await readLessonWorkspaceFile(filePath(fixed),ctx,8192),second=stamp(fixed);
    return valid()&&s.bytes&&s.identity&&second?.stamp===first.stamp&&sha(JSON.stringify(s.identity))===first.identity?
      {digest:sha(s.bytes),stamp:first.stamp}:null;
   }catch{return null}
  },
  async writeRules(body:string,prior:string|null,priorStamp:string|null,next:string,
   witnesses:readonly {file:string;version:string}[],authorized:()=>Promise<boolean>,seal:(stamp:string)=>Promise<boolean>){
   if(!valid()||Buffer.byteLength(body)>8192||sha(body)!==next||!witnesses.length||witnesses.length>16||!witnesses.every(w=>isRepairSource(w.file)))return false;
   const unique = new Map<string,{file:string;version:string}>();
   for (const w of witnesses) {
    const key = w.file.toLowerCase(), previous = unique.get(key);
    if (previous && previous.version !== w.version) return false;
    unique.set(key,w);
   }
   const pinned=[...unique.values()];
   return writeLessonWorkspaceRules(pinned.map(w=>filePath(w.file)),ctx,Buffer.from(body,"utf8"),
    async observed=>valid()&&observed.every((s,i)=>versionOf(s)===pinned[i].version)&&await authorized()&&valid(),
    async before=>{
     if(!valid()||!await authorized()||!valid())return "deny";
     if(!before.exists)return prior===null&&priorStamp===null?"commit":"deny";
     const old=before.bytes?sha(before.bytes):null,physical=stamp(fixed);
     if(!old||!physical||!before.identity||physical.identity!==sha(JSON.stringify(before.identity))||old!==prior||physical.stamp!==priorStamp)return "deny";
     return old===next?"unchanged":"commit";
    },
    async after=>{
     const exact=stamp(fixed);
     if(!valid()||!exact||!after.identity||!after.bytes||sha(after.bytes)!==next||sha(JSON.stringify(after.identity))!==exact.identity)return false;
     return seal(exact.stamp);
    });
  },
 };
}
