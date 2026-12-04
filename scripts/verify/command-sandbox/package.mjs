// Packaging checks only: never execute the helper or qualify this machine.
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cachePaths, currentHelperInputs, readManifest, sha256File, MXC_COMMIT, MXC_REPO_URL, MXC_LICENSE_SHA256,
  MANIFEST_SCHEMA, HELPER_FILE, MXC_LIBRARY_FILE } from "../../build/command-sandbox.mjs";
import { makeRecord, RECORD_FILE } from "./unattended-acceptance.mjs";
import { verifyCommandSandboxLicenses, assertSameCrateSets } from "../../build/command-sandbox-licenses.mjs";
import { crateSets, readBuildInputs, readLinkedPackages } from "../../build/command-sandbox-inputs.mjs";
import { MXC_TARGET } from "../../build/command-sandbox.mjs";

const defaultRepoRoot = fileURLToPath(new URL("../../../", import.meta.url));

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
export async function verifyArtifacts(directory) {
  const manifest = await readManifest(directory);
  assert(isRecord(manifest) && manifest.schema === MANIFEST_SCHEMA && isRecord(manifest.mxc) && Array.isArray(manifest.artifacts), "invalid command-sandbox manifest");
  assert.equal(manifest.mxc.commit, MXC_COMMIT, "manifest MXC commit mismatch");
  assert.equal(manifest.mxc.repository, MXC_REPO_URL, "manifest MXC repository mismatch");
  const artifacts = {};
  assert.deepEqual(manifest.artifacts.map(a => a?.name).sort(), [HELPER_FILE, MXC_LIBRARY_FILE].sort(), "manifest must contain exactly the helper and DLL");
  for (const entry of manifest.artifacts) {
    const file = path.join(directory, entry.name);
    const info = await stat(file);
    assert(info.isFile(), `${entry.name} is not a file`);
    assert.equal(info.size, entry.size, `${entry.name} size mismatch`);
    artifacts[entry.name] = await sha256File(file);
    assert.equal(artifacts[entry.name], entry.sha256, `${entry.name} SHA-256 mismatch`);
  }
  return { manifest, artifacts };
}

export async function acceptanceStatus(directory, artifacts) {
  let record;
  try { record = JSON.parse(await readFile(path.join(directory, RECORD_FILE), "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return { status: "missing", reason: "no acceptance record" };
    if (error instanceof SyntaxError) return { status: "stale", reason: "invalid acceptance JSON" };
    throw error;
  }
  try {
    // Reuse the acceptance writer's full matrix and pin validation. Never substitute
    // packaging-machine Windows facts for the build recorded on the acceptance machine.
    const expected = makeRecord(record);
    for (const key of ["schema", "policyVersion", "rootBindingVersion"]) assert.equal(record[key], expected[key], `${key} mismatch`);
    assert(typeof record.timestamp === "string" && Number.isFinite(Date.parse(record.timestamp)), "invalid timestamp");
    for (const name of [HELPER_FILE, MXC_LIBRARY_FILE]) assert.equal(record.artifacts[name], artifacts[name], `${name} acceptance hash mismatch`);
    return { status: "valid", reason: "record matches staged artifacts and qualification matrix" };
  } catch (error) {
    // Keep the log to one line, without echoing record content or machine paths.
    return { status: "stale", reason: error instanceof assert.AssertionError ? "acceptance contract or artifact mismatch" : "invalid acceptance structure" };
  }
}

/**
 * Evidence that the staged helper was built from the sources in this repository: the recorded fingerprint must equal
 * the one computed now, and the recorded crate sets must equal the linked crates cargo reports offline.
 */
export async function verifyBuildInputs(directory, { repoRoot = defaultRepoRoot, run = spawnSync } = {}) {
  const record = await readBuildInputs(directory);
  const current = currentHelperInputs({ repoRoot, run });
  assert.equal(record.dirty, false, "command-sandbox helper was built from uncommitted native sources");
  assert.equal(current.dirty, false, "native helper sources have uncommitted changes");
  assert.equal(record.fingerprint, current.fingerprint, "command-sandbox build inputs fingerprint mismatch: the helper was not built from the current native sources and toolchain");
  const crates = crateSets(readLinkedPackages({ repoRoot, checkout: cachePaths(repoRoot).checkout, target: MXC_TARGET, run }));
  assertSameCrateSets(record.crates, crates, "build inputs crate set");
  return { record, current, crates };
}

export async function verifyCommandSandbox(directory = cachePaths().stage, { repoRoot = defaultRepoRoot, run = spawnSync } = {}) {
  const verified = await verifyArtifacts(directory);
  assert.equal(await sha256File(path.join(directory, "LICENSE.md")), MXC_LICENSE_SHA256, "LICENSE.md SHA-256 mismatch");
  const inputs = await verifyBuildInputs(directory, { repoRoot, run });
  await verifyCommandSandboxLicenses(directory, { repoRoot, run, expected: inputs.crates });
  const acceptance = await acceptanceStatus(directory, verified.artifacts);
  assert.notEqual(acceptance.status, "stale", `command-sandbox acceptance: stale (${acceptance.reason})`);
  return { ...verified, acceptance, buildInputs: inputs.record };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyCommandSandbox(process.argv[2] ? path.resolve(process.argv[2]) : undefined)
    .then(({ acceptance }) => console.log(`command-sandbox verified; command-sandbox acceptance: ${acceptance.status} (${acceptance.reason})`))
    .catch(error => { console.error(`command-sandbox verification failed: ${error.message}`); process.exitCode = 1; });
}
