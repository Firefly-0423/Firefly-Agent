import {it,expect,vi} from "vitest";import path from "node:path";import fs from "node:fs";import os from "node:os";
import {createMainAttachmentProjectionAuthority} from "../../memory/context/main-attachment-projection";
import {attachmentRunEvidence} from "./attachment-run-evidence";
it("projects the attached text as scoped data, and invalidates a prepared excerpt when the original file changes",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-at-"));const owner=createMainAttachmentProjectionAuthority();try{
 const fp=path.join(dir,"note.md");fs.writeFileSync(fp,"a <fixture> note");
 const grant=owner.issue({sessionId:"S",userTurnId:"t",userRevision:1,userText:"read",attachments:[{kind:"document",filePath:fp,name:"note"}],assertCurrent(){}});
 const materialize=vi.fn(async()=>fs.readFileSync(fp,"utf8"));const source=attachmentRunEvidence(grant,"chat",()=>"chat",materialize);
 const target={sessionId:"S",actorKey:"actor",accountKey:"user",projectKey:null,runId:"run",modelProfileId:"P",grantEpoch:1,assertCurrent(){}};
 expect(await source({...target,sessionId:"T"},new AbortController().signal)).toEqual([]);expect(materialize).not.toHaveBeenCalled();
 const [doc]=await source(target,new AbortController().signal);expect(doc.atSend()).toEqual({role:"user",content:expect.stringContaining("&lt;fixture&gt;")});
 fs.writeFileSync(fp,"new");expect(doc.atSend()).toBeNull();
 }finally{await owner.close();fs.rmSync(dir,{recursive:true,force:true})}
});
it("retains the scoped Chat-to-Work hint instead of silently reclassifying an unavailable model",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-at-"));const owner=createMainAttachmentProjectionAuthority();try{
 const fp=path.join(dir,"long-note.md");fs.writeFileSync(fp,"example");
 const grant=owner.issue({sessionId:"S",userTurnId:"t",userRevision:1,userText:"read",attachments:[{kind:"document",filePath:fp,name:"note"}],assertCurrent(){}});
 const source=attachmentRunEvidence(grant,"chat",()=>"chat",async()=>{throw Error("MEMORY_ATTACHMENT_NEEDS_WORK_MODE");});
 await expect(source({sessionId:"S",actorKey:"actor",accountKey:"user",projectKey:null,runId:"run",modelProfileId:"P",grantEpoch:1,assertCurrent(){}},new AbortController().signal)).rejects.toThrow(/^MEMORY_ATTACHMENT_NEEDS_WORK_MODE$/);
 }finally{await owner.close();fs.rmSync(dir,{recursive:true,force:true})}
});
