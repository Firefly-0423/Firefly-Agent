import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyCuaSupervisor } from "../verify/cua-supervisor.mjs";

const defaultRepoRoot = fileURLToPath(new URL("../../", import.meta.url));

export async function buildCuaSupervisor({
  repoRoot = defaultRepoRoot,
  platform = process.platform,
  run = spawnSync,
} = {}) {
  if (platform !== "win32") {
    throw new Error(`CUA supervisor build requires Windows (current platform: ${platform})`);
  }
  const targetDir = path.join(repoRoot, "native", "target");
  await rm(path.join(targetDir, "release", "firefly-cua-supervisor.exe"), { force: true });
  const result = run(
    "cargo",
    ["build", "--release", "--locked", "--manifest-path", "native/Cargo.toml", "--bin", "firefly-cua-supervisor"],
    {
      cwd: repoRoot,
      shell: false,
      stdio: "inherit",
      env: { ...process.env, CARGO_TARGET_DIR: targetDir },
    },
  );
  if (result.error) {
    throw new Error(`CUA supervisor Cargo launch failed: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new Error(`CUA supervisor Cargo build failed (${result.signal ?? result.status ?? "unknown exit"})`);
  }
  return verifyCuaSupervisor(path.join(targetDir, "release"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildCuaSupervisor()
    .then(result => console.log(`[cua-supervisor] built and verified ${result.helperPath} (${result.size} bytes)`))
    .catch(error => {
      console.error(`[cua-supervisor] ${error.message}`);
      process.exitCode = 1;
    });
}
