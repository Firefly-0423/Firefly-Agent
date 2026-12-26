import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import fsPromises, { mkdtemp, mkdir, readFile, writeFile, link, symlink, rm, realpath, lstat } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, writeFileSync, mkdirSync, linkSync, symlinkSync, renameSync } from "node:fs";
import YAML from "yaml";
import { syntheticHistoryHelper } from "../verify/history-helpers-fixture.mjs";

const binaryName = "firefly-user-terminal.exe";
const manifestName = "firefly-user-terminal-manifest.json";
const modulePath = "./user-terminal-helper.mjs";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const temp = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(temp, "firefly-user-terminal-build-"));
  t.after(async () => {
    const relative = path.relative(temp, await realpath(root));
    assert.match(relative, /^firefly-user-terminal-build-[a-zA-Z0-9]+$/);
    await rm(root, { recursive: true, force: true });
  });
  const release = path.join(root, "native", "target", "release");
  await mkdir(release, { recursive: true });
  return { root, release, binary: path.join(release, binaryName), manifest: path.join(release, manifestName) };
}

const options = (f, run) => ({ repoRoot: f.root, platform: "win32", arch: "x64", run });
const cargoBinary = options => path.join(options.env.CARGO_TARGET_DIR, "release", binaryName);
function emitCargo(options, bytes = syntheticHistoryHelper()) {
  const source = cargoBinary(options);
  mkdirSync(path.dirname(source), { recursive: true });
  writeFileSync(source, bytes);
  return source;
}
function addCargoDepsAlias(source) {
  const alias = path.join(path.dirname(source), "deps", "firefly_user_terminal.exe");
  mkdirSync(path.dirname(alias), { recursive: true });
  linkSync(source, alias);
  return alias;
}
const emit = () => (_cmd, _args, options) => { emitCargo(options); return { status: 0 }; };

