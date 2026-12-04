import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile, access, rm } from "node:fs/promises";
import path from "node:path";
import { prepareCommandSandbox } from "./prepare-command-sandbox.mjs";

import { fixture } from "./command-sandbox-package-fixture.mjs";

for (const status of ["missing", "valid", "stale"]) test(`valid stage is reused without build; ${status} acceptance is reported and only valid evidence remains`, async t => {
  const f = await fixture(t); let builds = 0;
  const file = path.join(f.stage, "unattended-acceptance.json");
  if (status !== "missing") {
    if (status === "stale") f.record.artifacts["mxc_ffi.dll"] = "0".repeat(64);
    await writeFile(file, JSON.stringify(f.record));
  }
  await prepareCommandSandbox({ ...f.options, build: async () => { builds++; } });
  assert.equal(builds, 0);
  assert(f.calls.every(([command, args]) => command === "git" || (command === "cargo" && args[0] === "metadata")), "reuse must not launch compilers or helper");
  assert.equal(f.calls.filter(([command]) => command === "cargo").length, 2);
  assert.match(await readFile(path.join(f.stage, "THIRD_PARTY_LICENSES.txt"), "utf8"), /Crate: alpha 1.0.0/);
  assert.deepEqual(await readFile(path.join(f.stage, "LICENSE.md")), f.license);
  assert.match(f.logs.find(s => s.startsWith("command-sandbox acceptance:")), new RegExp(`^command-sandbox acceptance: ${status} \\(.+\\)$`));
  if (status === "valid") assert.deepEqual(JSON.parse(await readFile(file)), f.record);
  else await assert.rejects(access(file), { code: "ENOENT" });
});

for (const problem of ["hash mismatch", "pin mismatch", "missing manifest"]) test(`${problem} invokes build once and validates its replacement`, async t => {
  const f = await fixture(t); const calls = [];
  if (problem === "hash mismatch") await writeFile(path.join(f.stage, "mxc_ffi.dll"), "Xxc_ffi.dll");
  if (problem === "pin mismatch") await writeFile(path.join(f.stage, "command-sandbox-manifest.json"), JSON.stringify({ ...f.manifest, mxc: { ...f.manifest.mxc, commit: "wrong" } }));
  if (problem === "missing manifest") await rm(path.join(f.stage, "command-sandbox-manifest.json"));
  await prepareCommandSandbox({ ...f.options, build: async options => {
    calls.push(options);
    await writeFile(path.join(f.stage, "mxc_ffi.dll"), "mxc_ffi.dll");
    await writeFile(path.join(f.stage, "command-sandbox-manifest.json"), JSON.stringify(f.manifest));
  } });
  assert.deepEqual(calls, [{ repoRoot: f.root, run: f.options.run, helperOnly: false }]);
  assert.equal(f.calls.filter(([command]) => command === "cargo").length, 2);
  assert.match(await readFile(path.join(f.stage, "THIRD_PARTY_LICENSES.txt"), "utf8"), /Crate: alpha 1.0.0/);
  assert.match(f.logs.at(-1), /^command-sandbox acceptance: missing /);
});

for (const [name, contents] of [
  ["malformed JSON", "{"],
  ["missing cases", null],
]) test(`prepare removes ${name} acceptance without rebuilding artifacts`, async t => {
  const f = await fixture(t); let builds = 0;
  f.record.interpreters.cmd.cases.pop();
  const file = path.join(f.stage, "unattended-acceptance.json");
  await writeFile(file, contents ?? JSON.stringify(f.record));
  await prepareCommandSandbox({ ...f.options, build: async () => { builds++; } });
  assert.equal(builds, 0);
  assert.match(f.logs.at(-1), /^command-sandbox acceptance: stale \(.+\)$/);
  await assert.rejects(access(file), { code: "ENOENT" });
});

test("prepare rejects unverified licence bytes without writing a licence or rebuilding", async t => {
  const f = await fixture(t); let builds = 0;
  await assert.rejects(prepareCommandSandbox({ ...f.options,
    build: async () => { builds++; },
    run: (command, args, options) => args.includes("show") ? { status: 0, stdout: Buffer.from("wrong licence") } : f.options.run(command, args, options),
  }), /LICENSE.md does not match/);
  assert.equal(builds, 0);
  await assert.rejects(access(path.join(f.stage, "LICENSE.md")), { code: "ENOENT" });
});

test("failed rebuild cannot reach licence copy or claim successful preparation", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.stage, "mxc_ffi.dll"), "bad");
  await assert.rejects(prepareCommandSandbox({ ...f.options, build: async () => { throw new Error("build failed"); } }), /build failed/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.logs, []);
  await assert.rejects(access(path.join(f.stage, "LICENSE.md")), { code: "ENOENT" });
});

test("reuse cannot pass with stale licence evidence when a crate lacks text", async t => {
  const f = await fixture(t);
  const before = await readFile(path.join(f.stage, "command-sandbox-manifest.json"));
  await rm(path.join(f.root, "alpha/LICENSE"));
  await assert.rejects(prepareCommandSandbox({ ...f.options, build: async () => assert.fail("must reuse binaries") }), /alpha@1.0.0/);
  await assert.rejects(access(path.join(f.stage, "third-party-licenses.json")), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(f.stage, "command-sandbox-manifest.json")), before);
  assert(!f.logs.some(line => line.startsWith("command-sandbox acceptance:")));
});
