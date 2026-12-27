import {it,expect,vi} from "vitest";
import fs from "node:fs";import path from "node:path";import os from "node:os";
import {fixtureWorkspace,fixtureAttachments} from "../../features/sessions/retrieval-fixture-grants.test-support";
import {createRunLocalRetrieval,workspaceBindingEpochReader} from "./run-local-retrieval";

it("does not issue a workspace epoch reader for a runtime without a desktop binding owner",()=>{
 expect(workspaceBindingEpochReader()).toBeUndefined();
 expect(workspaceBindingEpochReader({})).toBeUndefined();
});
it("admits only the bound root and the exact selected document, then latches revocation",()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-scope-")), root=path.join(dir,"root");
 try {fs.mkdirSync(root);const doc=path.join(dir,"chosen.md"),other=path.join(dir,"other.md");
  fs.writeFileSync(doc,"selected");fs.writeFileSync(other,"not selected");fs.writeFileSync(path.join(root,"ok.md"),"ok");
  let at=1, active=true;const selected={kind:"document" as const,filePath:doc,name:"chosen.md"};
  const lease=createRunLocalRetrieval({session:"test",mode:"work",currentMode:()=>"work",workspaceAuthority:fixtureWorkspace("test","work",root),workspaceCurrent:()=>at===1,attachmentGrant:fixtureAttachments("test",()=>active?[selected]:[]),available:()=>true});
  expect(lease.assertCandidate("search_text",path.join(root,"ok.md"))).toBe(true);
  expect(lease.assertCandidate("search_text",doc)).toBe(true);
  expect(lease.assertCandidate("search_text",other)).toBe(false);
  expect(lease.assertCandidate("list_dir",dir)).toBe(false);
  fs.writeFileSync(path.join(root,".env"),"test");expect(lease.assertCandidate("search_text",path.join(root,".env"))).toBe(false);
  at=3;active=false;expect(lease.current("search_text")).toBe(false);
 }finally{if(path.dirname(dir)===path.resolve(os.tmpdir())&&path.basename(dir).startsWith("p31-scope-"))fs.rmSync(dir,{recursive:true,force:true});}
});
it("only materializes the original entitled Chat sources and rechecks after awaiting",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-loop-"));try{const file=path.join(dir,"fixture.md");fs.writeFileSync(file,"synthetic");
 let live=true;const doc={kind:"document" as const,filePath:file,name:"fixture"},materialize=vi.fn(async()=>{live=false;return "old-evidence";});
 const lease=createRunLocalRetrieval({session:"chat",mode:"chat",currentMode:()=>"chat",attachmentGrant:fixtureAttachments("chat",()=>live?[doc]:[]),available:()=>true,materialize});
 await expect(lease.queryDocuments("where",2)).rejects.toThrow();expect(materialize).toHaveBeenCalledOnce();}finally{fs.rmSync(dir,{recursive:true,force:true})}
});

it("does not return replaced/dropped attachments while a second authorized document is still present",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-doc-"));try{
  const docs=["A.md","B.md"].map(name=>({kind:"document" as const,name,filePath:path.join(dir,name)}));for(const d of docs)fs.writeFileSync(d.filePath,d.name);
  let current=docs;const lease=createRunLocalRetrieval({session:"s",mode:"chat",currentMode:()=>"chat",attachmentGrant:fixtureAttachments("s",()=>current),available:()=>true,materialize:async d=>{current=[docs[1]];return d.name}});
  await expect(lease.queryDocuments("one",2)).rejects.toThrow();current=docs;fs.renameSync(docs[0].filePath,docs[0].filePath+".old");fs.writeFileSync(docs[0].filePath,"different");
  expect(lease.assertCandidate("imported_docs",docs[0].filePath)).toBe(false);
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});

it("rejects a replaced workspace binding even when the path and time match",()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"p31-binding-id-"));
 try{
  const initial={workspaceRoot:root,boundAt:1,bindingId:"binding-one"};
  let live={...initial};
  const lease=createRunLocalRetrieval({session:"one",mode:"work",currentMode:()=>"work",workspaceAuthority:fixtureWorkspace("one","work",root),workspaceCurrent:()=>live.bindingId===initial.bindingId,available:()=>true});
  expect(lease.assertCandidate("list_dir",root)).toBe(true);
  live={...initial,bindingId:"binding-two"};
  expect(lease.assertCandidate("list_dir",root)).toBe(false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
