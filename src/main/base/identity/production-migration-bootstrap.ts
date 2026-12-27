import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import { FIREFLY_DATA_DIRECTORY, FIREFLY_V13_DATA_DIRECTORY } from "./data-directory";
import { migrateFireflyDataDirectorySync,finalizeMigratedCredentialReview,verifiedMigrationBackup } from "./data-migration";
import { invokeWorkspaceRestartNative, packagedWorkspaceRestartHelper } from "./workspace-restart-native";

/** Runs synchronously before Electron ready, before setting either real Chromium path. */
export function prepareProductionMigration(input:{appData:string;appVersion:string;resourcesPath:string;verifyLegacyMarketSkillIds?(source:string):readonly string[]}) {
  const root=fs.realpathSync.native(input.appData);
  if(path.relative(root,input.appData)!=="")throw Error("FIREFLY_MIGRATION_ROOT_INVALID");
  const helper=packagedWorkspaceRestartHelper(input.resourcesPath),source=path.join(root,FIREFLY_DATA_DIRECTORY);
  const use=(op:string,bytes:Buffer):Buffer=>{
    const reply=invokeWorkspaceRestartNative(helper,["migration",op],bytes);
    if(reply.status!==0||reply.stderr.length||!reply.stdout.length)throw Error("FIREFLY_MIGRATION_PROTECTION_UNAVAILABLE");
    return reply.stdout;
  };
  const stamp=(file:string,directory:boolean)=>{
    const stat=fs.lstatSync(file,{bigint:true});
    if(stat.isSymbolicLink()||!stat.ino||(directory?!stat.isDirectory():!stat.isFile()||stat.nlink!==1n)||path.relative(file,fs.realpathSync.native(file))!=="")
      throw Error("FIREFLY_MIGRATION_LEGACY_IN_USE");
    return [stat.dev,stat.ino].join(":");
  };
  const protection={seal:(bytes:Buffer)=>use("protect",bytes),unseal:(bytes:Buffer)=>use("unprotect",bytes)};
  let lease:{root:string;lock:string}|undefined;
  const result=migrateFireflyDataDirectorySync({
    appData:root,appVersion:input.appVersion,platform:process.platform,
    protection,
    verifyLegacyMarketSkillIds:input.verifyLegacyMarketSkillIds,
    claimMigration(){
      const digest=createHash("sha256").update(root.toLowerCase()).digest("hex");
      const reply=invokeWorkspaceRestartNative(helper,["migration","claim",digest,String(process.pid)]);
      if(reply.status!==0||reply.stderr.length||reply.stdout.toString("utf8").trim()!=="locked")throw Error("FIREFLY_MIGRATION_BUSY");
    },
    verifyCredentialKey(bytes){
      const reply=invokeWorkspaceRestartNative(helper,["migration","verify-chromium-key"],bytes);
      if(reply.status===1)return false;
      return reply.status===0&&!reply.stderr.length&&reply.stdout.toString("utf8").trim()==="valid";
    },
    assertQuiescent(){
      const lock=path.join(source,"lockfile");
      if(!lease){
        const identity=stamp(source,true);
        const reply=invokeWorkspaceRestartNative(helper,["migration","lock",String(process.pid),source]);
        if(reply.status!==0||reply.stderr.length||reply.stdout.toString("utf8").trim()!=="locked")
          throw Error("FIREFLY_MIGRATION_LEGACY_IN_USE");
        lease={root:identity,lock:stamp(lock,false)};
      }
      // The native handle remains in this precise process, not the short-lived helper.
      if(stamp(source,true)!==lease.root||stamp(lock,false)!==lease.lock)throw Error("FIREFLY_MIGRATION_LEGACY_IN_USE");
    }
  });
  if(result.status==="legacy-version"||path.relative(result.target,path.join(root,FIREFLY_V13_DATA_DIRECTORY))!=="")throw Error("FIREFLY_MIGRATION_TARGET");
  return {...result,
    reviewCredentials:(review:Parameters<typeof finalizeMigratedCredentialReview>[0]["review"])=>
      finalizeMigratedCredentialReview({appData:root,protection,review}),
    backupForRecovery:()=>verifiedMigrationBackup({appData:root,protection})
  };
}
