// Build and attest only the fixed Windows x64 terminal helper; verification never executes it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRootDefault = fileURLToPath(new URL("../../", import.meta.url));
const binaryName = "firefly-user-terminal.exe";
const manifestName = "firefly-user-terminal-manifest.json";
const manifestLimit = 1024;
const binaryLimit = 64 * 1024 * 1024;
const canonicalKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const samePath = (left, right) => canonicalKey(left) === canonicalKey(right);

async function ensureDirectory(directory, create = false) {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of path.relative(root, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let entry;
    try { entry = await lstat(current); }
    catch (error) {
      if (!create || error?.code !== "ENOENT") throw error;
      await mkdir(current); entry = await lstat(current);
    }
    if (entry.isSymbolicLink() || !entry.isDirectory() || !samePath(await realpath(current), current)) {
      throw new Error("Terminal helper directory is not a canonical, non-link directory");
    }
  }
  return absolute;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.nlink === b.nlink
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
async function ordinaryFile(filename) {
  await ensureDirectory(path.dirname(filename));
  const item = await lstat(filename, { bigint: true });
  if (!item.isFile() || item.isSymbolicLink() || item.nlink !== 1n || !samePath(await realpath(filename), filename)) {
    throw new Error("Terminal helper artifact must be a regular single-link file with canonical identity");
  }
  return item;
}

// All measured bytes belong to the one opened file, not a pathname reopened for hashing.
async function readArtifact(filename, limit) {
  const prior = await ordinaryFile(filename);
  if (prior.size <= 0n || prior.size > BigInt(limit)) throw new Error("Terminal helper artifact size is invalid");
  const handle = await open(filename, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !sameFile(prior, opened)) throw new Error("Terminal helper artifact identity changed");
    const bytes = Buffer.alloc(Number(opened.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("Terminal helper artifact changed while reading");
      offset += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, bytes.length)).bytesRead !== 0
      || !sameFile(opened, await handle.stat({ bigint: true }))
      || !sameFile(opened, await ordinaryFile(filename))) {
      throw new Error("Terminal helper artifact changed while reading");
    }
    return bytes;
  } finally { await handle.close(); }
}

// Cargo's compiler output may have one exact alias in the compiler-only deps directory.
// This exception is never used by the final artifact or manifest verification.
async function compilerFile(release) {
  const filename = path.join(await ensureDirectory(release), binaryName);
  const item = await lstat(filename, { bigint: true });
  const invalid = () => new Error("Terminal helper compiler output has an invalid link or file identity");
  if (!item.isFile() || item.isSymbolicLink() || !samePath(await realpath(filename), filename)
    || (item.nlink !== 1n && item.nlink !== 2n)) throw invalid();
  if (item.nlink === 2n) {
    const deps = await ensureDirectory(path.join(release, "deps"));
    const alias = path.join(deps, "firefly_user_terminal.exe");
    const linked = await lstat(alias, { bigint: true });
    if (!linked.isFile() || linked.isSymbolicLink() || !samePath(await realpath(alias), alias)
      || !sameFile(item, linked)) throw invalid();
  }
  return item;
}

async function readCompilerArtifact(release) {
  const filename = path.join(release, binaryName);
  const prior = await compilerFile(release);
  if (prior.size <= 0n || prior.size > BigInt(binaryLimit)) throw new Error("Terminal helper compiler output size is invalid");
  const handle = await open(filename, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(prior, opened)) throw new Error("Terminal helper compiler output identity changed");
    const bytes = Buffer.alloc(Number(opened.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("Terminal helper compiler output changed while reading");
      offset += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, bytes.length)).bytesRead !== 0
      || !sameFile(opened, await handle.stat({ bigint: true }))
      || !sameFile(opened, await compilerFile(release))) {
      throw new Error("Terminal helper compiler output changed while reading");
    }
    return { bytes, identity: opened };
  } finally { await handle.close(); }
}

function verifyX64Executable(bytes) {
  const invalid = () => new Error("Terminal helper is not a Windows x64 PE executable");
  if (bytes.length < 64 || bytes.toString("ascii", 0, 2) !== "MZ") throw invalid();
  const pe = bytes.readUInt32LE(60);
  if (pe < 64 || pe + 26 > bytes.length || !bytes.subarray(pe, pe + 4).equals(Buffer.from([0x50, 0x45, 0, 0]))) throw invalid();
  const sections = bytes.readUInt16LE(pe + 6);
  const optional = bytes.readUInt16LE(pe + 20);
  const characteristics = bytes.readUInt16LE(pe + 22);
  if (bytes.readUInt16LE(pe + 4) !== 0x8664 || sections === 0 || sections > 96
    || !(characteristics & 0x0002) || characteristics & 0x2000 || optional < 112
    || bytes.readUInt16LE(pe + 24) !== 0x20b || pe + 24 + optional + 40 * sections > bytes.length) throw invalid();
}

