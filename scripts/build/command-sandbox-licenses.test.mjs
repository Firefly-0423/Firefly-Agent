import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "crate-licenses-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packages = [];
  for (const name of ["mxc_ffi", "host", "internal", "alpha", "beta", "dev", "build", "linux"]) {
    const dir = path.join(root, name);
    await mkdir(dir);
    packages.push({ id: name, name, version: "1.0.0", license: "MIT", repository: "https://example.org/repo", manifest_path: path.join(dir, "Cargo.toml"), targets: [{ name: name === "host" ? "firefly-command-host" : name, kind: [name === "host" ? "bin" : "lib"] }] });
    if (["alpha", "beta"].includes(name)) {
      await writeFile(path.join(dir, "LiCeNsE-MIT"), "Verbatim shared text\r\n");
      await writeFile(path.join(dir, "NOTICE"), `${name} notice\n`);
    }
  }
  const dep = (pkg, kind = null) => ({ pkg, dep_kinds: [{ kind, target: null }] });
  const metadata = { packages, workspace_members: ["mxc_ffi", "host", "internal"], resolve: { nodes: packages.map(p => ({ id: p.id, deps: p.id === "mxc_ffi" || p.id === "host" ? [dep("internal"), dep("alpha"), dep("dev", "dev"), dep("build", "build")] : p.id === "internal" ? [dep("beta")] : [] })) } };
  const calls = [];
  const run = (cmd, args) => { calls.push([cmd, args]); return { status: 0, stdout: JSON.stringify(metadata) }; };
  return { root, metadata, calls, options: { repoRoot: root, run } };
}

test("normal graph includes every linked crate with deterministic verbatim texts; excludes workspace, dev/build and other-platform packages", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t);
  const result = await generateCommandSandboxLicenses(f.options);
  assert.deepEqual(result.counts, { "mxc_ffi.dll": 2, "firefly-command-host.exe": 2 });
  assert.deepEqual(result.index.packages.map(p => p.name), ["alpha", "beta"]);
  const text = await readFile(path.join(result.stage, "THIRD_PARTY_LICENSES.txt"), "utf8");
  for (const p of result.index.packages) {
    assert.match(text, new RegExp(`Crate: ${p.name} 1.0.0`));
    assert.equal(p.files.length, 2);
    for (const file of p.files) assert(text.includes(`Text: ${file.text}`));
  }
  assert.equal(text.split("Verbatim shared text\r\n").length, 2);
  assert(text.includes("alpha notice\n")); assert(text.includes("beta notice\n"));
  assert(!text.includes(f.root));
  f.metadata.packages.reverse(); f.metadata.resolve.nodes.reverse();
  await generateCommandSandboxLicenses(f.options);
  assert.equal(await readFile(path.join(result.stage, "THIRD_PARTY_LICENSES.txt"), "utf8"), text);
  assert.deepEqual(JSON.parse(await readFile(path.join(result.stage, "third-party-licenses.json"))), result.index);
  for (const [cmd, args] of f.calls) {
    assert.equal(cmd, "cargo");
    assert.deepEqual(args.slice(0, 8), ["metadata", "--format-version", "1", "--locked", "--offline", "--filter-platform", "x86_64-pc-windows-msvc", "--manifest-path"]);
  }
  assert(f.calls[1][1].includes("command-host"));
  assert.equal(f.calls[0][1][8], path.join(f.root, "native/.cache/mxc/checkout/src/Cargo.toml"));
  assert.equal(f.calls[1][1][8], path.join(f.root, "native/Cargo.toml"));
});

test("nested notice files and all supported licence spellings retain their complete texts", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t);
  await mkdir(path.join(f.root, "alpha/legal"));
  const names = ["LICENCE.txt", "COPYING", "UNLICENSE", "license-apache-2.0", "legal/NOTICE.txt"];
  for (const name of names) await writeFile(path.join(f.root, "alpha", name), `Complete ${name}\r\n`);
  const result = await generateCommandSandboxLicenses(f.options);
  const entry = result.index.packages.find(p => p.name === "alpha");
  assert.deepEqual(entry.files.map(f => f.file), ["COPYING", "LICENCE.txt", "LiCeNsE-MIT", "NOTICE", "UNLICENSE", "legal/NOTICE.txt", "license-apache-2.0"]);
  const output = await readFile(path.join(result.stage, "THIRD_PARTY_LICENSES.txt"), "utf8");
  for (const name of names) assert(output.includes(`Complete ${name}\r\n`));
});

test("missing or empty licence texts list all affected crates and leave no usable index", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t);
  for (const name of ["alpha", "beta"]) {
    await rm(path.join(f.root, name, "NOTICE"));
    await writeFile(path.join(f.root, name, "LiCeNsE-MIT"), " ");
  }
  await assert.rejects(generateCommandSandboxLicenses(f.options), /alpha@1.0.0, beta@1.0.0/);
  await assert.rejects(access(path.join(f.root, "native/.cache/mxc/stage/third-party-licenses.json")), { code: "ENOENT" });
});

