import {it,expect,vi} from "vitest";
import fs from "node:fs";import path from "node:path";import os from "node:os";
import {createRunLocalRetrieval} from "./run-local-retrieval";
it("admits only the bound root and the exact selected document, then latches revocation",()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-scope-")), root=path.join(dir,"root");
 try {fs.mkdirSync(root);const doc=path.join(dir,"chosen.md"),other=path.join(dir,"other.md");
  fs.writeFileSync(doc,"selected");fs.writeFileSync(other,"not selected");fs.writeFileSync(path.join(root,"ok.md"),"ok");
  let at=1, active=true;const selected={kind:"document" as const,filePath:doc,name:"chosen.md"};
  const lease=createRunLocalRetrieval({session:"test",mode:"work",currentMode:()=>"work",workspace:{workspaceRoot:root,boundAt:1},liveWorkspace:()=>({workspaceRoot:root,boundAt:at}),documents:()=>active?[selected]:[],available:()=>true});
  expect(lease.assertCandidate("search_text",path.join(root,"ok.md"))).toBe(true);
  expect(lease.assertCandidate("search_text",doc)).toBe(true);
  expect(lease.assertCandidate("search_text",other)).toBe(false);
  expect(lease.assertCandidate("list_dir",dir)).toBe(false);
  fs.writeFileSync(path.join(root,".env"),"test");expect(lease.assertCandidate("search_text",path.join(root,".env"))).toBe(false);
  at=3;active=false;expect(lease.current("search_text")).toBe(false);
 }finally{if(path.dirname(dir)===path.resolve(os.tmpdir())&&path.basename(dir).startsWith("p31-scope-"))fs.rmSync(dir,{recursive:true,force:true});}
});
it("only materializes the original entitled Chat sources and rechecks after awaiting",async()=>{
 let live=true;const doc={kind:"document" as const,filePath:"fixture",name:"fixture"},materialize=vi.fn(async()=>{live=false;return "old-evidence";});
 const lease=createRunLocalRetrieval({session:"chat",mode:"chat",currentMode:()=>"chat",liveWorkspace:()=>undefined,documents:()=>live?[doc]:[],available:()=>true,materialize});
 await expect(lease.queryDocuments("where",2)).rejects.toThrow();expect(materialize).toHaveBeenCalledOnce();
});
