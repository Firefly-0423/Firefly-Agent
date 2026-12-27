import { spawnSync } from "node:child_process";
import { rm,mkdir,realpath,copyFile,constants } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyHelper } from "../verify/history-helpers.mjs";
import { verifyWorkspaceHelper,verifyWorkspaceRestartHelper } from "../verify/workspace-helper.mjs";
const defaultRepoRoot = fileURLToPath(new URL("../../", import.meta.url));
export async function buildWorkspaceHelper({ repoRoot = defaultRepoRoot, platform = process.platform, run = spawnSync } = {}) {
  if (platform !== "win32") throw new Error(`Workspace helper build requires Windows (current platform: ${platform})`);
  const targetDir = path.join(repoRoot, "native", "target");
  const release=path.join(targetDir,"release"),restartName="firefly-workspace-restart.exe",restart=path.join(release,restartName);
  const stage=path.join(targetDir,"workspace-restart-stage");
  await mkdir(stage,{recursive:true});
  if(path.relative(stage,await realpath(stage))!=="")throw Error("Workspace restart staging path is not owned");
  const staged=path.join(stage,restartName);
  await rm(path.join(release,"firefly-workspace.exe"),{force:true});
  await rm(restart,{force:true});
  await rm(staged,{force:true});
  const result = run("cargo", ["build", "--release", "--locked", "--manifest-path", "native/Cargo.toml",
    "--features", "workspace-handle,workspace-restart", "--bin", "firefly-workspace","--bin","firefly-workspace-restart"], {
    cwd: repoRoot, shell: false, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: targetDir },
  });
  if (result.error) throw new Error(`Workspace Cargo launch failed: ${result.error.message}`, { cause: result.error });
  if (result.status !== 0) throw new Error(`Workspace Cargo build failed (${result.signal ?? result.status ?? "unknown exit"})`);
  const workspace=await verifyWorkspaceHelper(release);
  await verifyHelper(restart);
  // Cargo uses hardlinked release/deps artifacts. Independent publication must be a single-link byte copy.
  await copyFile(restart,staged,constants.COPYFILE_EXCL);
  return {...workspace,restart:await verifyWorkspaceRestartHelper(stage,restart)};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildWorkspaceHelper().then(result => console.log(`[workspace-helper] built and verified ${result.helperPath} (${result.size} bytes)`))
    .catch(error => { console.error(`[workspace-helper] ${error.message}`); process.exitCode = 1; });
}
