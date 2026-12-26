import { realpathSync,statSync } from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";

interface Source {
  root:string;readBinding:()=>{workspaceRoot:string;bindingId?:string}|undefined;
  readGrant:()=>object|undefined;active:()=>boolean;visible:()=>boolean;
}
function physical(root:string):string|undefined {
  if(!path.isAbsolute(root) || (process.platform==="win32" && !/^[a-z]:[\\/]/i.test(root)))return;
  const real=realpathSync.native(root);
  if(process.platform==="win32" && !/^[a-z]:[\\/]/i.test(real))return;
  const identity=statSync(real,{bigint:true});
  if(!identity.isDirectory() || !identity.ino || identity.birthtimeNs<=0n)return;
  return createHash("sha256").update(JSON.stringify([process.platform==="win32"?real.toLowerCase():real,
    String(identity.dev),String(identity.ino),String(identity.birthtimeNs)])).digest("hex");
}

/** Host-only, observation not authority. An unsupported/remote root or failed predicate never shows a current result. */
export function captureCodeBinding(s:Source) {
  try{
    const binding=s.readBinding(),grant=s.readGrant();
    if(!s.active() || !s.visible() || !binding?.bindingId || !grant || !binding.workspaceRoot || !s.root)return;
    const rootKey=physical(s.root);
    if(!rootKey || physical(binding.workspaceRoot)!==rootKey)return;
    const bindingId=binding.bindingId;
    let retired=false;
    const visible=()=>{
      if(retired)return false;
      try{
        const current=s.readBinding();
        if(!current || current.bindingId!==bindingId || s.readGrant()!==grant || physical(current.workspaceRoot)!==rootKey){
          retired=true;return false;
        }
        return s.visible();
      } catch {retired=true;return false}
    };
    return Object.freeze({rootKey,bindingId,visible,live:()=>{try{return s.active() && visible()}catch{return false}}});
  } catch{return}
}
