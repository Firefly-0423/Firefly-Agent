import fs from "node:fs";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {buildMinimalHelperEnv} from "../security/child-process-env";

export const WORKSPACE_RESTART_HELPER="firefly-workspace-restart.exe";

/** Fixed packaged resource; no PATH, executable override or credential environment. */
export function packagedWorkspaceRestartHelper(resourcesPath:string):string{
  if(process.platform!=="win32"||!path.isAbsolute(resourcesPath))throw Error("WORKSPACE_RESTART_NATIVE");
  return path.join(resourcesPath,"bin",WORKSPACE_RESTART_HELPER);
}

export function invokeWorkspaceRestartNative(helper:string,args:readonly string[],input?:Buffer,timeout=5000){
  const identity=()=>{
    const stat=fs.lstatSync(helper,{bigint:true});
    if(!stat.isFile()||stat.nlink!==1n||!stat.ino||path.relative(helper,fs.realpathSync.native(helper))!=="")throw Error("WORKSPACE_RESTART_NATIVE");
    return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
  };
  const before=identity();
  const result=spawnSync(helper,[...args],{windowsHide:true,shell:false,input,timeout,maxBuffer:128*1024,env:buildMinimalHelperEnv()});
  if(result.error||result.signal||identity()!==before)throw Error("WORKSPACE_RESTART_NATIVE");
  return result;
}
