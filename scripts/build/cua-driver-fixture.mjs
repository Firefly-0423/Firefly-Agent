import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function syntheticPe({ machine = 0x8664, magic = 0x20b, dll = false, seed = 0 } = {}) {
  const peOffset = 0x80;
  const optionalSize = magic === 0x10b ? 96 : 112;
  const sectionCount = 1;
  const totalSize = peOffset + 24 + optionalSize + sectionCount * 40 + 32;
  const buf = Buffer.alloc(totalSize);
  buf.write("MZ", 0, "ascii");
  buf.writeUInt32LE(peOffset, 60);
  buf.write("PE\0\0", peOffset, "ascii");
  buf.writeUInt16LE(machine, peOffset + 4);
  buf.writeUInt16LE(sectionCount, peOffset + 6);
  buf.writeUInt16LE(optionalSize, peOffset + 20);
  buf.writeUInt16LE(0x0002 | (dll ? 0x2000 : 0), peOffset + 22);
  buf.writeUInt16LE(magic, peOffset + 24);
  buf[totalSize - 1] = seed & 0xff;
  return buf;
}

export function buildFixtureFiles() {
  const files = {
    "LICENSE": Buffer.from("MIT License\nCopyright (c) 2025 Cua AI, Inc.\n"),
    "THIRD_PARTY_NOTICES.md": Buffer.from("# Third-party notices\n"),
    "cua_driver_abi.h": Buffer.from("typedef struct cua_driver cua_driver;\n"),
    "cua-driver.exe": syntheticPe({ dll: false, seed: 1 }),
    "cua-cursor-theme.exe": syntheticPe({ dll: false, seed: 2 }),
    "cua-driver-uia.exe": syntheticPe({ dll: false, seed: 3 }),
    "cua_driver_sdk.dll": syntheticPe({ dll: true, seed: 4 }),
    "cua_driver_node_runtime.node": syntheticPe({ dll: true, seed: 5 }),
  };
  const entries = Object.entries(files).filter(([rel]) =>
    rel.endsWith(".exe") || rel === "LICENSE" || rel === "THIRD_PARTY_NOTICES.md",
  ).map(([rel, buf]) => ({
    path: rel,
    size: buf.length,
    sha256: sha256(buf),
    ...(rel.endsWith(".exe") || rel.endsWith(".dll") || rel.endsWith(".node") ? { peArch: "x64" } : {}),
  }));
  return { files, entries };
}

export async function createCuaFixture(t, { mutateFiles } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cua-driver-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { files, entries } = buildFixtureFiles();
  if (mutateFiles) mutateFiles(files, entries);

  const prefix = "cua-driver-rs-0.73.1-windows-x86_64/";
  const zip = new JSZip();
  for (const [rel, buf] of Object.entries(files)) {
    zip.file(`${prefix}${rel}`, buf);
  }
  const archiveBytes = await zip.generateAsync({ type: "nodebuffer", platform: "UNIX" });

  const manifest = {
    name: "Cua Driver (Windows x86_64)",
    version: "0.73.1",
    tag: "cua-driver-rs-v0.73.1",
    sourceCommit: "ae2bd1d0ffc2eedb327f4169e220c1bdb059bbc1",
    assetName: "cua-driver-rs-0.73.1-windows-x86_64.zip",
    url: "https://downloads.invalid/cua-driver-rs-0.73.1-windows-x86_64.zip",
    mirrors: [],
    size: archiveBytes.length,
    sha256: sha256(archiveBytes),
    archivePrefix: prefix,
    binaryPath: "cua-driver.exe",
    resourceDir: "bin/cua-driver",
    files: entries,
  };

  const cacheDir = path.join(root, "cache");
  const outputDir = path.join(root, "resources", "bin", "cua-driver");

  return {
    root,
    cacheDir,
    outputDir,
    files,
    manifest,
    archiveBytes,
    async populateOutputDir() {
      await mkdir(outputDir, { recursive: true });
      for (const { path: rel } of entries) {
        const buf = files[rel];
        const dest = path.join(outputDir, rel);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, buf);
      }
    },
  };
}
