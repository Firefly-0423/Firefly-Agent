import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {gunzipSync} from "node:zlib";
import {fileURLToPath} from "node:url";
import type {FactView} from "../../../shared/memory-contracts";
const fixture=fileURLToPath(new URL("./fixtures/v13-forget/",import.meta.url));
export function restoreV13Fixture(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"f1-v13-")),file=path.join(root,"memory.sqlite");
 try{const meta=JSON.parse(fs.readFileSync(path.join(fixture,"fixture.json"),"utf8")) as {testOnlyKey:string;forgotten:string;active:string;activeHistory:FactView[]};
  fs.writeFileSync(file,gunzipSync(fs.readFileSync(path.join(fixture,"memory.sqlite.gz"))));fs.copyFileSync(path.join(fixture,"memory.sqlite.auth"),file+".auth");
  return {root,file,meta,key:Buffer.from(meta.testOnlyKey,"hex"),close:()=>fs.rmSync(root,{recursive:true,force:true})};
 }catch(e){fs.rmSync(root,{recursive:true,force:true});throw e}
}
