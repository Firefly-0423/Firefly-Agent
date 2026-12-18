// Preserve accepted binaries whenever their staged manifest still matches.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CommandSandboxBuildError, buildCommandSandbox, cachePaths, currentHelperInputs, ensureMxcSource, verifyMxcSource, MXC_LICENSE_BLOB, MXC_LICENSE_SHA256, MXC_TARGET } from "./command-sandbox.mjs";
import { verifyArtifacts, acceptanceStatus, verifyCommandSandbox } from "../verify/command-sandbox/package.mjs";
import { RECORD_FILE } from "../verify/command-sandbox/unattended-acceptance.mjs";
import { generateCommandSandboxLicenses } from "./command-sandbox-licenses.mjs";
import { prefetchLockedSandboxCrates, readBuildInputs, readLinkedPackages } from "./command-sandbox-inputs.mjs";

const defaultRepoRoot = fileURLToPath(new URL("../../", import.meta.url));

const prefetchSourceErrorCodes = new Set([
  "source-clone-failed", "source-checkout-failed", "source-verification-failed", "source-pin-mismatch",
  "source-origin-mismatch", "source-not-clean", "source-license-mismatch",
]);

export async function prefetchCommandSandboxDependencies({ repoRoot = defaultRepoRoot, run = spawnSync } = {}) {
  let checkout;
  try {
    await ensureMxcSource({ repoRoot, run });
    ({ checkout } = await verifyMxcSource({ repoRoot, run }));
  } catch (error) {
    // The new CI entrypoint must not expose raw launch messages or credentials in an unexpected origin URL.
    const code = error instanceof CommandSandboxBuildError && prefetchSourceErrorCodes.has(error.code)
      ? error.code : "source-preflight-failed";
    throw new CommandSandboxBuildError(code, "Command sandbox source preflight failed (" + code + ").");
  }
  prefetchLockedSandboxCrates({ repoRoot, checkout, run });
  // Reject an incomplete cache before starting the NSIS build (same gate as packaging).
  readLinkedPackages({ repoRoot, checkout, target: MXC_TARGET, run });
}

/**
 * Reuse needs verified artifacts and build-input evidence equal to the repository now. Valid MXC DLL bytes are never
 * rebuilt for a helper-only difference.
 */
async function stageDecision({ repoRoot, stage, run }) {
  try { await verifyArtifacts(stage); }
  catch { return { action: "build", reason: "staged artifacts missing or invalid" }; }
  const current = currentHelperInputs({ repoRoot, run });
  // Packaging must be traceable to committed sources; a dirty tree cannot be fingerprinted.
  if (current.dirty) throw new Error("native helper sources have uncommitted changes; commit or stash them before packaging");
  let recorded;
  try { recorded = await readBuildInputs(stage); }
  catch { return { action: "helper", reason: "build inputs record missing or invalid" }; }
  if (recorded.dirty) return { action: "helper", reason: "recorded helper build used uncommitted native sources" };
  if (recorded.fingerprint !== current.fingerprint) return { action: "helper", reason: "helper build inputs changed" };
  return { action: "reuse" };
}

export async function prepareCommandSandbox({ repoRoot, build = buildCommandSandbox, run = spawnSync, log = console.log } = {}) {
  const { stage, checkout } = cachePaths(repoRoot);
  const decision = await stageDecision({ repoRoot, stage, run });
  if (decision.action === "helper") {
    // The stage may outlive its checkout; helper-only builds still verify the pinned source.
    await ensureMxcSource({ repoRoot, run });
    await build({ repoRoot, run, helperOnly: true });
    log(`command-sandbox stage: rebuilt helper (${decision.reason})`);
  } else if (decision.action === "build") {
    await build({ repoRoot, run, helperOnly: false });
    log(`command-sandbox stage: built (${decision.reason})`);
  } else log("command-sandbox stage: reused");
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
  await verifyCommandSandbox(stage, { repoRoot, run });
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
  const prefetchOnly = process.argv[2] === "--prefetch-locked-dependencies";
  const prepare = prefetchOnly ? prefetchCommandSandboxDependencies : prepareCommandSandbox;
  prepare().catch(error => { console.error(`command-sandbox preparation failed: ${error.message}`); process.exitCode = 1; });
}
