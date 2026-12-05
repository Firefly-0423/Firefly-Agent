// Prepare the bundled Cua Driver: download (or reuse cache), verify SHA-256,
// safely extract, and verify every unpacked file and PE x64 header before staging.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, pipeline as streamPipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { extractZip } from "../../src/shared/zip-extraction.ts";
import { rejectZipSymlink } from "../../src/shared/zip-entry-policy.ts";
import { verifyCuaDriverPackage } from "../verify/cua-driver/package.mjs";

const pipeline = promisify(streamPipeline);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DOWNLOAD_TIMEOUT_MS = 120_000;

export async function sha256File(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

async function matchesArchive(filePath, manifest) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (typeof manifest.size === "number" && info.size !== manifest.size) return false;
    return (await sha256File(filePath)) === manifest.sha256;
  } catch {
    return false;
  }
}

async function downloadFile(url, destination) {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: abortController.signal });
    if (!response.ok || !response.body) {
      throw new Error(`Cua Driver download failed: ${response.status} ${response.statusText}`);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
  } catch (error) {
    if (abortController.signal.aborted) throw new Error("Cua Driver download timed out after 120 seconds");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureVerifiedArchive({ manifest, cacheDir, download }) {
  await mkdir(cacheDir, { recursive: true });
  const archive = path.join(cacheDir, manifest.assetName);
  if (await matchesArchive(archive, manifest)) return archive;

  const partial = `${archive}.partial`;
  const candidates = [manifest.url, ...(Array.isArray(manifest.mirrors) ? manifest.mirrors : [])];
  let lastError;
  for (const url of candidates) {
    await rm(partial, { force: true });
    try {
      await download(url, partial);
      const info = await stat(partial);
      if (typeof manifest.size === "number" && info.size !== manifest.size) {
        throw new Error(`Cua Driver archive size mismatch: expected ${manifest.size}, received ${info.size}`);
      }
      const received = await sha256File(partial);
      if (received !== manifest.sha256) {
        throw new Error(`Cua Driver archive SHA-256 mismatch: expected ${manifest.sha256}, received ${received}`);
      }
      await rm(archive, { force: true });
      await rename(partial, archive);
      return archive;
    } catch (error) {
      lastError = error;
      await rm(partial, { force: true });
    }
  }
  throw lastError ?? new Error("Cua Driver download failed");
}

function normalizeZipEntryName(fileName, archivePrefix) {
  const normalized = fileName.replace(/\/$/, "");
  if (!archivePrefix) return normalized;
  const prefix = archivePrefix.endsWith("/") ? archivePrefix : `${archivePrefix}/`;
  const barePrefix = prefix.slice(0, -1);
  if (normalized === barePrefix) return "";
  if (!normalized.startsWith(prefix)) {
    throw new Error(`Unexpected zip entry outside archivePrefix (${prefix}): ${fileName}`);
  }
  return normalized.slice(prefix.length);
}

async function promoteExtractedPayload(rawDir, stageDir, manifest) {
  const prefix = manifest.archivePrefix ? manifest.archivePrefix.replace(/\/+$/, "") : "";
  if (!prefix) {
    await rename(rawDir, stageDir);
    return;
  }
  const entries = await readdir(rawDir, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory() || entries[0].name !== prefix) {
    throw new Error(`Expected single top-level directory "${prefix}" in archive`);
  }
  const innerDir = path.join(rawDir, prefix);
  const innerInfo = await lstat(innerDir);
  if (innerInfo.isSymbolicLink()) {
    throw new Error(`Archive top-level directory is a symlink: ${prefix}`);
  }
  await rename(innerDir, stageDir);
}

export async function prepareCuaDriver(options = {}) {
  const manifest = options.manifest ?? JSON.parse(
    await readFile(path.join(projectRoot, "vendor", "cua-driver-manifest.json"), "utf8"),
  );
  const cacheDir = options.cacheDir ?? path.join(projectRoot, ".cache", "cua-driver");
  const outputDir = options.outputDir ?? path.join(projectRoot, "resources", "bin", "cua-driver");
  const download = options.download ?? downloadFile;

  try {
    await access(outputDir);
    await verifyCuaDriverPackage(outputDir, { manifest });
    return "cached";
  } catch {
    // Re-prepare when staged output is missing or fails verification.
  }

  const archive = await ensureVerifiedArchive({ manifest, cacheDir, download });
  const expectedFiles = new Set(manifest.files.map(entry => entry.path));
  const rawExtractDir = `${outputDir}.extract-${process.pid}`;
  const stagingDir = `${outputDir}.tmp-${process.pid}`;
  await rm(rawExtractDir, { recursive: true, force: true });
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(path.dirname(outputDir), { recursive: true });

  try {
    const unpack = options.extract ?? ((archivePath, destination) => extractZip(archivePath, {
      dir: destination,
      onEntry: entry => {
        rejectZipSymlink(entry);
        const rel = normalizeZipEntryName(entry.fileName, manifest.archivePrefix);
        if (!rel || entry.fileName.endsWith("/")) return;
        if (!expectedFiles.has(rel)) {
          throw new Error(`Unexpected file in Cua Driver archive: ${rel}`);
        }
      },
    }));
    await unpack(archive, rawExtractDir);
    await promoteExtractedPayload(rawExtractDir, stagingDir, manifest);
    await verifyCuaDriverPackage(stagingDir, { manifest });
    await rm(outputDir, { recursive: true, force: true });
    await rename(stagingDir, outputDir);
  } finally {
    await rm(rawExtractDir, { recursive: true, force: true });
    await rm(stagingDir, { recursive: true, force: true });
  }
  return "prepared";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareCuaDriver()
    .then(outcome => console.log(`[cua-driver] ${outcome}`))
    .catch(error => {
      console.error(`[cua-driver] preparation failed: ${error.message}`);
      process.exitCode = 1;
    });
}
