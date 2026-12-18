import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile, access, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { prepareCommandSandbox, prefetchCommandSandboxDependencies } from "./prepare-command-sandbox.mjs";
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
  assert(f.calls.every(([command, args]) => command === "git" || command === "rustc" && args[0] === "-V" || (command === "cargo" && args[0] === "metadata")), "reuse must not launch compilers or helper");
  assert(f.logs.includes("command-sandbox stage: reused"));
  assert.equal(f.calls.filter(([command]) => command === "cargo").length, 4);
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
  assert(f.logs.some(line => /^command-sandbox stage: built [(]staged artifacts missing or invalid[)]$/.test(line)));
  assert.equal(f.calls.filter(([command]) => command === "cargo").length, 4);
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

// A fake helper-only build: new helper bytes, new manifest entry, and fresh evidence for the current sources.
function fakeHelperRebuild(f, calls) {
  return async options => {
    calls.push(options);
    const bytes = Buffer.from("firefly-command-host.exe rebuilt");
    await writeFile(path.join(f.stage, "firefly-command-host.exe"), bytes);
    f.manifest.artifacts[0] = { name: "firefly-command-host.exe", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    await writeFile(path.join(f.stage, "command-sandbox-manifest.json"), JSON.stringify(f.manifest));
    await f.writeBuildInputs();
  };
}

for (const [name, mutate, reason] of [
  ["a native source blob changes", f => { f.native.listing = f.native.listing.replace("2222222222222222222222222222222222222222", "3333333333333333333333333333333333333333"); }, /^helper build inputs changed$/],
  ["a native source file is added", f => { f.native.listing += "100644 4444444444444444444444444444444444444444 0\tnative/src/extra.rs\n"; }, /^helper build inputs changed$/],
  ["the rustc version changes", f => { f.native.rustc = "rustc 2.0.0 (test)"; }, /^helper build inputs changed$/],
  ["the build-inputs file is missing", f => rm(path.join(f.stage, "command-sandbox-build-inputs.json")), /record missing or invalid/],
  ["the build-inputs file is malformed", f => writeFile(path.join(f.stage, "command-sandbox-build-inputs.json"), "{"), /record missing or invalid/],
  ["the recorded build used a dirty tree", async f => {
    const file = path.join(f.stage, "command-sandbox-build-inputs.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), dirty: true }));
  }, /recorded helper build used uncommitted/],
]) test(`${name}: only the helper is rebuilt, the acceptance record goes stale and no MXC build runs`, async t => {
  const f = await fixture(t); const calls = [];
  const acceptance = path.join(f.stage, "unattended-acceptance.json");
  await writeFile(acceptance, JSON.stringify(f.record));
  const dll = await readFile(path.join(f.stage, "mxc_ffi.dll"));
  await mutate(f);
  await prepareCommandSandbox({ ...f.options, build: fakeHelperRebuild(f, calls) });
  assert.deepEqual(calls, [{ repoRoot: f.root, run: f.options.run, helperOnly: true }]);
  assert(f.logs.some(line => line.startsWith("command-sandbox stage: rebuilt helper (") && reason.test(line.slice("command-sandbox stage: rebuilt helper (".length, -1))), f.logs.join("\n"));
  assert(!f.logs.includes("command-sandbox stage: reused"));
  assert.match(f.logs.at(-1), /^command-sandbox acceptance: stale /);
  await assert.rejects(access(acceptance), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(f.stage, "mxc_ffi.dll")), dll);
  assert(f.calls.every(([command, args]) => command !== "cargo" || args[0] === "metadata"), "no compiler may run");
});

test("uncommitted native sources stop packaging before any build, keeping the stage and acceptance record", async t => {
  const f = await fixture(t); const calls = [];
  const acceptance = path.join(f.stage, "unattended-acceptance.json");
  await writeFile(acceptance, JSON.stringify(f.record));
  const helper = await readFile(path.join(f.stage, "firefly-command-host.exe"));
  f.native.status = " M native/src/main.rs\n";
  await assert.rejects(prepareCommandSandbox({ ...f.options, build: async options => { calls.push(options); } }),
    /native helper sources have uncommitted changes; commit or stash them before packaging/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await readFile(path.join(f.stage, "firefly-command-host.exe")), helper);
  assert.equal(await readFile(acceptance, "utf8"), JSON.stringify(f.record));
  assert(!f.logs.some(line => line.startsWith("command-sandbox stage:")));
});

test("an invalid DLL needs a full build, never a helper-only one", async t => {
  const f = await fixture(t); const calls = [];
  await writeFile(path.join(f.stage, "mxc_ffi.dll"), "Xxc_ffi.dll");
  await prepareCommandSandbox({ ...f.options, build: async options => {
    calls.push(options);
    await writeFile(path.join(f.stage, "mxc_ffi.dll"), "mxc_ffi.dll");
  } });
  assert.deepEqual(calls.map(call => call.helperOnly), [false]);
  assert(f.logs.some(line => line.startsWith("command-sandbox stage: built (")));
});

test("a rebuild whose evidence still disagrees with the sources is rejected", async t => {
  const f = await fixture(t);
  f.native.listing += "100644 4444444444444444444444444444444444444444 0\tnative/src/extra.rs\n";
  await assert.rejects(prepareCommandSandbox({ ...f.options, build: async () => {} }), /fingerprint mismatch/);
  assert(!f.logs.some(line => line.startsWith("command-sandbox acceptance:")));
});

test("explicit prefetch verifies the pin, fetches both full lockfiles, then verifies both offline Windows graphs", async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.checkout, ".git"), { recursive: true });
  const before = await readFile(path.join(f.stage, "command-sandbox-manifest.json"));
  await prefetchCommandSandboxDependencies(f.options);
  const cargo = f.calls.filter(([command]) => command === "cargo");
  assert.deepEqual(cargo.map(([, args]) => args), [
    ["fetch", "--locked", "--manifest-path", path.join(f.checkout, "src/Cargo.toml")],
    ["fetch", "--locked", "--manifest-path", path.join(f.root, "native/Cargo.toml")],
    ["metadata", "--format-version", "1", "--locked", "--offline", "--filter-platform", "x86_64-pc-windows-msvc", "--manifest-path", path.join(f.checkout, "src/Cargo.toml")],
    ["metadata", "--format-version", "1", "--locked", "--offline", "--filter-platform", "x86_64-pc-windows-msvc", "--manifest-path", path.join(f.root, "native/Cargo.toml"), "--features", "command-host"],
  ]);
  const pin = f.calls.findIndex(([cmd, args]) => cmd === "git" && args.includes("HEAD:LICENSE.md"));
  assert.ok(pin !== -1 && pin < f.calls.indexOf(cargo[0]));
  assert.ok(cargo.every(([, , options]) => options.cwd === f.root && options.shell === false));
  assert.deepEqual(await readFile(path.join(f.stage, "command-sandbox-manifest.json")), before);
});

