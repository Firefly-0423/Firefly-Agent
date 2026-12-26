import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, link, symlink, rm, realpath } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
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
const emit = f => () => { writeFileSync(f.binary, syntheticHistoryHelper()); return { status: 0 }; };

test("manual terminal build removes old artifacts, calls exact locked offline Cargo and proves new x64 PE bytes", async t => {
  const { buildUserTerminalHelper, verifyUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  await writeFile(f.binary, "stale-binary"); await writeFile(f.manifest, "stale-manifest");
  const bytes = syntheticHistoryHelper(); let actual;
  const result = await buildUserTerminalHelper(options(f, (cmd, args, opts) => {
    actual = { cmd, args, opts };
    assert.equal(existsSync(f.binary), false); assert.equal(existsSync(f.manifest), false);
    writeFileSync(f.binary, bytes); return { status: 0 };
  }));
  assert.equal(actual.cmd, "cargo");
  assert.deepEqual(actual.args, ["build", "--release", "--locked", "--offline", "--manifest-path", "native/Cargo.toml", "--features", "user-terminal", "--bin", "firefly-user-terminal"]);
  assert.equal(actual.opts.cwd, f.root); assert.equal(actual.opts.shell, false);
  assert.equal(actual.opts.env.CARGO_TARGET_DIR, path.join(f.root, "native", "target"));
  const expected = { schemaVersion: 1, binaryName, platform: "win32", arch: "x64", size: bytes.length, sha256: sha(bytes) };
  assert.deepEqual(JSON.parse(await readFile(f.manifest, "utf8")), expected);
  assert.deepEqual(result, { helperPath: f.binary, manifestPath: f.manifest, ...expected });
  assert.deepEqual(await verifyUserTerminalHelper(f.release), result);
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
    await assert.rejects(buildUserTerminalHelper(options(f, () => { writeFileSync(f.binary, bytes); return { status: 0 }; })), /(?:x64|PE|executable)/i);
    assert.equal(existsSync(f.manifest), false);
  }
  for (const [platform, arch] of [["linux", "x64"], ["win32", "arm64"]]) {
    await assert.rejects(buildUserTerminalHelper({ ...options(f, () => assert.fail("must not launch Cargo")), platform, arch }), /Windows x64/i);
  }
});

test("post-package verification rejects changed bytes, noncanonical manifest and mismatched sizes", async t => {
  const { buildUserTerminalHelper, verifyUserTerminalHelper } = await import(modulePath);
  const f = await fixture(t);
  await buildUserTerminalHelper(options(f, emit(f)));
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
  await buildUserTerminalHelper(options(f, emit(f)));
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
