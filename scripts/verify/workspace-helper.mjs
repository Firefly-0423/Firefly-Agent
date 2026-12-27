// Reuse the existing history helper's PE verifier; never execute an unverified artifact here.
import path from "node:path";
import {lstat,realpath,readFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import { fileURLToPath } from "node:url";
import { verifyHelper } from "./history-helpers.mjs";
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export async function verifyWorkspaceHelper(directory = path.join(repoRoot, "native", "target", "release")) {
  try { return await verifyHelper(path.resolve(directory, "firefly-workspace.exe")); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith("History helper ")) {
      throw new Error(error.message.replace(/^History helper /, "Workspace helper "), { cause: error });
    }
    throw error;
  }
}
const restartName="firefly-workspace-restart.exe";
const restartStage=path.join(repoRoot,"native","target","workspace-restart-stage");
export async function verifyWorkspaceRestartHelper(directory=restartStage,expected){
  const helper=path.resolve(directory,restartName);
  const stat=await lstat(helper);
  if(!stat.isFile()||stat.nlink!==1||path.relative(helper,await realpath(helper))!=="")throw Error("Workspace restart helper is not a single-link file");
  const verified=await verifyHelper(helper);
  const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
  const sha256=digest(await readFile(helper));
  if(expected&&sha256!==digest(await readFile(expected)))throw Error("Workspace restart helper package mismatch");
  return {...verified,sha256};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.all([verifyWorkspaceHelper(process.argv[2]),verifyWorkspaceRestartHelper(process.argv[2]??restartStage,process.argv[2]?path.join(restartStage,restartName):undefined)]).then(results=>{for(const result of results)console.log(`[workspace-helper] verified ${result.helperPath} (${result.size} bytes)`);})
    .catch(error => { console.error(`[workspace-helper] ${error.message}`); process.exitCode = 1; });
}