test("offline cargo failure explains missing cached sources without trying network or build", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t); let calls = 0;
  await assert.rejects(generateCommandSandboxLicenses({ ...f.options, run: () => { calls++; return { status: 101, stderr: "missing registry source" }; } }), /offline cargo metadata.*cached registry sources/i);
  assert.equal(calls, 1);
});

async function pinned(f, { text = "Pinned upstream text\r\n", sha256, key = "alpha@1.0.0" } = {}) {
  const { createHash } = await import("node:crypto");
  await mkdir(path.join(f.root, "legal"), { recursive: true });
  await writeFile(path.join(f.root, "legal/pinned"), text);
  return { [key]: { file: "legal/pinned", sha256: sha256 ?? createHash("sha256").update(text).digest("hex"), repository: "https://example.org/up", tag: "v1", path: "LICENSE" } };
}
const stripAlpha = async f => { for (const n of ["LiCeNsE-MIT", "NOTICE"]) await rm(path.join(f.root, "alpha", n)); };

test("a listed crate without package licence files uses the pinned upstream text and marks its origin", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t); await stripAlpha(f);
  const result = await generateCommandSandboxLicenses({ ...f.options, overrides: await pinned(f) });
  const output = await readFile(path.join(result.stage, "THIRD_PARTY_LICENSES.txt"), "utf8");
  assert(output.includes("Pinned upstream text\r\n"));
  const alpha = result.index.packages.find(p => p.name === "alpha");
  assert.equal(alpha.files.length, 1);
  assert.match(alpha.files[0].file, /^\(upstream https:\/\/example\.org\/up tag v1, LICENSE; not in the crate package\)$/);
});

test("a pinned override for another version does not cover the crate", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t); await stripAlpha(f);
  await assert.rejects(generateCommandSandboxLicenses({ ...f.options, overrides: await pinned(f, { key: "alpha@2.0.0" }) }), /Crates without licence file text: alpha@1.0.0/);
  await assert.rejects(access(path.join(f.root, "native/.cache/mxc/stage/third-party-licenses.json")), { code: "ENOENT" });
});

test("a pinned text whose SHA-256 differs or that is missing fails", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t); await stripAlpha(f);
  await assert.rejects(generateCommandSandboxLicenses({ ...f.options, overrides: await pinned(f, { sha256: "0".repeat(64) }) }), /SHA-256 mismatch for alpha@1.0.0/);
  const overrides = await pinned(f);
  await rm(path.join(f.root, "legal/pinned"));
  await assert.rejects(generateCommandSandboxLicenses({ ...f.options, overrides }), /Pinned upstream licence file missing for alpha@1.0.0/);
});

test("a crate with its own licence files ignores the pinned override", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t);
  const result = await generateCommandSandboxLicenses({ ...f.options, overrides: await pinned(f, { sha256: "0".repeat(64) }) });
  const output = await readFile(path.join(result.stage, "THIRD_PARTY_LICENSES.txt"), "utf8");
  assert(!output.includes("Pinned upstream text"));
  assert(result.index.packages.find(p => p.name === "alpha").files.every(x => !x.file.startsWith("(upstream")));
});

test("offline cargo diagnostics retain the exit, category and crate without logging arbitrary stderr", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t);
  const sensitive = "https://user:secret-value@example.org/ D:/Users/private-user";
  const stderr = "error: failed to download `cargo-example v1.2.3`\n\nCaused by:\n  attempting to make an HTTP request, but --offline was specified\n" + sensitive.repeat(500);
  await assert.rejects(generateCommandSandboxLicenses({ ...f.options, run: () => ({ status: 101, stderr }) }), err => {
    assert.match(err.message, /offline cargo metadata failed for mxc_ffi\.dll/i);
    assert.match(err.message, /exit 101; CARGO_CACHE_MISS; crate cargo-example@1\.2\.3/);
    assert.doesNotMatch(err.message, /secret-value|private-user|https:\/\//);
    assert.ok(err.message.length < 300);
    return true;
  });
});

test("other cargo failures report bounded structured reasons, never raw stderr or launch messages", async t => {
  const { generateCommandSandboxLicenses } = await import("./command-sandbox-licenses.mjs");
  const f = await fixture(t);
  for (const [result, pattern] of [
    [{ status: null, error: Object.assign(new Error("hidden credential"), { code: "ENOENT" }) }, /CARGO_SPAWN_FAILED \(ENOENT\)/],
    [{ status: 101, stderr: "error: the lock file D:/absolute/hidden credential needs to be updated but --locked was passed" }, /exit 101; CARGO_LOCK_MISMATCH/],
    [{ status: 101, stderr: "error: no matching package named `anyhow` found\nlocation searched: crates.io index\nnote: offline mode (via `--offline`) can sometimes cause surprising resolution failures" }, /exit 101; CARGO_CACHE_MISS; crate anyhow/],
    [{ status: 101, stderr: "error: unknown failure with hidden credential" }, /exit 101; CARGO_UNCLASSIFIED/],
  ]) {
    await assert.rejects(generateCommandSandboxLicenses({ ...f.options, run: () => result }), err => {
      assert.match(err.message, pattern);
      assert.doesNotMatch(err.message, /hidden credential|D:\/absolute/);
      return true;
    });
  }
});
