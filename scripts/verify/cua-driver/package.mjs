// Packaging verification for the bundled Cua Driver: checks exact file inventory,
// sizes, SHA-256 digests, PE x64 headers, and rejects symlinks/reparse points.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const defaultManifestPath = path.join(repoRoot, "vendor", "cua-driver-manifest.json");
const PE_MACHINE_AMD64 = 0x8664;
const PE32_PLUS_MAGIC = 0x20b;
const IMAGE_FILE_EXECUTABLE_IMAGE = 0x0002;
const IMAGE_FILE_DLL = 0x2000;

export async function sha256File(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

export async function verifyPeX64(filePath, { expectDll = false } = {}) {
  const handle = await open(filePath, "r");
  try {
    const metadata = await handle.stat();
    const invalid = reason => new Error(`Invalid Windows PE x64 binary (${reason}): ${filePath}`);
    const readHeader = async (offset, length) => {
      if (offset < 0 || offset + length > metadata.size) throw invalid("truncated header");
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw invalid("short read");
      return buffer;
    };

    const dos = await readHeader(0, 64);
    if (dos.toString("ascii", 0, 2) !== "MZ") throw invalid("missing MZ signature");
    const peOffset = dos.readUInt32LE(60);
    if (peOffset < 64) throw invalid("invalid PE offset");

    const pe = await readHeader(peOffset, 24);
    if (!pe.subarray(0, 4).equals(Buffer.from([0x50, 0x45, 0, 0]))) throw invalid("missing PE signature");
    const machine = pe.readUInt16LE(4);
    if (machine !== PE_MACHINE_AMD64) {
      throw invalid(`expected x64 machine 0x8664, got 0x${machine.toString(16)}`);
    }
    const sections = pe.readUInt16LE(6);
    const optionalSize = pe.readUInt16LE(20);
    const characteristics = pe.readUInt16LE(22);
    if (sections === 0 || sections > 96) throw invalid("invalid section count");
    if (!(characteristics & IMAGE_FILE_EXECUTABLE_IMAGE)) throw invalid("not an executable image");
    const isDll = Boolean(characteristics & IMAGE_FILE_DLL);
    if (expectDll !== isDll) {
      throw invalid(expectDll ? "expected DLL/node module characteristic" : "unexpected DLL characteristic on executable");
    }

    const optional = await readHeader(peOffset + 24, 2);
    const magic = optional.readUInt16LE(0);
    if (magic !== PE32_PLUS_MAGIC) throw invalid(`expected PE32+ magic 0x20b, got 0x${magic.toString(16)}`);
    if (optionalSize < 112 || peOffset + 24 + optionalSize + sections * 40 > metadata.size) {
      throw invalid("invalid optional header or section table bounds");
    }
  } finally {
    await handle.close();
  }
}

async function collectFilesNoSymlinks(directory, base = directory) {
  const dirInfo = await lstat(directory);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`Cua Driver path is not a regular directory (symlink/reparse rejected): ${directory}`);
  }
  const results = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) {
      throw new Error(`Symlink or reparse point rejected in Cua Driver directory: ${full}`);
    }
    if (info.isDirectory()) {
      results.push(...await collectFilesNoSymlinks(full, base));
    } else if (info.isFile()) {
      results.push(path.relative(base, full).replace(/\\/g, "/"));
    } else {
      throw new Error(`Unsupported file type in Cua Driver directory: ${full}`);
    }
  }
  return results.sort();
}

export async function verifyCuaDriverPackage(directory, options = {}) {
  const manifest = options.manifest ?? JSON.parse(await readFile(defaultManifestPath, "utf8"));
  assert(manifest && Array.isArray(manifest.files) && manifest.files.length > 0, "invalid cua-driver-manifest.json");

  const resolvedDir = path.resolve(directory ?? path.join(repoRoot, "resources", "bin", "cua-driver"));
  const actualFiles = await collectFilesNoSymlinks(resolvedDir);
  const expectedFiles = manifest.files.map(entry => entry.path).sort();

  const missing = expectedFiles.filter(file => !actualFiles.includes(file));
  const extra = actualFiles.filter(file => !expectedFiles.includes(file));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `Cua Driver file inventory mismatch (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
    );
  }

  for (const entry of manifest.files) {
    const filePath = path.join(resolvedDir, entry.path);
    const info = await lstat(filePath);
    assert(info.isFile() && !info.isSymbolicLink(), `${entry.path} is not a regular file`);
    assert.equal(info.size, entry.size, `${entry.path} size mismatch: expected ${entry.size}, got ${info.size}`);
    const actualSha256 = await sha256File(filePath);
    assert.equal(actualSha256, entry.sha256, `${entry.path} SHA-256 mismatch`);

    if (entry.peArch) {
      assert.equal(entry.peArch, "x64", `unsupported peArch for ${entry.path}: ${entry.peArch}`);
      const expectDll = entry.path.endsWith(".dll") || entry.path.endsWith(".node");
      await verifyPeX64(filePath, { expectDll });
    }
  }

  return { directory: resolvedDir, version: manifest.version, fileCount: manifest.files.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
  verifyCuaDriverPackage(target)
    .then(result => console.log(`[cua-driver] verified ${result.fileCount} files (v${result.version}) in ${result.directory}`))
    .catch(error => {
      console.error(`[cua-driver] verification failed: ${error.message}`);
      process.exitCode = 1;
    });
}
