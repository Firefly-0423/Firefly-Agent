import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {gunzipSync} from "node:zlib";
import {fileURLToPath} from "node:url";
import type {FactView,SourceRef} from "../../../shared/memory-contracts";
export function restoreV13Fixture(name:"v13-forget"|"v13-mixed-forget"|"v13-natural-corrected-forget"="v13-forget"){
 const fixture=fileURLToPath(new URL("./fixtures/"+name+"/",import.meta.url));
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"f1-v13-")),file=path.join(root,"memory.sqlite");
 try{const meta=JSON.parse(fs.readFileSync(path.join(fixture,"fixture.json"),"utf8")) as {testOnlyKey:string;forgotten:string;active:string;activeHistory:FactView[];oldEvidenceSource?:SourceRef;independent?:string};
  fs.writeFileSync(file,gunzipSync(fs.readFileSync(path.join(fixture,"memory.sqlite.gz"))));fs.copyFileSync(path.join(fixture,"memory.sqlite.auth"),file+".auth");
  return {root,file,meta,key:Buffer.from(meta.testOnlyKey,"hex"),close:()=>fs.rmSync(root,{recursive:true,force:true})};
 }catch(e){fs.rmSync(root,{recursive:true,force:true});throw e}
}
