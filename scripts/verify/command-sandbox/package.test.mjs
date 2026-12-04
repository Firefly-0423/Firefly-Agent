import assert from "node:assert/strict";
import test from "node:test";
import { writeFile, rm, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixture } from "../../build/command-sandbox-package-fixture.mjs";
import { verifyCommandSandbox } from "./package.mjs";

for (const acceptance of [false, true]) test(`verify accepts intact artifacts and licence with acceptance ${acceptance ? "present" : "missing"}`, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.stage, "LICENSE.md"), f.license);
  if (acceptance) await writeFile(path.join(f.stage, "unattended-acceptance.json"), JSON.stringify(f.record));
  const result = await verifyCommandSandbox(f.stage);
  assert.deepEqual(result.manifest, f.manifest);
  assert.deepEqual(result.artifacts, f.record.artifacts);
  assert.equal(result.acceptance.status, acceptance ? "valid" : "missing");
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
  await assert.rejects(verifyCommandSandbox(f.stage), message);
  assert.equal(await readFile(path.join(f.stage, "unattended-acceptance.json"), "utf8"), recordBytes);
});

test("verify CLI exits nonzero for missing LICENSE and zero for intact dormant stage", async t => {
  const f = await fixture(t);
  const cli = new URL("./package.mjs", import.meta.url);
  const run = () => spawnSync(process.execPath, [fileURLToPath(cli), f.stage], { encoding: "utf8", windowsHide: true });
  const failed = run(); assert.equal(failed.status, 1); assert.match(failed.stderr, /ENOENT/);
  await writeFile(path.join(f.stage, "LICENSE.md"), f.license);
  const passed = run(); assert.equal(passed.status, 0); assert.match(passed.stdout, /acceptance: missing/);
});
