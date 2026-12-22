import {it,expect} from "vitest";
import fs from "node:fs";import os from "node:os";import path from "node:path";
import {worldbookRunEvidence} from "./worldbook-run-evidence";
it("projects a real current book only into its session and retires an old file selection",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p31-book-"));try{
  const file=path.join(dir,"book.md");fs.writeFileSync(file,"## Moon\n- 常驻: yes\n\nordinary <paper> passage");
  const resolver=worldbookRunEvidence(()=>dir,"moon","",s=>s==="A");
  const target={accountKey:"one",actorKey:"human",sessionId:"A",projectKey:null,runId:"run",modelProfileId:"p",grantEpoch:2,assertCurrent(){}};
  const [permit]=await resolver(target,new AbortController().signal);expect(permit.atSend()).toEqual({role:"user",content:expect.stringContaining("&lt;paper&gt;")});
  expect(await resolver({...target,sessionId:"other"},new AbortController().signal)).toEqual([]);
  fs.renameSync(file,path.join(dir,"archived"));expect(permit.atSend()).toBeNull();
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
