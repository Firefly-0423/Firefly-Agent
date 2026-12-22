import path from "node:path";
import {mkdir,copyFile,rename} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {verifyTextSearchHelper} from "../verify/text-search-helper.mjs";
const root=fileURLToPath(new URL("../../",import.meta.url)), target=path.join(root,"native","target");
if(process.platform!=="win32")throw Error("Windows build required");
execFileSync("cargo",["build","--locked","--offline","--release","--manifest-path",path.join(root,"native","text-search","Cargo.toml"),"--target-dir",target],{cwd:root,windowsHide:true,stdio:"inherit"});
// Cargo hardlinks the release/deps outputs. Stage one regular unshared install file without weakening runtime checks.
const stage=path.join(target,"text-search-stage");await mkdir(stage,{recursive:true});const name="firefly-text-search.exe";const tmp=path.join(stage,randomUUID()+".tmp");
await copyFile(path.join(target,"release",name),tmp);await rename(tmp,path.join(stage,name));console.log(await verifyTextSearchHelper(stage));
