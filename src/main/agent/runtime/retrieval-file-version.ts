import fs from "node:fs";import path from "node:path";
import {protectedFilePolicy} from "../tools/protected-file-targets";
/** File identity, version and canonical path. An old selection cannot start referring to a replacement. */
export function retrievalFileVersion(file:string,blocked=protectedFilePolicy()):string|undefined{
 try{if(!path.isAbsolute(file)||blocked(file)||path.relative(path.resolve(file),fs.realpathSync.native(file))!=="")return undefined;
 const st=fs.lstatSync(file,{bigint:true});if(!st.isFile()||st.nlink!==1n)return undefined;
 return [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join(":");
 }catch{return undefined;}
}
