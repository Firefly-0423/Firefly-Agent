
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const compiler = process.env.FIREFLY_TEST_MAKENSIS;
const skip = process.platform !== "win32" ? "Windows NSIS fixtures only" :
  !compiler ? "Set FIREFLY_TEST_MAKENSIS and NSISDIR to the pinned electron-builder compiler" : false;
const include = fileURLToPath(new URL("../../build/installer.nsh", import.meta.url));

async function present(file) {
  try { await stat(file); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
async function fixture(t, sections, silent) {
  const root = await mkdtemp(path.join(os.tmpdir(), "firefly-installer-preserve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = path.join(root, "application"), handoff = path.join(root, ".Firefly.content-preserve");
  const perUser = path.join(root, "per-user-application");
  const exe = path.join(root, "fixture.exe"), script = path.join(root, "fixture.nsi");
  const marker = path.join(root, "would-proceed");
  await mkdir(install);
  const body = sections({ install, handoff });
  const injectedDecision = silent ? [
    "Var hasPerMachineInstallation", "Var FixtureAdmin",
    // Only the admission inputs are synthetic. The actual .onInit macro runs as NSIS code; no UAC or registry writes.
    '!define UAC_IsAdmin `$FixtureAdmin == "1"`',
    "!macro setInstallModePerAllUsers", '  StrCpy $installMode "all"', '  StrCpy $INSTDIR "' + install + '"', "!macroend",
  ] : [];
  const init = silent ? [
    "Function .onInit", '  StrCpy $INSTDIR "' + perUser + '"', '  StrCpy $installMode "CurrentUser"',
    '  StrCpy $hasPerMachineInstallation "' + (silent.machine ? "1" : "0") + '"',
    '  StrCpy $FixtureAdmin "' + (silent.admin ? "1" : "0") + '"',
    "  !insertmacro customInit", "FunctionEnd",
  ] : [];

  await writeFile(script, [
    "Unicode true", "!include LogicLib.nsh",
    "!define VERSION 1.2.2", "Var installMode", ...injectedDecision,
    '!define INSTALL_REGISTRY_KEY "Software\\FireflySyntheticPreserveFixture"',
    '!define UNINSTALL_REGISTRY_KEY "Software\\FireflySyntheticPreserveFixture\\Uninstall"',
    '!include "' + include + '"', 'Name "Firefly isolated preservation fixture"',
    "Function FixtureInstFilesPre", '  StrCpy $installMode "CurrentUser"', "FunctionEnd",
    "!define MUI_PAGE_CUSTOMFUNCTION_PRE FixtureInstFilesPre", "!insertmacro customPageAfterChangeDir",
    'OutFile "' + exe + '"', "SilentInstall silent", "RequestExecutionLevel user",
    ...init, "Section",
    ...(silent ? [] : ['  StrCpy $INSTDIR "' + install + '"', '  StrCpy $installMode "CurrentUser"']), ...body,
    '  FileOpen $0 "' + marker + '" w', '  FileWrite $0 "Safe to continue"', "  FileClose $0",
    "SectionEnd", "",
  ].join("\r\n"), "utf8");
  await exec(compiler, ["/V2", script], { cwd: root, windowsHide: true, timeout: 30_000 });
  return {
    root, install, perUser, handoff, marker,
    run: () => exec(exe, ["/S"], { cwd: root, windowsHide: true, timeout: 20_000 }),
  };
}
async function put(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, value, "utf8");
}

test("Windows NSIS archives a previous handoff and protects two successive upgrades", { skip }, async t => {
  const f = await fixture(t, () => ["  Call FireflyBeforeInstallFiles", "  !insertmacro FireflyStashUserContent"]);
  await put(path.join(f.handoff, "skills", "older.txt"), "author's prior disk copy");
  for (const revision of ["first", "second"]) {
    await put(path.join(f.install, "prompts", "custom.md"), "prompt " + revision);
    await put(path.join(f.install, "skills", "my-tool", "SKILL.md"), "skill " + revision);
    await f.run();
    assert.equal(await present(path.join(f.install, "skills")), false);
    assert.equal(await present(path.join(f.install, "prompts")), false);
    assert.equal(await readFile(path.join(f.handoff, "prompts", "custom.md"), "utf8"), "prompt " + revision);
    assert.equal(await readFile(path.join(f.handoff, "skills", "my-tool", "SKILL.md"), "utf8"), "skill " + revision);
    const archived = path.join(f.root, ".Firefly.content-recovery-app-" + revision);
    // The application handoff is tested separately; keep its preserved original in this simulated round.
    await rename(f.handoff, archived);
    assert.equal(await readFile(path.join(archived, "skills", "my-tool", "SKILL.md"), "utf8"), "skill " + revision);
  }
  const archives = (await readdir(f.root)).filter(name => name.endsWith(".Firefly-recovery"));
  assert.equal(archives.length, 1);
  assert.equal(await readFile(path.join(f.root, archives[0], "skills", "older.txt"), "utf8"), "author's prior disk copy");
});

test("Windows NSIS aborts instead of overwriting a protected destination", { skip }, async t => {
  const f = await fixture(t, ({ install, handoff }) => [
    '  !insertmacro FireflyVerifiedRename "' + path.join(install, "skills") + '" "' + path.join(handoff, "skills") + '"',
  ]);
  const source = path.join(f.install, "skills", "current.txt"), preserved = path.join(f.handoff, "skills", "prior.txt");
  await put(source, "current");
  await put(preserved, "prior");
  await assert.rejects(f.run(), { code: 14 });
  assert.equal(await present(f.marker), false);
  assert.equal(await readFile(source, "utf8"), "current");
  assert.equal(await readFile(preserved, "utf8"), "prior");
});

test("Windows NSIS stops before staging fresh content when a prior archive cannot be renamed", { skip }, async t => {
  const f = await fixture(t, () => ["  !insertmacro FireflyStashUserContent"]);
  const source = path.join(f.install, "skills", "current.txt"), preserved = path.join(f.handoff, "skills", "prior.txt");
  await put(source, "current");
  await put(preserved, "prior");
  const previousCwd = process.cwd();
  try {
    // A native Windows current-directory handle keeps this disposable directory in use during the rename.
    process.chdir(path.join(f.handoff, "skills"));
    await assert.rejects(f.run(), { code: 14 });
  } finally { process.chdir(previousCwd); }
  assert.equal(await present(f.marker), false);
  assert.equal(await readFile(source, "utf8"), "current");
  assert.equal(await readFile(preserved, "utf8"), "prior");
});

test("the silent NSIS outer instance leaves old sources untouched for the framework elevation", { skip }, async t => {
  const f = await fixture(t, () => [], { machine: true, admin: false });
  const oldSkill = path.join(f.install, "skills", "my-tool", "SKILL.md");
  const competingSkill = path.join(f.perUser, "skills", "profile-tool", "SKILL.md");
  await put(oldSkill, "machine");
  await put(competingSkill, "per user");
  await f.run();
  assert.equal(await present(f.marker), true); // did not exit before the enclosing framework can elevate
  assert.equal(await present(f.handoff), false);
  assert.equal(await readFile(oldSkill, "utf8"), "machine");
  assert.equal(await readFile(competingSkill, "utf8"), "per user");
});

test("the silent NSIS admitted machine branch first selects the machine root, even if startup defaulted to current user", { skip }, async t => {
  const f = await fixture(t, () => [], { machine: true, admin: true });
  const oldSkill = path.join(f.install, "skills", "my-tool", "SKILL.md");
  const competingSkill = path.join(f.perUser, "skills", "profile-tool", "SKILL.md");
  await put(oldSkill, "machine");
  await put(competingSkill, "per user");
  await f.run();
  assert.equal(await present(f.marker), true);
  assert.equal(await readFile(path.join(f.handoff, "skills", "my-tool", "SKILL.md"), "utf8"), "machine");
  assert.equal(await present(oldSkill), false);
  assert.equal(await readFile(competingSkill, "utf8"), "per user");
});

test("the silent NSIS per-user upgrade remains available without asking for elevation", { skip }, async t => {
  const f = await fixture(t, () => [], { machine: false, admin: false });
  const perUserSkill = path.join(f.perUser, "skills", "profile-tool", "SKILL.md");
  await put(perUserSkill, "per user");
  await f.run();
  assert.equal(await present(f.marker), true);
  assert.equal(await readFile(path.join(f.handoff, "skills", "profile-tool", "SKILL.md"), "utf8"), "per user");
  assert.equal(await present(perUserSkill), false);
});
