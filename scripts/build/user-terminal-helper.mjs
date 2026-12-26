// Build and attest only the fixed Windows x64 terminal helper; verification never executes it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, realpath, unlink, writeFile } from "node:fs/promises";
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
  await removePrevious(manifestPath);
  await removePrevious(helperPath);
  // Do not attest previous bytes. Only this fresh locked/offline production target may emit the helper.
  let result;
  try {
    result = run("cargo", ["build", "--release", "--locked", "--offline", "--manifest-path", "native/Cargo.toml",
      "--features", "user-terminal", "--bin", "firefly-user-terminal"], {
      cwd: root, shell: false, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_NET_OFFLINE: "true" },
    });
  } finally {
    // Cargo is never authorized to supply or reuse the integrity record.
    await removePrevious(manifestPath);
  }
  if (result.error) throw new Error(`Terminal helper Cargo launch failed: ${result.error.message}`, { cause: result.error });
  if (result.status !== 0) throw new Error(`Terminal helper Cargo build failed (${result.signal ?? result.status ?? "unknown exit"})`);
  const manifest = await measureBinary(helperPath);
  let published = false;
  try {
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, { encoding: "utf8", flag: "wx" });
    published = true;
    return await verifyUserTerminalHelper(release);
  } catch (error) {
    if (published) await removePrevious(manifestPath);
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
