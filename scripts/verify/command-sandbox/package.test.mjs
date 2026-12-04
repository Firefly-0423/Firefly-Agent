import assert from "node:assert/strict";
import test from "node:test";
import { writeFile, rm, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixture } from "../../build/command-sandbox-package-fixture.mjs";
import { verifyCommandSandbox } from "./package.mjs";
import { verifyCommandSandboxLicenses } from "../../build/command-sandbox-licenses.mjs";

for (const acceptance of [false, true]) test(`verify accepts intact artifacts and licence with acceptance ${acceptance ? "present" : "missing"}`, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.stage, "LICENSE.md"), f.license);
  if (acceptance) await writeFile(path.join(f.stage, "unattended-acceptance.json"), JSON.stringify(f.record));
  const result = await verifyCommandSandbox(f.stage, f.options);
  assert.deepEqual(result.manifest, f.manifest);
  assert.deepEqual(result.artifacts, f.record.artifacts);
  assert.equal(result.acceptance.status, acceptance ? "valid" : "missing");
});

async function editJson(file, change) {
  const value = JSON.parse(await readFile(file, "utf8"));
  change(value);
  await writeFile(file, JSON.stringify(value));
}
const editInputs = (f, change) => editJson(path.join(f.stage, "command-sandbox-build-inputs.json"), change);
const editIndex = (f, change) => editJson(path.join(f.stage, "third-party-licenses.json"), change);

// cargo metadata that reports one more linked crate than the stage's evidence knows.
const withGamma = run => (command, args, options) => {
  const result = run(command, args, options);
  if (command !== "cargo") return result;
  const metadata = JSON.parse(result.stdout);
  metadata.packages.push({ id: "gamma", name: "gamma", version: "2.0.0", license: "MIT", repository: null, manifest_path: "unused" });
  metadata.resolve.nodes[0].deps.push({ pkg: "gamma", dep_kinds: [{ kind: null }] });
  metadata.resolve.nodes.push({ id: "gamma", deps: [] });
  return { ...result, stdout: JSON.stringify(metadata) };
};

test("a crate that cargo links but both the licence index and its text omit fails verification by name", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.stage, "LICENSE.md"), f.license);
  assert(!(await readFile(path.join(f.stage, "THIRD_PARTY_LICENSES.txt"), "utf8")).includes("gamma"));
  const run = withGamma(f.options.run);
  await assert.rejects(verifyCommandSandboxLicenses(f.stage, { repoRoot: f.root, run }), /licence index crate set differs for firefly-command-host.exe: missing gamma@2.0.0; extra none/);
  await assert.rejects(verifyCommandSandbox(f.stage, { repoRoot: f.root, run }), /build inputs crate set differs for firefly-command-host.exe: missing gamma@2.0.0/);
});

test("the licence check recomputes the crate set itself when none is supplied", async t => {
  const f = await fixture(t);
  await verifyCommandSandboxLicenses(f.stage, { repoRoot: f.root, run: f.options.run });
  assert.deepEqual(f.calls.filter(([command]) => command === "cargo").map(([, args]) => args[0]), ["metadata", "metadata"]);
});

