import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { FIREFLY_V13_DATA_DIRECTORY } from "../../base/identity/data-directory";
import { invokeWorkspaceRestartNative, packagedWorkspaceRestartHelper, WORKSPACE_RESTART_HELPER } from "../../base/identity/workspace-restart-native";
import type { RuntimeProfile } from "../../base/identity/runtime-profile";

export type WorkspaceRestartCredentialSlot="active"|"seal";
export interface WorkspaceRestartCredentials {
  get(slot:WorkspaceRestartCredentialSlot):string|null;
  set(slot:WorkspaceRestartCredentialSlot,value:string):void;
  remove(slot:WorkspaceRestartCredentialSlot):void;
}

type Input={profile:RuntimeProfile;assertPrimary:()=>boolean};
function credentials(input:Input,helper:string,production:boolean):WorkspaceRestartCredentials {
  const {profile}=input;
  if(process.platform!=="win32")throw Error("WORKSPACE_RESTART_PLATFORM");
  const root=path.resolve(fs.realpathSync.native(profile.userData));
  if(!/^[a-z]:\\/i.test(root))throw Error("WORKSPACE_RESTART_ROOT");
  const stat=fs.statSync(root,{bigint:true});
  if(!stat.isDirectory()||!stat.ino)throw Error("WORKSPACE_RESTART_ROOT");
  const digest=createHash("sha256").update(root.toLowerCase()).digest("hex");
  const domain=(production?"production:":"")+digest;
  const current=()=>{
    if(!input.assertPrimary()||fs.realpathSync.native(profile.userData)!==root)throw Error("WORKSPACE_RESTART_PRIMARY");
    const now=fs.statSync(root,{bigint:true});
    if(now.dev!==stat.dev||now.ino!==stat.ino||!now.isDirectory())throw Error("WORKSPACE_RESTART_PRIMARY");
  };
  function invoke(op:string,arg:string,value=""){
    current();
    const result=invokeWorkspaceRestartNative(helper,[domain,op,arg],Buffer.from(value),1500);
    if(result.status!==0||result.stderr.length)throw Error(op==="lock"?"WORKSPACE_RESTART_PRIMARY":"WORKSPACE_RESTART_NATIVE");
    current();
    return result.stdout.toString("utf8").trim();
  }
  // Global process-lifetime claim must succeed before the transcript owner
  // rotates its actual epoch; no stale contender can alter SQLite first.
  if(invoke("lock",String(process.pid))!=="locked")throw Error("WORKSPACE_RESTART_PRIMARY");
  return {
    get(slot){const reply=invoke("get",slot);if(reply==="missing")return null;
      if(!reply.startsWith("value:"))throw Error("WORKSPACE_RESTART_NATIVE");return reply.slice(6);},
    set(slot,value){if(invoke("set",slot,value)!=="saved")throw Error("WORKSPACE_RESTART_NATIVE");},
    remove(slot){if(invoke("delete",slot)!=="removed")throw Error("WORKSPACE_RESTART_NATIVE");}
  };
}

/** Unpackaged explicit test/smoke candidate retains its separate credential namespace. */
export function createIsolatedWorkspaceRestartCredentials(input:Input & {appRoot:string}):WorkspaceRestartCredentials {
  const {profile}=input;
  if(!profile.isolationRoot||profile.kind!=="test"&&profile.kind!=="smoke")throw Error("WORKSPACE_RESTART_ISOLATION_REQUIRED");
  const root=path.resolve(fs.realpathSync.native(profile.userData));
  const parent=path.resolve(fs.realpathSync.native(profile.isolationRoot)),relative=path.relative(parent,root);
  if(!relative||relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative))throw Error("WORKSPACE_RESTART_ISOLATION_REQUIRED");
  return credentials(input,path.resolve(input.appRoot,"native","target","release",WORKSPACE_RESTART_HELPER),false);
}

/** Only the packaged 1.3 canonical profile. No flag, renderer path, or old-profile fallback. */
export function createPackagedWorkspaceRestartCredentials(input:Input & {resourcesPath:string}):WorkspaceRestartCredentials{
  const {profile}=input;
  if(profile.kind!=="production"||profile.isolationRoot)throw Error("WORKSPACE_RESTART_ROOT");
  const appData=fs.realpathSync.native(profile.appData),expected=path.join(appData,FIREFLY_V13_DATA_DIRECTORY);
  if(path.relative(expected,profile.userData)!==""||path.relative(expected,fs.realpathSync.native(profile.userData))!=="")
    throw Error("WORKSPACE_RESTART_ROOT");
  return credentials(input,packagedWorkspaceRestartHelper(input.resourcesPath),true);
}
