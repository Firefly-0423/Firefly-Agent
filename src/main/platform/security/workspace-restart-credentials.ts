import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

import type { RuntimeProfile } from "../../base/identity/runtime-profile";

export type WorkspaceRestartCredentialSlot="active"|"seal";
export interface WorkspaceRestartCredentials {
  get(slot:WorkspaceRestartCredentialSlot):string|null;
  set(slot:WorkspaceRestartCredentialSlot,value:string):void;
  remove(slot:WorkspaceRestartCredentialSlot):void;
}

/** Development candidate only. The native helper is not packaged or reachable from IPC. */
export function createIsolatedWorkspaceRestartCredentials(input:{
  appRoot:string; profile:RuntimeProfile; assertPrimary:()=>boolean;
}):WorkspaceRestartCredentials {
  const { profile }=input;
  if(process.platform!=="win32"||!profile.isolationRoot||profile.kind!=="test"&&profile.kind!=="smoke")throw Error("WORKSPACE_RESTART_ISOLATION_REQUIRED");
  const root=path.resolve(fs.realpathSync.native(profile.userData));
  if(!/^[a-z]:\\/i.test(root))throw Error("WORKSPACE_RESTART_ISOLATION_REQUIRED");
  const isolated=path.resolve(fs.realpathSync.native(profile.isolationRoot));
  const relative=path.relative(isolated,root);
  if(relative===""||relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative))throw Error("WORKSPACE_RESTART_ISOLATION_REQUIRED");
  const stat=fs.statSync(root,{bigint:true});
  if(!stat.isDirectory()||!stat.ino)throw Error("WORKSPACE_RESTART_ISOLATION_REQUIRED");
  const domain=createHash("sha256").update(root.toLowerCase()).digest("hex");
  const helper=path.resolve(input.appRoot,"native","target","release","firefly-workspace-restart.exe");
  const current=()=>{
    if(!input.assertPrimary()||fs.realpathSync.native(profile.userData)!==root)throw Error("WORKSPACE_RESTART_PRIMARY");
    const now=fs.statSync(root,{bigint:true});
    if(now.dev!==stat.dev||now.ino!==stat.ino||!now.isDirectory())throw Error("WORKSPACE_RESTART_PRIMARY");
    const native=fs.lstatSync(helper);
    if(!native.isFile()||native.nlink!==1||path.relative(helper,fs.realpathSync.native(helper))!=="")throw Error("WORKSPACE_RESTART_NATIVE");
  };
  function invoke(op:string,arg:string,value="") {
    current();
    const result=spawnSync(helper,[domain,op,arg],{windowsHide:true,shell:false,encoding:"utf8",input:value,timeout:1500,maxBuffer:1024});
    if(result.error||result.status!==0||result.signal||result.stderr)throw Error("WORKSPACE_RESTART_NATIVE");
    current();
    return result.stdout.trim();
  }
  if(invoke("lock",String(process.pid))!=="locked")throw Error("WORKSPACE_RESTART_PRIMARY");
  return {
    get(slot){
      const reply=invoke("get",slot);
      if(reply==="missing")return null;
      if(!reply.startsWith("value:"))throw Error("WORKSPACE_RESTART_NATIVE");
      return reply.slice(6);
    },
    set(slot,value){if(invoke("set",slot,value)!=="saved")throw Error("WORKSPACE_RESTART_NATIVE");},
    remove(slot){if(invoke("delete",slot)!=="removed")throw Error("WORKSPACE_RESTART_NATIVE");}
  };
}
