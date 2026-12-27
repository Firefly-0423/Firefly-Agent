import { app } from "electron";
import { applyElectronPaths, resolveRuntimeProfile } from "../base/identity/runtime-profile";
import { usesV13DataDirectory } from "../base/identity/data-directory";
import { prepareProductionMigration } from "../base/identity/production-migration-bootstrap";
import { initializeStorageContext } from "../base/storage/storage-context";

// Keep this import first in Main: CJS evaluates preflight before service imports.
const applicationVersion=app.isPackaged?app.getVersion():undefined;
export const runtimeProfile = resolveRuntimeProfile({
  argv: process.argv,
  env: process.env,
  isPackaged: app.isPackaged,
  applicationVersion,
  productionAppData: app.getPath("appData"),
});
const productionMigration=runtimeProfile.kind==="production"&&app.isPackaged&&usesV13DataDirectory(applicationVersion)
  ?prepareProductionMigration({appData:runtimeProfile.appData,appVersion:applicationVersion!,resourcesPath:process.resourcesPath,
    // Load the read-only market verifier only in the actual cold materialization.
    verifyLegacyMarketSkillIds:(source:string)=>(require("../knowledge/skills/external-state") as typeof import("../knowledge/skills/external-state")).verifiedLegacyMarketSkillIds(source),
  }):undefined;
/** Invoked only after actual Main Global ownership and Electron ready. */
export function finishProductionMigrationCredentials(review:Parameters<ReturnType<typeof prepareProductionMigration>["reviewCredentials"]>[0]){
  if(!productionMigration||!app.isReady())throw Error("FIREFLY_MIGRATION_CREDENTIAL_REVIEW");
  return productionMigration.reviewCredentials(review);
}
applyElectronPaths(app, runtimeProfile);
export const storageContext = initializeStorageContext(runtimeProfile);
export const userDataDir = storageContext.dataRoot;