test("explicit prefetch refuses an unexpected MXC pin before fetching dependencies", async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.checkout, ".git"), { recursive: true });
  await assert.rejects(prefetchCommandSandboxDependencies({ ...f.options, run: (command, args, options) => {
    if (command === "git" && args.includes("rev-parse") && args.at(-1) === "HEAD") return { status: 0, stdout: "different" };
    return f.options.run(command, args, options);
  } }), { code: "source-pin-mismatch" });
  assert.ok(f.calls.every(([command]) => command !== "cargo"));
});

test("a failed locked fetch stops preflight before a second fetch or stage validation", async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.checkout, ".git"), { recursive: true });
  let cargo = 0;
  await assert.rejects(prefetchCommandSandboxDependencies({ ...f.options, run: (command, args, options) => {
    if (command !== "cargo") return f.options.run(command, args, options);
    cargo++;
    assert.equal(args[0], "fetch");
    return { status: 101, stderr: "error: failed to download `example v1.2.3`" + String.fromCharCode(10) + "https://private.example/token" };
  } }), err => {
    assert.equal(err.message, "Locked cargo fetch failed for mxc_ffi.dll (exit 101; CARGO_DOWNLOAD_FAILED; crate example@1.2.3).");
    return true;
  });
  assert.equal(cargo, 1);
  assert.deepEqual(f.logs, []);
});

test("successful fetches cannot report readiness when the original offline graph is incomplete", async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.checkout, ".git"), { recursive: true });
  const cargo = [];
  await assert.rejects(prefetchCommandSandboxDependencies({ ...f.options, run: (command, args, options) => {
    if (command !== "cargo") return f.options.run(command, args, options);
    cargo.push(args[0]);
    return args[0] === "fetch" ? { status: 0 }
      : { status: 101, stderr: "error: failed to download `iana-time-zone v0.1.65`\n\nCaused by:\n  attempting to make an HTTP request, but --offline was specified\n" };
  } }), /exit 101; CARGO_CACHE_MISS; crate iana-time-zone@0\.1\.65/);
  assert.deepEqual(cargo, ["fetch", "fetch", "metadata"]);
  assert.deepEqual(f.logs, []);
});

for (const [fault, code] of [["foreign origin", "source-origin-mismatch"], ["git launch failure", "source-clone-failed"]]) {
  test("explicit prefetch hides raw source errors: " + fault, async t => {
    const f = await fixture(t);
    if (fault === "foreign origin") await mkdir(path.join(f.checkout, ".git"), { recursive: true });
    let cargo = 0;
    await assert.rejects(prefetchCommandSandboxDependencies({ ...f.options, run: (command, args, options) => {
      if (command === "cargo") cargo++;
      if (command === "git" && args.includes("get-url")) {
        return { status: 0, stdout: "https://test-token@private.example/repo" };
      }
      if (command === "git" && args[0] === "clone") {
        return { error: new Error("D:/Users/private-workspace/test-token") };
      }
      return f.options.run(command, args, options);
    } }), err => {
      assert.equal(err.code, code);
      assert.equal(err.message, "Command sandbox source preflight failed (" + code + ").");
      assert.equal(err.cause, undefined);
      return true;
    });
    assert.equal(cargo, 0);
  });
}
