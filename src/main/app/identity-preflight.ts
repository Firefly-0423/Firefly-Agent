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
if(runtimeProfile.kind==="production"&&app.isPackaged&&usesV13DataDirectory(applicationVersion)){
  prepareProductionMigration({appData:runtimeProfile.appData,appVersion:applicationVersion!,resourcesPath:process.resourcesPath});
}
applyElectronPaths(app, runtimeProfile);
export const storageContext = initializeStorageContext(runtimeProfile);
export const userDataDir = storageContext.dataRoot;
