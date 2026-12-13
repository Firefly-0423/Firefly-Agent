import assert from "node:assert/strict";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { createCuaFixture, sha256, syntheticPe } from "./cua-driver-fixture.mjs";
import { prepareCuaDriver } from "./prepare-cua-driver.mjs";

test("prepareCuaDriver downloads, verifies, extracts, and reuses valid staged output", async t => {
  const f = await createCuaFixture(t);
  let downloads = 0;
  const download = async (_url, dest) => {
    downloads++;
    await writeFile(dest, f.archiveBytes);
  };

  const first = await prepareCuaDriver({
    manifest: f.manifest,
    cacheDir: f.cacheDir,
    outputDir: f.outputDir,
    download,
  });
  assert.equal(first, "prepared");
  assert.equal(downloads, 1);
  assert.deepEqual(
    await readFile(path.join(f.outputDir, "cua-driver.exe")),
    f.files["cua-driver.exe"],
  );

  const second = await prepareCuaDriver({
    manifest: f.manifest,
    cacheDir: f.cacheDir,
    outputDir: f.outputDir,
    download: async () => assert.fail("cached stage must not download"),
  });
  assert.equal(second, "cached");
});

test("prepareCuaDriver rejects bad archive SHA-256 before extraction", async t => {
  const f = await createCuaFixture(t);
  let extractions = 0;
  await assert.rejects(
    prepareCuaDriver({
      manifest: { ...f.manifest, sha256: "0".repeat(64) },
      cacheDir: f.cacheDir,
      outputDir: f.outputDir,
      download: async (_url, dest) => writeFile(dest, f.archiveBytes),
      extract: async () => { extractions++; },
    }),
    /SHA-256 mismatch/,
  );
  assert.equal(extractions, 0);
  await assert.rejects(access(f.outputDir), { code: "ENOENT" });
});

test("prepareCuaDriver rejects zip-slip / out-of-bounds paths and symlinks in archive", async t => {
  for (const [label, buildZip, pattern] of [
    [
      "zip-slip traversal",
      async f => {
        const zip = new JSZip();
        zip.file(`${f.manifest.archivePrefix}../../evil.exe`, Buffer.from("evil"));
        return zip.generateAsync({ type: "nodebuffer", platform: "UNIX" });
      },
      /invalid relative path|ZIP_UNSAFE_PATH/,
    ],
    [
      "entry outside archivePrefix",
      async f => {
        const zip = new JSZip();
        zip.file("other-prefix/cua-driver.exe", f.files["cua-driver.exe"]);
        return zip.generateAsync({ type: "nodebuffer", platform: "UNIX" });
      },
      /outside archivePrefix/,
    ],
    [
      "symlink entry in zip",
      async f => {
        const zip = new JSZip();
        zip.file(`${f.manifest.archivePrefix}cua-driver.exe`, "../target", { unixPermissions: 0o120777 });
        return zip.generateAsync({ type: "nodebuffer", platform: "UNIX" });
      },
      /ZIP_SYMLINK_FORBIDDEN/,
    ],
  ]) {
    await t.test(label, async st => {
      const f = await createCuaFixture(st);
      const bytes = await buildZip(f);
      const manifest = { ...f.manifest, size: bytes.length, sha256: sha256(bytes) };
      await assert.rejects(
        prepareCuaDriver({
          manifest,
          cacheDir: f.cacheDir,
          outputDir: f.outputDir,
          download: async (_url, dest) => writeFile(dest, bytes),
        }),
        pattern,
      );
      await assert.rejects(access(f.outputDir), { code: "ENOENT" });
    });
  }
});

test("prepareCuaDriver extracts only listed archive members and clears stale output", async t => {
  const fExtra = await createCuaFixture(t, {
    mutateFiles: files => { files["unexpected.txt"] = Buffer.from("extra"); },
  });
  await fExtra.populateOutputDir();
  for (const name of ["cua_driver_sdk.dll", "cua_driver_node_runtime.node", "cua_driver_abi.h", "stale.txt"]) {
    await writeFile(path.join(fExtra.outputDir, name), "stale");
  }
  await mkdir(fExtra.cacheDir, { recursive: true });
  await writeFile(path.join(fExtra.cacheDir, fExtra.manifest.assetName), fExtra.archiveBytes);
  assert.equal(
    await prepareCuaDriver({
      manifest: fExtra.manifest,
      cacheDir: fExtra.cacheDir,
      outputDir: fExtra.outputDir,
      download: async () => assert.fail("verified archive cache must not download"),
    }),
    "prepared",
  );
  assert.deepEqual((await readdir(fExtra.outputDir)).sort(), [
    "LICENSE", "THIRD_PARTY_NOTICES.md", "cua-cursor-theme.exe", "cua-driver-uia.exe", "cua-driver.exe",
  ]);
});

test("prepareCuaDriver rejects a missing listed archive member without publishing output", async t => {
  const fMissing = await createCuaFixture(t, {
    mutateFiles: files => { delete files["LICENSE"]; },
  });
  await assert.rejects(
    prepareCuaDriver({
      manifest: fMissing.manifest,
      cacheDir: fMissing.cacheDir,
      outputDir: fMissing.outputDir,
      download: async (_url, dest) => writeFile(dest, fMissing.archiveBytes),
    }),
    /missing: LICENSE/,
  );
  await assert.rejects(access(fMissing.outputDir), { code: "ENOENT" });
});

test("prepareCuaDriver rejects wrong PE architecture even when archive hash matches", async t => {
  const f = await createCuaFixture(t, {
    mutateFiles: (files, entries) => {
      const badExe = syntheticPe({ machine: 0x14c, magic: 0x10b, dll: false, seed: 9 });
      files["cua-driver.exe"] = badExe;
      const entry = entries.find(item => item.path === "cua-driver.exe");
      entry.size = badExe.length;
      entry.sha256 = sha256(badExe);
    },
  });
  await mkdir(f.outputDir, { recursive: true });
  await writeFile(path.join(f.outputDir, "keep.txt"), "existing");
  await assert.rejects(
    prepareCuaDriver({
      manifest: f.manifest,
      cacheDir: f.cacheDir,
      outputDir: f.outputDir,
      download: async (_url, dest) => writeFile(dest, f.archiveBytes),
    }),
    /expected x64 machine 0x8664/,
  );
  await assert.rejects(access(f.outputDir), { code: "ENOENT" });
});
