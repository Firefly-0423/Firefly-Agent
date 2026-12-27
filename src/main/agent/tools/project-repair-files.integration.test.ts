import fs from "node:fs";import os from "node:os";import path from "node:path";import {createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
vi.mock("electron",()=>({app:{isPackaged:false,getAppPath:()=>process.cwd()}}));vi.mock("../../platform/permission/permission",()=>({getCurrentLevel:()=>"full"}));
import {inspectRepairRoot,makeScopedRepairFiles} from "./project-repair-files";
it.runIf(process.platform==="win32")("a readonly witness excludes concurrent editors until the rule commit finishes and rejects a multi-link input",async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"p32-pin-"));try{const file=path.join(root,"note.ts");fs.writeFileSync(file,"const result=1;");const scoped=makeScopedRepairFiles(inspectRepairRoot(root)!,()=>true,"test");
 const stamp=(await scoped.sourceVersion("note.ts"))!;expect(stamp).toBeTruthy();
 const rule=path.join(root,".firefly","learned-rules.md"), body="# Recorded verification\n", digest=createHash("sha256").update(body).digest("hex");
 const witnesses=[{file:"note.ts",version:stamp}];
 let reached=0;
 expect(await scoped.writeRules(body,null,null,digest,witnesses,async()=>{reached++;expect(()=>fs.writeFileSync(file,"const result=2;")).toThrow();return true},async stamp=>/^[a-f0-9]{64}$/.test(stamp))).toBe(true);
 expect(reached).toBe(2);expect(fs.readFileSync(rule,"utf8")).toBe(body);
 expect(await scoped.rulesWitness()).toMatchObject({digest,stamp:scoped.ruleStamp()});
 fs.writeFileSync(file,"const result=2;");
 expect(await scoped.writeRules(body,digest,scoped.ruleStamp(),digest,witnesses,async()=>{throw Error("stale source admitted")},async()=>false)).toBe(false);
 fs.linkSync(file,path.join(root,"user-backup.ts"));expect(await scoped.sourceVersion("note.ts")).toBe(null);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});