async function measureBinary(helperPath) {
  const bytes = await readArtifact(helperPath, binaryLimit);
  verifyX64Executable(bytes);
  return { schemaVersion: 1, binaryName, platform: "win32", arch: "x64", size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") };
}

export async function verifyUserTerminalHelper(directory = path.join(repoRootDefault, "native", "target", "release")) {
  const canonical = await ensureDirectory(directory);
  const helperPath = path.join(canonical, binaryName);
  const manifestPath = path.join(canonical, manifestName);
  const manifestBytes = await readArtifact(manifestPath, manifestLimit);
  const expected = await measureBinary(helperPath);
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString("utf8")); }
  catch { throw new Error("Terminal helper integrity manifest is invalid"); }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)
    || Object.keys(manifest).length !== Object.keys(expected).length
    || Object.keys(expected).some(key => manifest[key] !== expected[key])
    || !manifestBytes.equals(Buffer.from(`${JSON.stringify(expected)}\n`, "utf8"))) {
    throw new Error("Terminal helper integrity manifest does not match the expected x64 executable size and SHA-256 digest");
  }
  return { helperPath, manifestPath, ...expected };
}

async function removePrevious(filename) {
  try { await ordinaryFile(filename); }
  catch (error) { if (error?.code === "ENOENT") return; throw error; }
  // Only the two fixed ordinary artifacts in the previously verified build directory.
  await unlink(filename);
}

export async function buildUserTerminalHelper({ repoRoot = repoRootDefault, platform = process.platform, arch = process.arch, run = spawnSync } = {}) {
  if (platform !== "win32" || arch !== "x64") throw new Error("Terminal helper build requires Windows x64");
  const root = await ensureDirectory(repoRoot);
  const targetDir = path.join(root, "native", "target");
  const release = await ensureDirectory(path.join(targetDir, "release"), true);
  const helperPath = path.join(release, binaryName);
  const manifestPath = path.join(release, manifestName);
  const releaseIdentity = await lstat(release, { bigint: true });
  const verifyPublicationDirectory = async () => {
    await ensureDirectory(release);
    const current = await lstat(release, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink()
      || current.dev !== releaseIdentity.dev || current.ino !== releaseIdentity.ino) {
      throw new Error("Terminal helper publication directory identity changed");
    }
  };
  await verifyPublicationDirectory();
  await removePrevious(manifestPath);
  await verifyPublicationDirectory();
  await removePrevious(helperPath);
  // Give this compiler invocation a fresh, canonical directory outside the publication directory.
  // Cargo's normal deps hardlink is an intermediate build artifact, never the launchable helper.
  const compilerTarget = await ensureDirectory(await mkdtemp(path.join(targetDir, "user-terminal-cargo-")));
  const compilerRelease = path.join(compilerTarget, "release");
  let result;
  try {
    result = run("cargo", ["build", "--release", "--locked", "--offline", "--manifest-path", "native/Cargo.toml",
      "--features", "user-terminal", "--bin", "firefly-user-terminal"], {
      cwd: root, shell: false, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: compilerTarget, CARGO_NET_OFFLINE: "true" },
    });
  } finally {
    // Cargo is never authorized to supply or reuse the integrity record. Never clean a replaced directory.
    await verifyPublicationDirectory();
    await removePrevious(manifestPath);
  }
  if (result.error) throw new Error(`Terminal helper Cargo launch failed: ${result.error.message}`, { cause: result.error });
  if (result.status !== 0) throw new Error(`Terminal helper Cargo build failed (${result.signal ?? result.status ?? "unknown exit"})`);
  const source = await readCompilerArtifact(compilerRelease);
  verifyX64Executable(source.bytes);
  const expectedHash = createHash("sha256").update(source.bytes).digest("hex");
  // No copy-by-path or hardlink: publish only the exact bounded bytes measured from an open
  // compiler file. A competing final path is not ours and must never be overwritten.
  await verifyPublicationDirectory();
  await writeFile(helperPath, source.bytes, { flag: "wx" });
  const finalIdentity = await ordinaryFile(helperPath);
  if (finalIdentity.dev === source.identity.dev && finalIdentity.ino === source.identity.ino)
    throw new Error("Terminal helper publication must have an independent single-link identity");
  const manifest = await measureBinary(helperPath);
  const compilerAfter = await readCompilerArtifact(compilerRelease);
  if (!sameFile(source.identity, compilerAfter.identity) || !source.bytes.equals(compilerAfter.bytes)
    || manifest.size !== source.bytes.length || manifest.sha256 !== expectedHash
    || !sameFile(finalIdentity, await ordinaryFile(helperPath))) {
    throw new Error("Terminal helper changed during publication");
  }
  let published = false;
  try {
    await verifyPublicationDirectory();
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, { encoding: "utf8", flag: "wx" });
    published = true;
    await verifyPublicationDirectory();
    const verified = await verifyUserTerminalHelper(release);
    await verifyPublicationDirectory();
    if (verified.size !== source.bytes.length || verified.sha256 !== expectedHash
      || !sameFile(finalIdentity, await ordinaryFile(helperPath))) {
      throw new Error("Terminal helper publication receipt does not match the original compiler output identity");
    }
    return verified;
  } catch (error) {
    if (published) {
      await verifyPublicationDirectory();
      await removePrevious(manifestPath);
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const task = args[0] === "--verify" && args.length <= 2 ? verifyUserTerminalHelper(args[1])
    : args.length === 0 ? buildUserTerminalHelper() : Promise.reject(new Error("Invalid terminal helper build arguments"));
  task.then(result => console.log(`[user-terminal-helper] verified ${result.helperPath} (${result.size} bytes)`))
    .catch(error => { console.error(`[user-terminal-helper] ${error.message}`); process.exitCode = 1; });
}
