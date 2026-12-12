import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyCuaTakeover } from "../verify/cua-takeover.mjs";

const defaultRepoRoot = fileURLToPath(new URL("../../", import.meta.url));

export async function buildCuaTakeover({
  repoRoot = defaultRepoRoot,
  platform = process.platform,
  run = spawnSync,
} = {}) {
  if (platform !== "win32") {
    throw new Error(`CUA takeover build requires Windows (current platform: ${platform})`);
  }
  const targetDir = path.join(repoRoot, "native", "target");
  await rm(path.join(targetDir, "release", "firefly-cua-takeover.exe"), { force: true });
  const result = run(
    "cargo",
    ["build", "--release", "--locked", "--manifest-path", "native/Cargo.toml", "--bin", "firefly-cua-takeover"],
    {
      cwd: repoRoot,
      shell: false,
      stdio: "inherit",
      env: { ...process.env, CARGO_TARGET_DIR: targetDir },
    },
  );
  if (result.error) {
    throw new Error(`CUA takeover Cargo launch failed: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new Error(`CUA takeover Cargo build failed (${result.signal ?? result.status ?? "unknown exit"})`);
  }
  return verifyCuaTakeover(path.join(targetDir, "release"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildCuaTakeover()
    .then(result => console.log(`[cua-takeover] built and verified ${result.helperPath} (${result.size} bytes)`))
    .catch(error => {
      console.error(`[cua-takeover] ${error.message}`);
      process.exitCode = 1;
    });
}