for (const [name, mutate, message] of [
  ["same-size tampered DLL", f => writeFile(path.join(f.stage, "mxc_ffi.dll"), "Xxc_ffi.dll"), /mxc_ffi.dll SHA-256 mismatch/],
  ["wrong artifact size", f => writeFile(path.join(f.stage, "firefly-command-host.exe"), "short"), /size mismatch/],
  ["missing LICENSE", f => rm(path.join(f.stage, "LICENSE.md")), /ENOENT/],
  ["tampered LICENSE", f => writeFile(path.join(f.stage, "LICENSE.md"), "wrong"), /LICENSE.md SHA-256 mismatch/],
  ["missing crate licences", f => rm(path.join(f.stage, "THIRD_PARTY_LICENSES.txt")), /ENOENT/],
  ["empty crate licences", f => writeFile(path.join(f.stage, "THIRD_PARTY_LICENSES.txt"), "  \n"), /THIRD_PARTY_LICENSES.txt is empty/],
  ["missing crate entry", f => writeFile(path.join(f.stage, "THIRD_PARTY_LICENSES.txt"), "other crate\n"), /missing licence entry for alpha@1.0.0/],
  ["missing crate index", f => rm(path.join(f.stage, "third-party-licenses.json")), /ENOENT/],
  ["missing build inputs", f => rm(path.join(f.stage, "command-sandbox-build-inputs.json")), /ENOENT/],
  ["malformed build inputs", f => writeFile(path.join(f.stage, "command-sandbox-build-inputs.json"), "{}"), /invalid command-sandbox-build-inputs.json/],
  ["changed native source blob", f => { f.native.listing = f.native.listing.replace("2222222222222222222222222222222222222222", "3333333333333333333333333333333333333333"); }, /build inputs fingerprint mismatch/],
  ["changed rustc version", f => { f.native.rustc = "rustc 2.0.0 (test)"; }, /build inputs fingerprint mismatch/],
  ["native sources dirtied after the build", f => { f.native.status = " M native/src/main.rs\n"; }, /native helper sources have uncommitted changes/],
  ["helper recorded as built from a dirty tree", f => editInputs(f, record => { record.dirty = true; }), /helper was built from uncommitted native sources/],
  ["build inputs missing a linked crate", f => editInputs(f, record => { record.crates["mxc_ffi.dll"] = []; }), /build inputs crate set differs for mxc_ffi.dll: missing alpha@1.0.0; extra none/],
  ["build inputs with an extra crate", f => editInputs(f, record => { record.crates["firefly-command-host.exe"].push("ghost@9.9.9"); }), /build inputs crate set differs for firefly-command-host.exe: missing none; extra ghost@9.9.9/],
  ["licence index with an extra crate", f => editIndex(f, index => { index.packages.push({ name: "ghost", version: "9.9.9", binaries: ["firefly-command-host.exe", "mxc_ffi.dll"], files: [{ file: "LICENSE", text: "0" }] }); }), /licence index crate set differs for firefly-command-host.exe: missing none; extra ghost@9.9.9/],
  ["licence index with mismatched binaries", f => editIndex(f, index => { index.packages[0].binaries = ["mxc_ffi.dll"]; }), /licence index crate set differs for firefly-command-host.exe: missing alpha@1.0.0; extra none/],
  ["removed full licence text", async f => {
    const file = path.join(f.stage, "THIRD_PARTY_LICENSES.txt");
    await writeFile(file, (await readFile(file, "utf8")).replace("Full alpha licence", ""));
  }, /THIRD_PARTY_LICENSES.txt SHA-256 mismatch/],
  ["wrong pin", f => { f.manifest.mxc.commit = "wrong"; }, /MXC commit mismatch/],
  ["wrong repository", f => { f.manifest.mxc.repository = "other"; }, /MXC repository mismatch/],
  ["extra artifact path", f => { f.manifest.artifacts.push({ name: "../other" }); }, /exactly the helper and DLL/],
  ["mismatched record", f => { f.record.artifacts["mxc_ffi.dll"] = "0".repeat(64); }, /acceptance: stale/],
  ["wrong record schema", f => { f.record.schema = 2; }, /acceptance: stale/],
  ["wrong policy version", f => { f.record.policyVersion = 1; }, /acceptance: stale/],
  ["wrong root binding", f => { f.record.rootBindingVersion = 0; }, /acceptance: stale/],
  ["invalid timestamp", f => { f.record.timestamp = "invalid"; }, /acceptance: stale/],
  ["invalid Windows build", f => { f.record.windowsBuild = "26100"; }, /acceptance: stale/],
  ["missing mandatory case", f => { f.record.interpreters.cmd.cases.pop(); }, /acceptance: stale/],
  ["skipped mandatory interpreter", f => { f.record.interpreters.powershell5.status = "skipped"; }, /acceptance: stale/],
  ["PS7 skip without reason", f => { delete f.record.interpreters.powershell7.reason; }, /acceptance: stale/],
]) test(`verify rejects ${name} without modifying the evidence`, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.stage, "LICENSE.md"), f.license);
  await mutate(f);
  await writeFile(path.join(f.stage, "command-sandbox-manifest.json"), JSON.stringify(f.manifest));
  const recordBytes = JSON.stringify(f.record);
  await writeFile(path.join(f.stage, "unattended-acceptance.json"), recordBytes);
  await assert.rejects(verifyCommandSandbox(f.stage, f.options), message);
  assert.equal(await readFile(path.join(f.stage, "unattended-acceptance.json"), "utf8"), recordBytes);
});

test("verify CLI exits nonzero for a missing LICENSE and for build evidence that does not match this repository", async t => {
  const f = await fixture(t);
  const cli = new URL("./package.mjs", import.meta.url);
  const run = () => spawnSync(process.execPath, [fileURLToPath(cli), f.stage], { encoding: "utf8", windowsHide: true });
  const failed = run(); assert.equal(failed.status, 1); assert.match(failed.stderr, /ENOENT/);
  await writeFile(path.join(f.stage, "LICENSE.md"), f.license);
  // The fixture's evidence was fingerprinted from fake sources, so the real repository cannot match it.
  const foreign = run(); assert.equal(foreign.status, 1); assert.equal(foreign.stdout, ""); assert.match(foreign.stderr, /^command-sandbox verification failed: /);
});
