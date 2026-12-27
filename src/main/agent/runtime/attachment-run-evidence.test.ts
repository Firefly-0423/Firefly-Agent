import {it,expect,vi,beforeAll,afterAll} from "vitest";import path from "node:path";import fs from "node:fs";import os from "node:os";
import {createMainAttachmentProjectionAuthority} from "../../memory/context/main-attachment-projection";
import {attachmentRunEvidence} from "./attachment-run-evidence";
import {resolveRuntimeProfile} from "../../base/identity/runtime-profile";
import {initializeStorageContext} from "../../base/storage/storage-context";
const isolate=fs.mkdtempSync(path.join(os.tmpdir(),"p31-at-profile-"));
beforeAll(()=>{
 const testRoot=path.join(isolate,"test"),production=path.join(isolate,"unused");
 fs.mkdirSync(testRoot);fs.mkdirSync(production);
 const profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+testRoot],env:{},isPackaged:false,productionAppData:production}));
 for(const dir of [profile.dataRoot,profile.sessionRoot,profile.logsRoot])fs.mkdirSync(dir,{recursive:true});
});
afterAll(()=>fs.rmSync(isolate,{recursive:true,force:true}));
it("projects scoped Chat evidence through an edit and invalidates it immediately on real revocation",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-at-"));const owner=createMainAttachmentProjectionAuthority();try{
 const fp=path.join(dir,"note.md");fs.writeFileSync(fp,"a <fixture> note");
 const grant=owner.issue({sessionId:"S",userTurnId:"t",userRevision:1,userText:"read",attachments:[{kind:"document",filePath:fp,name:"note"}],assertCurrent(){}});
 const materialize=vi.fn(async()=>fs.readFileSync(fp,"utf8"));const source=attachmentRunEvidence(grant,"chat",()=>"chat",materialize);
 const target={sessionId:"S",actorKey:"actor",accountKey:"user",projectKey:null,runId:"run",modelProfileId:"P",grantEpoch:1,assertCurrent(){}};
 expect(await source({...target,sessionId:"T"},new AbortController().signal)).toEqual([]);expect(materialize).not.toHaveBeenCalled();
 const [doc]=await source(target,new AbortController().signal);expect(doc.atSend()).toEqual({role:"user",content:expect.stringContaining("&lt;fixture&gt;")});
 fs.writeFileSync(fp,"new");expect(doc.atSend()?.content).toContain("&lt;fixture&gt;");
 owner.revokeTurn("S","t");expect(doc.atSend()).toBeNull();expect(materialize).toHaveBeenCalledTimes(1);
 }finally{await owner.close();fs.rmSync(dir,{recursive:true,force:true})}
});
it.each(["before","during"] as const)("never observes a document changed %s its first materialization",async when=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-at-")),owner=createMainAttachmentProjectionAuthority();
 try{
  const filePath=path.join(dir,"note.txt");fs.writeFileSync(filePath,"original");
  const grant=owner.issue({sessionId:"S",userTurnId:"t",userRevision:1,userText:"read",attachments:[{kind:"document",filePath,name:"note"}],assertCurrent(){}});
  const materialize=vi.fn(async()=>{const text=fs.readFileSync(filePath,"utf8");if(when==="during")fs.writeFileSync(filePath,"different");return text;});
  const source=attachmentRunEvidence(grant,"chat",()=>"chat",materialize),runSignal=new AbortController().signal;
  if(when==="before")fs.writeFileSync(filePath,"replaced before read");
  await expect(source({sessionId:"S",actorKey:"actor",accountKey:"user",projectKey:null,runId:"run",modelProfileId:"P",grantEpoch:1,runSignal,assertCurrent(){}},new AbortController().signal)).rejects.toThrow(/^MEMORY_ATTACHMENT_DENIED$/);
  expect(materialize).toHaveBeenCalledTimes(when==="before"?0:1);
 }finally{await owner.close();fs.rmSync(dir,{recursive:true,force:true});}
});
it("retains the scoped Chat-to-Work hint instead of silently reclassifying an unavailable model",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-at-"));const owner=createMainAttachmentProjectionAuthority();try{
 const fp=path.join(dir,"long-note.md");fs.writeFileSync(fp,"example");
 const grant=owner.issue({sessionId:"S",userTurnId:"t",userRevision:1,userText:"read",attachments:[{kind:"document",filePath:fp,name:"note"}],assertCurrent(){}});
 const source=attachmentRunEvidence(grant,"chat",()=>"chat",async()=>{throw Error("MEMORY_ATTACHMENT_NEEDS_WORK_MODE");});
 await expect(source({sessionId:"S",actorKey:"actor",accountKey:"user",projectKey:null,runId:"run",modelProfileId:"P",grantEpoch:1,assertCurrent(){}},new AbortController().signal)).rejects.toThrow(/^MEMORY_ATTACHMENT_NEEDS_WORK_MODE$/);
 }finally{await owner.close();fs.rmSync(dir,{recursive:true,force:true})}
});
