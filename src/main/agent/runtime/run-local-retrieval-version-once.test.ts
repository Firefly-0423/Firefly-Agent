import { expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import type {PendingChatAttachment} from "../../../shared/chat-types";
import {recordCommittedToolModeRevocations} from "../../platform/settings/tool-mode-revocations";
import {fixtureAttachments} from "../../features/sessions/retrieval-fixture-grants.test-support";
import {createRunLocalRetrieval} from "./run-local-retrieval";

function fixture<T>(body:(root:string)=>T):T {
  const parent=fs.realpathSync.native(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,"p31-version-once-"));
  try {return body(root);}
  finally {
    // Only this freshly-created synthetic root. Never resolve/remove a user target.
    if(path.dirname(root)!==parent || !path.basename(root).startsWith("p31-version-once-") ||
       fs.lstatSync(root).isSymbolicLink() || path.relative(root,fs.realpathSync.native(root))!=="")
      throw Error("unexpected fixture root");
    fs.rmSync(root,{recursive:true,force:true});
  }
}
function selected(filePath:string,scopePath=filePath):PendingChatAttachment {
  return {kind:"document",name:"fixture.md",filePath,readScope:{
    path:scopePath,name:"fixture.md",endLine:1,totalLines:2,partialAccepted:true,
    sha256:createHash("sha256").update(fs.readFileSync(scopePath)).digest("hex")
  }};
}
function leaseFor(doc:PendingChatAttachment,available=()=>true) {
  return createRunLocalRetrieval({session:"synthetic",mode:"work",currentMode:()=>"work",
    attachmentGrant:fixtureAttachments("synthetic",()=>[doc]),available});
}

it("checks the exact same absolute document/scope path once per independent local retrieval observation",()=>fixture(root=>{
  const file=path.join(root,"fixture.md");fs.writeFileSync(file,"fixed selected row\nother row\n");
  const doc=selected(file);
  // Transparent observation of actual physical high-resolution version reads,
  // not a mock version or fake stat. The original implementation still runs.
  const stat=vi.spyOn(fs,"lstatSync");
  const count=()=>stat.mock.calls.filter(([name,options])=>name===file&&
    typeof options==="object"&&options!==null&&"bigint" in options&&options.bigint===true).length;
  try{
    const access=leaseFor(doc);
    const captured=count();
    stat.mockClear();
    const first=access.document("search_text",file);
    const firstDocument=count();
    stat.mockClear();
    const current=access.current("search_text");
    const currentCheck=count();
    stat.mockClear();
    const admitted=access.assertCandidate("search_text",file);
    const candidateCheck=count();
    stat.mockClear();
    const final=access.document("search_text",file);
    const laterDocument=count();
    // Each call is a real separate observation; no memoization across them.
    expect([first,current,admitted,final]).toEqual([doc,true,true,doc]);
    expect([captured,firstDocument,currentCheck,candidateCheck,laterDocument]).toEqual([1,1,1,1,1]);
  }finally{stat.mockRestore();}
}));

it("does not deduplicate different absolute paths or distinct lexical spellings",()=>fixture(root=>{
  const file=path.join(root,"fixture.md"),other=path.join(root,"scope.md");
  fs.writeFileSync(file,"first row\nother row\n");fs.copyFileSync(file,other);
  const alias=root+path.sep+"."+path.sep+"fixture.md",caseAlias=path.join(root,"FIXTURE.MD");if(!fs.existsSync(caseAlias))fs.copyFileSync(file,caseAlias);
  for(const scope of [other,alias,caseAlias]){
    expect(scope).not.toBe(file);
    const stat=vi.spyOn(fs,"lstatSync");
    try{
      const doc=selected(file,scope),access=leaseFor(doc);
      stat.mockClear();
      expect(access.document("search_text",file)).toEqual(doc);
      const versions=stat.mock.calls.filter(([name,options])=>(name===file||name===scope)&&
        typeof options==="object"&&options!==null&&"bigint" in options&&options.bigint===true).map(([name])=>name);
      expect(versions).toEqual([file,scope]);
    }finally{stat.mockRestore();}
  }
}));

it("observed content/identity change between strict stages retires the exact original selection permanently",()=>fixture(root=>{
  const file=path.join(root,"fixture.md"),backup=path.join(root,"backup.md");
  fs.writeFileSync(file,"fixed selected row\nother row\n");const doc=selected(file),access=leaseFor(doc);
  expect(access.document("search_text",file)).toEqual(doc);
  // Physical change exists at a later independent observation; restore only
  // after the host has actually witnessed the mismatch.
  fs.renameSync(file,backup);fs.writeFileSync(file,"different actual content\n");
  expect(access.document("search_text",file)).toBeUndefined();
  fs.unlinkSync(file);fs.renameSync(backup,file);
  expect(access.document("search_text",file)).toBeUndefined();
  expect(access.assertCandidate("search_text",file)).toBe(false);
  expect(leaseFor(doc).document("search_text",file)).toEqual(doc);
}));

it("an observed hard link or reparse alias cannot re-authorize the original exact path",()=>fixture(root=>{
  const dir=path.join(root,"original"),moved=path.join(root,"moved"),target=path.join(root,"target");
  fs.mkdirSync(dir);fs.mkdirSync(target);
  const file=path.join(dir,"fixture.md"),other=path.join(root,"hardlink.md");
  fs.writeFileSync(file,"fixed selected row\nother row\n");fs.copyFileSync(file,path.join(target,"fixture.md"));
  const doc=selected(file),first=leaseFor(doc);
  expect(first.document("search_text",file)).toEqual(doc);
  fs.linkSync(file,other);
  expect(first.document("search_text",file)).toBeUndefined();
  fs.unlinkSync(other);
  expect(first.document("search_text",file)).toBeUndefined();
  const second=leaseFor(doc);expect(second.document("search_text",file)).toEqual(doc);
  fs.renameSync(dir,moved);
  // Windows directory junction does not require enabling Developer Mode.
  fs.symlinkSync(target,dir,process.platform==="win32"?"junction":"dir");
  try{expect(second.document("search_text",file)).toBeUndefined();}
  finally{if(process.platform==="win32")fs.rmdirSync(dir);else fs.unlinkSync(dir);fs.renameSync(moved,dir);}
  expect(second.document("search_text",file)).toBeUndefined();
  expect(leaseFor(doc).document("search_text",file)).toEqual(doc);
}));

it("observed tool generation revocation survives restoring the identical availability",()=>fixture(root=>{
  const file=path.join(root,"fixture.md");fs.writeFileSync(file,"fixed selected row\nother row\n");
  const doc=selected(file),access=leaseFor(doc);
  expect(access.document("search_text",file)).toEqual(doc);
  recordCommittedToolModeRevocations({search_text:{work:true}},{search_text:{work:false}});
  expect(access.current("search_text")).toBe(false);
  recordCommittedToolModeRevocations({search_text:{work:false}},{search_text:{work:true}});
  expect(access.document("search_text",file)).toBeUndefined();
  expect(access.assertCandidate("search_text",file)).toBe(false);
  expect(leaseFor(doc).document("search_text",file)).toEqual(doc);
}));
it("never turns an exact protected path into an attachment grant",()=>fixture(root=>{
  const file=path.join(root,".env");fs.writeFileSync(file,"synthetic test secret\nother row\n");
  const doc=selected(file),access=leaseFor(doc);
  expect(access.document("search_text",file)).toBeUndefined();
  expect(access.assertCandidate("search_text",file)).toBe(false);
  expect(access.current("search_text")).toBe(false);
}));