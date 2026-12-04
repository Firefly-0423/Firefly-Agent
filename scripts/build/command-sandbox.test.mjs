import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  MXC_COMMIT, MXC_LICENSE_BLOB, MXC_REPO_URL, buildCommandSandbox, cachePaths, ensureMxcSource, verifyMxcSource, verifyPe,
} from "./command-sandbox.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "command-sandbox-build-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** Fake git: answers by the git sub-command; `state` can be overridden per test. */
function fakeGit(state = {}) {
  const calls = [];
  const values = { head: MXC_COMMIT, origin: MXC_REPO_URL, status: "", license: MXC_LICENSE_BLOB, ...state };
  const run = (command, args) => {
    calls.push([command, ...args]);
    const sub = args.includes("-C") ? args[2] : args[0];
    const out = (stdout) => ({ status: 0, stdout });
    if (command !== "git") return out("");
    if (sub === "rev-parse") return out(args.at(-1) === "HEAD:LICENSE.md" ? `${values.license}\n` : `${values.head}\n`);
    if (sub === "remote" && args[3] === "get-url") return out(`${values.origin}\n`);
    if (sub === "status") return out(values.status);
    return out("");
  };
  return { run, calls };
}

async function withCheckout(t) {
  const root = await fixture(t);
  await mkdir(path.join(cachePaths(root).checkout, ".git"), { recursive: true });
  return root;
}

test("a clean checkout at the pinned commit with the official origin verifies", async (t) => {
  const root = await withCheckout(t);
  const git = fakeGit({ origin: "https://github.com/Microsoft/mxc" });
  const result = await verifyMxcSource({ repoRoot: root, run: git.run });
  assert.equal(result.commit, MXC_COMMIT);
  assert.equal(result.licenseBlob, MXC_LICENSE_BLOB);
});

for (const [name, state, code] of [
  ["another commit", { head: "0".repeat(40) }, "source-pin-mismatch"],
  ["a foreign origin", { origin: "https://example.com/mxc.git" }, "source-origin-mismatch"],
  ["local modifications", { status: " M src/Cargo.toml\n" }, "source-not-clean"],
  ["untracked files", { status: "?? extra.rs\n" }, "source-not-clean"],
  ["a changed licence", { license: "1".repeat(40) }, "source-license-mismatch"],
]) {
  test(`verification fails closed on ${name}`, async (t) => {
    const root = await withCheckout(t);
    await assert.rejects(verifyMxcSource({ repoRoot: root, run: fakeGit(state).run }), { code });
  });
}

test("a git failure is a verification failure, not a pass", async (t) => {
  const root = await withCheckout(t);
  await assert.rejects(verifyMxcSource({ repoRoot: root, run: () => ({ status: 128, stdout: "" }) }), { code: "source-verification-failed" });
  await assert.rejects(verifyMxcSource({ repoRoot: root, run: () => ({ error: new Error("no git") }) }), { code: "source-verification-failed" });
});

test("a missing cache is cloned from the official repository and checked out detached at the pin", async (t) => {
  const root = await fixture(t);
  const git = fakeGit();
  await ensureMxcSource({ repoRoot: root, run: git.run });
  const { checkout, cacheRoot } = cachePaths(root);
  assert.deepEqual(git.calls, [
    ["git", "clone", "--filter=blob:none", "--no-checkout", MXC_REPO_URL, checkout],
    ["git", "-C", checkout, "remote", "set-url", "origin", MXC_REPO_URL],
    ["git", "-C", checkout, "checkout", "--detach", MXC_COMMIT],
  ]);
  assert.ok(checkout.startsWith(cacheRoot));
});

test("a local seed is cloned from but the origin is reset to the official repository", async (t) => {
  const root = await fixture(t);
  const git = fakeGit();
  await ensureMxcSource({ repoRoot: root, run: git.run, seed: "D:\\mirror\\mxc" });
  assert.deepEqual(git.calls[0].slice(0, 4), ["git", "clone", "--no-checkout", "D:\\mirror\\mxc"]);
  assert.deepEqual(git.calls[1].slice(-3), ["set-url", "origin", MXC_REPO_URL]);
});

test("an existing cache is never re-cloned or modified", async (t) => {
  const root = await withCheckout(t);
  const git = fakeGit();
  await ensureMxcSource({ repoRoot: root, run: git.run });
  assert.deepEqual(git.calls, []);
});

test("a failed clone stops the build", async (t) => {
  const root = await fixture(t);
  await assert.rejects(ensureMxcSource({ repoRoot: root, run: () => ({ status: 1 }) }), { code: "source-clone-failed" });
});

test("only Windows x64 builds, and nothing runs elsewhere", async () => {
  for (const [platform, arch] of [["linux", "x64"], ["darwin", "arm64"], ["win32", "arm64"]]) {
    await assert.rejects(buildCommandSandbox({ platform, arch, run: () => { throw new Error("unexpected launch"); } }), { code: "host-unsupported" });
  }
});

test("a pin mismatch stops the build before any compiler runs", async (t) => {
  const root = await withCheckout(t);
  const git = fakeGit({ head: "f".repeat(40) });
  await assert.rejects(buildCommandSandbox({ repoRoot: root, platform: "win32", arch: "x64", run: git.run }), { code: "source-pin-mismatch" });
  assert.equal(git.calls.some(([command]) => command === "cargo" || command === "rustc"), false);
});