test("manual terminal build removes old artifacts, calls exact locked offline Cargo and proves new x64 PE bytes", async t => {
  const { buildUserTerminalHelper, verifyUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  await writeFile(f.binary, "stale-binary"); await writeFile(f.manifest, "stale-manifest");
  const bytes = syntheticHistoryHelper(); let actual;
  const result = await buildUserTerminalHelper(options(f, (cmd, args, opts) => {
    actual = { cmd, args, opts };
    assert.equal(existsSync(f.binary), false); assert.equal(existsSync(f.manifest), false);
    emitCargo(opts, bytes); return { status: 0 };
  }));
  assert.equal(actual.cmd, "cargo");
  assert.deepEqual(actual.args, ["build", "--release", "--locked", "--offline", "--manifest-path", "native/Cargo.toml", "--features", "user-terminal", "--bin", "firefly-user-terminal"]);
  assert.equal(actual.opts.cwd, f.root); assert.equal(actual.opts.shell, false);
  assert.equal(path.dirname(actual.opts.env.CARGO_TARGET_DIR), path.join(f.root, "native", "target"));
  assert.match(path.basename(actual.opts.env.CARGO_TARGET_DIR), /^user-terminal-cargo-[a-zA-Z0-9]+$/);
  const expected = { schemaVersion: 1, binaryName, platform: "win32", arch: "x64", size: bytes.length, sha256: sha(bytes) };
  assert.deepEqual(JSON.parse(await readFile(f.manifest, "utf8")), expected);
  assert.deepEqual(result, { helperPath: f.binary, manifestPath: f.manifest, ...expected });
  assert.deepEqual(await verifyUserTerminalHelper(f.release), result);
});

test("Cargo hardlink output is copied to a distinct single-link final executable before the manifest", async t => {
  const { buildUserTerminalHelper, verifyUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  const bytes = syntheticHistoryHelper(); let source, alias;
  const result = await buildUserTerminalHelper(options(f, (_cmd, _args, opts) => {
    source = emitCargo(opts, bytes); alias = addCargoDepsAlias(source);
    assert.equal(existsSync(f.manifest), false);
    return { status: 0 };
  }));
  const compiler = await lstat(source, { bigint: true }), deps = await lstat(alias, { bigint: true });
  const final = await lstat(f.binary, { bigint: true });
  assert.equal(compiler.nlink, 2n); assert.equal(deps.nlink, 2n);
  assert.equal(compiler.dev, deps.dev); assert.equal(compiler.ino, deps.ino);
  assert.equal(final.nlink, 1n); assert.ok(final.isFile() && !final.isSymbolicLink());
  assert.ok(final.dev !== compiler.dev || final.ino !== compiler.ino, "publication must not be a hard link");
  assert.deepEqual(await readFile(f.binary), bytes);
  assert.deepEqual(await readFile(source), bytes);
  assert.equal(result.sha256, sha(bytes));
  assert.deepEqual(await verifyUserTerminalHelper(f.release), result);
});

test("Cargo staging rejects extra hardlinks, the wrong deps alias, and a replaced directory without a manifest", async t => {
  const { buildUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  for (const layout of ["three-links", "false-alias", "directory-replaced"]) {
    await assert.rejects(buildUserTerminalHelper(options(f, (_cmd, _args, opts) => {
      const source = emitCargo(opts);
      if (layout === "three-links") {
        addCargoDepsAlias(source); linkSync(source, path.join(path.dirname(source), "unexpected-third.exe"));
      } else if (layout === "false-alias") {
        linkSync(source, path.join(path.dirname(source), "unexpected-second.exe"));
        const deps = path.join(path.dirname(source), "deps");
        mkdirSync(deps); writeFileSync(path.join(deps, "firefly_user_terminal.exe"), syntheticHistoryHelper());
      } else {
        const moved = path.join(opts.env.CARGO_TARGET_DIR, "saved-original-release");
        // A known fixture-local directory is replaced by a junction/symlink after the compiler emits it.
        renameSync(path.dirname(source), moved);
        symlinkSync(moved, path.dirname(source), process.platform === "win32" ? "junction" : "dir");
      }
      return { status: 0 };
    })), /link|canonical|identity|directory/i, layout);
    assert.equal(existsSync(f.manifest), false, layout);
    assert.equal(existsSync(f.binary), false, layout);
  }
});

for (const replacement of ["junction", "ordinary-directory"]) test(`publication rechecks a late replacement of the final directory before writing outside it (${replacement})`, async t => {
  const { buildUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  const redirected = path.join(f.root, "unexpected-destination");
  await mkdir(redirected);
  let compilerPath, replaced = false;
  const originalOpen = fsPromises.open;
  // Replace the test-only directory at the compiler read boundary, AFTER the post-Cargo
  // manifest cleanup. This is deterministic (no sleeps/race) and never touches a real build.
  try {
    fsPromises.open = async (filename, ...args) => {
      if (!replaced && typeof filename === "string" && filename === compilerPath) {
        const moved = path.join(path.dirname(f.release), "saved-published-release");
        renameSync(f.release, moved);
        if (replacement === "junction") symlinkSync(redirected, f.release, process.platform === "win32" ? "junction" : "dir");
        else mkdirSync(f.release);
        replaced = true;
      }
      return originalOpen(filename, ...args);
    };
    syncBuiltinESMExports();
    await assert.rejects(buildUserTerminalHelper(options(f, (_cmd, _args, opts) => {
      compilerPath = emitCargo(opts); addCargoDepsAlias(compilerPath);
      return { status: 0 };
    })), /link|canonical|directory/i);
    assert.equal(replaced, true);
    const changedDestination = replacement === "junction" ? redirected : f.release;
    assert.equal(existsSync(path.join(changedDestination, binaryName)), false, "must not write into the replaced directory");
    assert.equal(existsSync(path.join(changedDestination, manifestName)), false);
  } finally {
    fsPromises.open = originalOpen;
    syncBuiltinESMExports();
  }
});

test("post-Cargo cleanup does not remove a manifest-shaped file in a different directory", async t => {
  const { buildUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  const marker = Buffer.from("not the original publication directory");
  await assert.rejects(buildUserTerminalHelper(options(f, (_cmd, _args, opts) => {
    emitCargo(opts);
    renameSync(f.release, path.join(path.dirname(f.release), "prior-release"));
    mkdirSync(f.release); writeFileSync(f.manifest, marker);
    return { status: 0 };
  })), /directory identity/i);
  assert.equal(existsSync(f.manifest), true, "do not remove another directory's unrelated file");
  assert.deepEqual(await readFile(f.manifest), marker);
  assert.equal(existsSync(f.binary), false);
});

for (const replacement of ["other-directory", "different-executable", "same-bytes-executable"]) test("publication receipt rejects a different valid pair at manifest completion (" + replacement + ")", async t => {
  const { buildUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  const compilerBytes = syntheticHistoryHelper(), substituted = Buffer.from(compilerBytes);
  if (replacement !== "same-bytes-executable") substituted[500] ^= 1;
  const otherManifest = { schemaVersion: 1, binaryName, platform: "win32", arch: "x64", size: substituted.length, sha256: sha(substituted) };
  const originalWriteFile = fsPromises.writeFile;
  let replaced = false;
  try {
    fsPromises.writeFile = async (filename, ...args) => {
      const result = await originalWriteFile(filename, ...args);
      if (!replaced && filename === f.manifest) {
        // Deterministically replace the published pair AFTER the actual manifest write and
        // before the final verify resumes. Both the substitute PE and JSON are valid.
        replaced = true;
        if (replacement === "other-directory") {
          renameSync(f.release, path.join(path.dirname(f.release), "previous-release"));
          mkdirSync(f.release);
        } else {
          renameSync(f.binary, path.join(f.release, "previous-executable.exe"));
        }
        await originalWriteFile(f.binary, substituted, { flag: "wx" });
        await originalWriteFile(f.manifest, JSON.stringify(otherManifest) + "\n");
      }
      return result;
    };
    syncBuiltinESMExports();
    await assert.rejects(buildUserTerminalHelper(options(f, (_cmd, _args, opts) => {
      addCargoDepsAlias(emitCargo(opts, compilerBytes)); return { status: 0 };
    })), /directory|identity|changed|match/i);
    assert.equal(replaced, true);
    if (replacement === "other-directory") {
      // The foreign directory is not ours to clean. Report failure, leave its files untouched.
      assert.deepEqual(await readFile(f.binary), substituted);
      assert.deepEqual(JSON.parse(await readFile(f.manifest, "utf8")), otherManifest);
    } else {
      assert.equal(existsSync(f.manifest), false, "no successful receipt after a replaced executable");
    }
  } finally {
    fsPromises.writeFile = originalWriteFile;
    syncBuiltinESMExports();
  }
});

test("exclusive publication does not overwrite a competing final file or produce a manifest", async t => {
  const { buildUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  const competing = Buffer.from("untrusted competing output");
  await assert.rejects(buildUserTerminalHelper(options(f, (_cmd, _args, opts) => {
    const source = emitCargo(opts); addCargoDepsAlias(source);
    writeFileSync(f.binary, competing, { flag: "wx" });
    return { status: 0 };
  })), /EEXIST|already exists/i);
  assert.deepEqual(await readFile(f.binary), competing);
  assert.equal(existsSync(f.manifest), false);
});

test("Cargo nonzero, launch failure and success without an emitted binary cannot retain a previous manifest", async t => {
  const { buildUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  for (const run of [() => ({ status: 1 }), () => ({ error: Error("fixture launch error") }), () => ({ status: 0 })]) {
    await writeFile(f.binary, syntheticHistoryHelper()); await writeFile(f.manifest, "old");
    await assert.rejects(buildUserTerminalHelper(options(f, run)));
    assert.equal(existsSync(f.manifest), false);
  }
});

test("wrong architecture and invalid executable bytes fail before manifest publication", async t => {
  const { buildUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  const arm = syntheticHistoryHelper(); arm.writeUInt16LE(0xaa64, 132);
  for (const bytes of [syntheticHistoryHelper({ pe32: true }), arm, Buffer.from("not a PE")]) {
    await assert.rejects(buildUserTerminalHelper(options(f, (_cmd, _args, opts) => { emitCargo(opts, bytes); return { status: 0 }; })), /(?:x64|PE|executable)/i);
    assert.equal(existsSync(f.manifest), false);
  }
  for (const [platform, arch] of [["linux", "x64"], ["win32", "arm64"]]) {
    await assert.rejects(buildUserTerminalHelper({ ...options(f, () => assert.fail("must not launch Cargo")), platform, arch }), /Windows x64/i);
  }
});

test("post-package verification rejects changed bytes, noncanonical manifest and mismatched sizes", async t => {
  const { buildUserTerminalHelper, verifyUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  await buildUserTerminalHelper(options(f, emit()));
  const original = JSON.parse(await readFile(f.manifest, "utf8"));
  const changed = syntheticHistoryHelper(); changed[500] = 1;
  await writeFile(f.binary, changed);
  await assert.rejects(verifyUserTerminalHelper(f.release), /hash|digest|integrity/i);
  await writeFile(f.binary, syntheticHistoryHelper());
  for (const invalid of [{ ...original, extra: true }, { ...original, size: original.size + 1 }, { ...original, arch: "arm64" }, { ...original, sha256: original.sha256.toUpperCase() }]) {
    await writeFile(f.manifest, JSON.stringify(invalid));
    await assert.rejects(verifyUserTerminalHelper(f.release));
  }
});

test("Windows hard-link and reparse directory aliases do not qualify as a trusted helper", async t => {
  const { buildUserTerminalHelper, verifyUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  await buildUserTerminalHelper(options(f, emit()));
  const binaryAlias = path.join(f.release, "alias.exe");
  await link(f.binary, binaryAlias);
  await assert.rejects(verifyUserTerminalHelper(f.release), /regular|link|identity/i);
  await rm(binaryAlias); await verifyUserTerminalHelper(f.release);
  const manifestAlias = path.join(f.release, "alias.json");
  await link(f.manifest, manifestAlias);
  await assert.rejects(verifyUserTerminalHelper(f.release), /regular|link|identity/i);
  await rm(manifestAlias);
  const alias = path.join(f.root, "reparse-release");
  await symlink(f.release, alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(verifyUserTerminalHelper(alias), /link|canonical|directory|reparse/i);
  await rm(alias);
});

test("Windows packaging explicitly builds and verifies the native pair, never auto-builds it during ordinary development", async () => {
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const builder = YAML.parse(await readFile(new URL("../../electron-builder.yml", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["build:user-terminal-helper"], "node scripts/build/user-terminal-helper.mjs");
  assert.equal(pkg.scripts["verify:user-terminal-helper"], "node scripts/build/user-terminal-helper.mjs --verify");
  assert.doesNotMatch(pkg.scripts.dev, /user-terminal-helper/);
  for (const key of ["package:win", "package:win:dir"]) {
    const steps = pkg.scripts[key].split(" && ");
    const pack = steps.findIndex(step => step.startsWith("electron-builder --win"));
    const build = steps.indexOf("pnpm run build:user-terminal-helper");
    const verify = steps.indexOf("pnpm run verify:user-terminal-helper");
    const installedVerify = steps.indexOf("pnpm run verify:user-terminal-helper release/win-unpacked/resources/bin");
    assert.ok(build >= 0 && build < verify && verify < pack && pack < installedVerify, key);
  }
  for (const name of [binaryName, manifestName]) {
    assert.deepEqual(builder.extraResources.filter(entry => entry.to === `bin/${name}`), [{ from: `native/target/release/${name}`, to: `bin/${name}` }]);
  }
  assert.deepEqual(builder.extraFiles.filter(entry => entry.to === "licenses/Xterm-LICENSE"), [{ from: "node_modules/@xterm/xterm/LICENSE", to: "licenses/Xterm-LICENSE" }]);
});
