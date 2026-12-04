// Preserve accepted binaries whenever their staged manifest still matches.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCommandSandbox, cachePaths, ensureMxcSource, verifyMxcSource, MXC_LICENSE_BLOB, MXC_LICENSE_SHA256 } from "./command-sandbox.mjs";
import { verifyArtifacts, acceptanceStatus, verifyCommandSandbox } from "../verify/command-sandbox/package.mjs";
import { RECORD_FILE } from "../verify/command-sandbox/unattended-acceptance.mjs";
import { generateCommandSandboxLicenses } from "./command-sandbox-licenses.mjs";

export async function prepareCommandSandbox({ repoRoot, build = buildCommandSandbox, run = spawnSync, log = console.log } = {}) {
  const { stage, checkout } = cachePaths(repoRoot);
  try { await verifyArtifacts(stage); log("command-sandbox stage: reused"); }
  catch { await build({ repoRoot, run, helperOnly: false }); log("command-sandbox stage: built"); }
  const verified = await verifyArtifacts(stage);
  // A valid stage may outlive its checkout. Restore only source in that case;
  // never rebuild accepted binaries just to obtain the licence.
  await ensureMxcSource({ repoRoot, run });
  await verifyMxcSource({ repoRoot, run });
  const license = run("git", ["-C", checkout, "show", `${MXC_LICENSE_BLOB}`], { encoding: null, shell: false, windowsHide: true });
  assertLicense(license);
  await writeFile(path.join(stage, "LICENSE.md"), license.stdout);
  await generateCommandSandboxLicenses({ repoRoot, run });
  const acceptance = await acceptanceStatus(stage, verified.artifacts);
  if (acceptance.status === "stale") await rm(path.join(stage, RECORD_FILE), { force: true });
  await verifyCommandSandbox(stage);
  log(`command-sandbox acceptance: ${acceptance.status} (${acceptance.reason})`);
  return { stage, acceptance };
}

function assertLicense(result) {
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)
    || createHash("sha256").update(result.stdout).digest("hex") !== MXC_LICENSE_SHA256) {
    throw new Error("MXC LICENSE.md does not match the verified pin");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareCommandSandbox().catch(error => { console.error(`command-sandbox preparation failed: ${error.message}`); process.exitCode = 1; });
}
