import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createCuaFixture, sha256, syntheticPe } from "../../build/cua-driver-fixture.mjs";
import { verifyCuaDriverPackage } from "./package.mjs";

test("verifyCuaDriverPackage accepts an intact packaged directory", async t => {
  const f = await createCuaFixture(t);
  await f.populateOutputDir();
  const result = await verifyCuaDriverPackage(f.outputDir, { manifest: f.manifest });
  assert.deepEqual(result, { directory: f.outputDir, version: "0.73.1", fileCount: 5 });
});

test("verifyCuaDriverPackage rejects missing and unexpected extra files", async t => {
  const fMissing = await createCuaFixture(t);
  await fMissing.populateOutputDir();
  await rm(path.join(fMissing.outputDir, "LICENSE"));
  await assert.rejects(
    verifyCuaDriverPackage(fMissing.outputDir, { manifest: fMissing.manifest }),
    /missing: LICENSE/,
  );

  const fExtra = await createCuaFixture(t);
  await fExtra.populateOutputDir();
  await writeFile(path.join(fExtra.outputDir, "cua_driver_sdk.dll"), fExtra.files["cua_driver_sdk.dll"]);
  await assert.rejects(
    verifyCuaDriverPackage(fExtra.outputDir, { manifest: fExtra.manifest }),
    /extra: cua_driver_sdk\.dll/,
  );
});

test("verifyCuaDriverPackage rejects same-size tampered file and wrong-size file", async t => {
  const fTampered = await createCuaFixture(t);
  await fTampered.populateOutputDir();
  const tampered = Buffer.from(fTampered.files["cua-driver.exe"]);
  tampered[tampered.length - 1] ^= 0xff;
  await writeFile(path.join(fTampered.outputDir, "cua-driver.exe"), tampered);
  await assert.rejects(
    verifyCuaDriverPackage(fTampered.outputDir, { manifest: fTampered.manifest }),
    /cua-driver\.exe SHA-256 mismatch/,
  );

  const fWrongSize = await createCuaFixture(t);
  await fWrongSize.populateOutputDir();
  await writeFile(path.join(fWrongSize.outputDir, "LICENSE"), "short");
  await assert.rejects(
    verifyCuaDriverPackage(fWrongSize.outputDir, { manifest: fWrongSize.manifest }),
    /LICENSE size mismatch/,
  );
});

test("verifyCuaDriverPackage rejects wrong PE architecture and invalid PE headers", async t => {
  for (const [label, targetFile, badBytes, pattern] of [
    ["x86 exe", "cua-driver.exe", syntheticPe({ machine: 0x14c, magic: 0x10b, dll: false }), /expected x64 machine 0x8664/],
    ["arm64 UIA exe", "cua-driver-uia.exe", syntheticPe({ machine: 0xaa64, magic: 0x20b }), /expected x64 machine 0x8664/],
    ["non-PE cursor exe", "cua-cursor-theme.exe", Buffer.from("not-a-pe"), /truncated header|missing MZ/],
    ["exe marked as DLL", "cua-driver.exe", syntheticPe({ machine: 0x8664, magic: 0x20b, dll: true }), /unexpected DLL characteristic/],
  ]) {
    await t.test(label, async st => {
      const f = await createCuaFixture(st);
      await f.populateOutputDir();
      await writeFile(path.join(f.outputDir, targetFile), badBytes);
      const entry = f.manifest.files.find(item => item.path === targetFile);
      entry.size = badBytes.length;
      entry.sha256 = sha256(badBytes);
      await assert.rejects(
        verifyCuaDriverPackage(f.outputDir, { manifest: f.manifest }),
        pattern,
      );
    });
  }
});

test("verifyCuaDriverPackage rejects symlinks and reparse points (junctions)", async t => {
  const f = await createCuaFixture(t);
  await f.populateOutputDir();
  const junctionTarget = path.join(f.root, "external-dir");
  await mkdir(junctionTarget, { recursive: true });
  try {
    await symlink(junctionTarget, path.join(f.outputDir, "linked-dir"), "junction");
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    t.skip(`Junction creation is unavailable in this environment: ${error.code}`);
    return;
  }
  await assert.rejects(
    verifyCuaDriverPackage(f.outputDir, { manifest: f.manifest }),
    /Symlink or reparse point rejected/,
  );
});