function syntheticPe({ machine = 0x8664, dll = false } = {}) {
  const buffer = Buffer.alloc(512);
  buffer.write("MZ", 0, "ascii");
  buffer.writeUInt32LE(128, 60);
  buffer.write("PE\0\0", 128, "ascii");
  buffer.writeUInt16LE(machine, 132);
  buffer.writeUInt16LE(0x0002 | (dll ? 0x2000 : 0), 150);
  return buffer;
}

test("PE verification checks machine type and the DLL flag and never executes the file", async (t) => {
  const root = await fixture(t);
  const write = async (name, bytes) => { const file = path.join(root, name); await writeFile(file, bytes); return file; };
  assert.equal(await verifyPe(await write("a.exe", syntheticPe()), { dll: false }), 512);
  assert.equal(await verifyPe(await write("a.dll", syntheticPe({ dll: true })), { dll: true }), 512);
  await assert.rejects(verifyPe(await write("dll-as-exe.exe", syntheticPe({ dll: true })), { dll: false }), { code: "artifact-invalid" });
  await assert.rejects(verifyPe(await write("exe-as-dll.dll", syntheticPe()), { dll: true }), { code: "artifact-invalid" });
  await assert.rejects(verifyPe(await write("arm.exe", syntheticPe({ machine: 0xaa64 })), { dll: false }), { code: "artifact-invalid" });
  await assert.rejects(verifyPe(await write("text.exe", "not a pe"), { dll: false }), { code: "artifact-invalid" });
  await assert.rejects(verifyPe(path.join(root, "absent.exe"), { dll: false }), { code: "artifact-missing" });
});


test("offline helper rebuild preserves staged DLL bytes and runs no MXC build or clone", async t => {
  const root = await withCheckout(t);
  const paths = cachePaths(root);
  await mkdir(paths.stage, { recursive: true });
  const bytes = syntheticPe({ dll: true });
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeFile(path.join(paths.stage, "mxc_ffi.dll"), bytes);
  await writeFile(path.join(paths.stage, "command-sandbox-manifest.json"), JSON.stringify({ schema: 1, mxc: { commit: MXC_COMMIT }, artifacts: [{ name: "mxc_ffi.dll", size: bytes.length, sha256: digest }] }));
  await writeFile(path.join(paths.stage, "unattended-acceptance.json"), "stale");
  const git = fakeGit();
  const cargoCalls = [];
  const metadata = target => JSON.stringify({
    packages: [{ id: "root", name: "root", targets: [{ name: target }] }, { id: "alpha", name: "alpha", version: "1.0.0" }],
    workspace_members: ["root"], resolve: { nodes: [{ id: "root", deps: [{ pkg: "alpha", dep_kinds: [{ kind: null }] }] }, { id: "alpha", deps: [] }] },
  });
  const run = (cmd, args, options) => {
    if (cmd === "git" && args.includes("ls-files")) return { status: 0, stdout: "100644 3333333333333333333333333333333333333333 0\tnative/src/main.rs\n" };
    if (cmd === "git") return git.run(cmd, args);
    if (cmd === "rustc") return { status: 0, stdout: "rustc test" };
    assert.equal(cmd, "cargo");
    if (args[0] === "metadata") return { status: 0, stdout: metadata(args.includes("--features") ? "firefly-command-host" : "mxc_ffi") };
    cargoCalls.push(args);
    fs.mkdirSync(path.join(options.env.CARGO_TARGET_DIR, "release"), { recursive: true });
    fs.writeFileSync(path.join(options.env.CARGO_TARGET_DIR, "release", "firefly-command-host.exe"), syntheticPe());
    return { status: 0, stdout: "" };
  };
  await buildCommandSandbox({ repoRoot: root, platform: "win32", arch: "x64", helperOnly: true, run });
  assert.equal(cargoCalls.length, 1);
  assert(cargoCalls[0].includes("firefly-command-host"));
  assert(!git.calls.some(call => call.includes("clone")));
  assert.deepEqual(fs.readFileSync(path.join(paths.stage, "mxc_ffi.dll")), bytes);
  assert.equal(fs.existsSync(path.join(paths.stage, "unattended-acceptance.json")), false);
  const evidence = JSON.parse(fs.readFileSync(path.join(paths.stage, "command-sandbox-build-inputs.json"), "utf8"));
  assert.deepEqual(evidence.helper.files, [{ path: "native/src/main.rs", mode: "100644", blob: "3333333333333333333333333333333333333333" }]);
  assert.equal(evidence.helper.rustc, "rustc test");
  assert.equal(evidence.helper.mxcCommit, MXC_COMMIT);
  assert.equal(evidence.dirty, false);
  assert.deepEqual(evidence.crates, { "mxc_ffi.dll": ["alpha@1.0.0"], "firefly-command-host.exe": ["alpha@1.0.0"] });
  assert(!JSON.stringify(evidence).includes(root), "evidence must not contain local absolute paths");
  // The runtime manifest schema is unchanged: no build-input fields leak into it.
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(paths.stage, "command-sandbox-manifest.json"), "utf8"))).sort(), ["artifacts", "mxc", "rustc", "schema"]);
});
