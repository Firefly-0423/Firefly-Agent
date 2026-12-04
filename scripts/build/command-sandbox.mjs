// Developer build of the Windows command-sandbox helper (step 3 of docs/design/command-sandbox.md).
//
// 1. Take the Microsoft MXC source from a Firefly-controlled cache (native/.cache/mxc/checkout), cloning it
//    when absent, and verify the pinned commit, a clean tree and the official origin. Any mismatch fails closed.
// 2. Build mxc_ffi.dll from that clean pin (no patches, target directory outside the checkout).
// 3. Build firefly-command-host.exe, which loads that DLL at run time.
// 4. Stage both with a manifest of sizes and SHA-256 hashes; the host re-verifies it before every launch.
//
// Windows packaging calls prepare-command-sandbox.mjs to reuse verified stage bytes or build them here.
// The output is never committed; shipping the helper does not enable the production strict lane.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_INPUTS_FILE, buildInputsRecord, crateSets, helperInputs, readLinkedPackages } from "./command-sandbox-inputs.mjs";

export const MXC_REPO_URL = "https://github.com/microsoft/mxc.git";
export const MXC_COMMIT = "28fbad40e17415c3c08eed8a4bbba0aac48725f5";
/** Git blob id and SHA-256 (of the committed bytes, not the autocrlf working copy) of LICENSE.md at the pin. */
export const MXC_LICENSE_BLOB = "79656060de00aa4659ad2c276d5be8830664d544";
export const MXC_LICENSE_SHA256 = "d9a1b1e30d633d5732ea18e3cba9538d293ebc53e1a9e4e96ab739e0c5c4f1cb";
export const MXC_TARGET = "x86_64-pc-windows-msvc";
export const HELPER_FILE = "firefly-command-host.exe";
export const MXC_LIBRARY_FILE = "mxc_ffi.dll";
export const MANIFEST_FILE = "command-sandbox-manifest.json";
export const MANIFEST_SCHEMA = 1;

const defaultRepoRoot = fileURLToPath(new URL("../../", import.meta.url));

export class CommandSandboxBuildError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "CommandSandboxBuildError";
    this.code = code;
  }
}

export function cachePaths(repoRoot = defaultRepoRoot) {
  const cacheRoot = path.join(repoRoot, "native", ".cache", "mxc");
  return {
    cacheRoot,
    checkout: path.join(cacheRoot, "checkout"),
    mxcTarget: path.join(cacheRoot, "target"),
    stage: path.join(cacheRoot, "stage"),
    nativeTarget: path.join(repoRoot, "native", "target"),
  };
}

const normalizeUrl = (url) => url.trim().replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();

function runChecked(run, command, args, options, code, what) {
  const result = run(command, args, { encoding: "utf8", shell: false, windowsHide: true, ...options });
  if (result.error) throw new CommandSandboxBuildError(code, `${what}: cannot launch ${command} (${result.error.message})`, { cause: result.error });
  if (result.status !== 0) throw new CommandSandboxBuildError(code, `${what} failed (${result.signal ?? result.status ?? "unknown exit"})`);
  return typeof result.stdout === "string" ? result.stdout : "";
}

export async function sha256File(file) {
  const hash = createHash("sha256");
  const handle = await open(file, "r");
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk);
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/** Populates the cache when absent: a filtered clone of the official repository, then a detached checkout of the pin. */
export async function ensureMxcSource({ repoRoot = defaultRepoRoot, run = spawnSync, seed } = {}) {
  const { cacheRoot, checkout } = cachePaths(repoRoot);
  const present = await stat(path.join(checkout, ".git")).then(() => true, () => false);
  if (present) return checkout;
  await mkdir(cacheRoot, { recursive: true });
  const cloneArgs = seed
    ? ["clone", "--no-checkout", seed, checkout]
    : ["clone", "--filter=blob:none", "--no-checkout", MXC_REPO_URL, checkout];
  runChecked(run, "git", cloneArgs, { cwd: cacheRoot }, "source-clone-failed", "MXC clone");
  // A seed is only a local mirror of the same history; the recorded origin is always the official repository.
  runChecked(run, "git", ["-C", checkout, "remote", "set-url", "origin", MXC_REPO_URL], {}, "source-clone-failed", "MXC origin");
  runChecked(run, "git", ["-C", checkout, "checkout", "--detach", MXC_COMMIT], {}, "source-checkout-failed", "MXC checkout of the pin");
  return checkout;
}

/** Fails closed unless the checkout is exactly the pinned commit, clean, and from the official origin. */
export async function verifyMxcSource({ repoRoot = defaultRepoRoot, run = spawnSync } = {}) {
  const { checkout } = cachePaths(repoRoot);
  const git = (args, what) => runChecked(run, "git", ["-C", checkout, ...args], {}, "source-verification-failed", what).trim();
  const head = git(["rev-parse", "HEAD"], "MXC rev-parse");
  if (head !== MXC_COMMIT) throw new CommandSandboxBuildError("source-pin-mismatch", `MXC checkout is at ${head}, expected ${MXC_COMMIT}`);
  const origin = git(["remote", "get-url", "origin"], "MXC origin");
  if (normalizeUrl(origin) !== normalizeUrl(MXC_REPO_URL)) throw new CommandSandboxBuildError("source-origin-mismatch", `MXC origin is ${origin}, expected ${MXC_REPO_URL}`);
  const dirty = git(["status", "--porcelain", "--untracked-files=all", "--ignored=no"], "MXC status");
  if (dirty !== "") throw new CommandSandboxBuildError("source-not-clean", "MXC checkout has local changes or untracked files");
  const licenseBlob = git(["rev-parse", "HEAD:LICENSE.md"], "MXC license blob");
  if (licenseBlob !== MXC_LICENSE_BLOB) throw new CommandSandboxBuildError("source-license-mismatch", "MXC LICENSE.md differs from the recorded notice");
  return { checkout, commit: head, licenseBlob, licenseSha256: MXC_LICENSE_SHA256 };
}

/** Machine and DLL-flag check of a PE file; the artifact is never executed here. */
export async function verifyPe(file, { dll }) {
  const handle = await open(file, "r").catch((error) => {
    throw new CommandSandboxBuildError("artifact-missing", `artifact missing: ${file}`, { cause: error });
  });
  try {
    const { size } = await handle.stat();
    const invalid = () => new CommandSandboxBuildError("artifact-invalid", `not an x64 Windows PE ${dll ? "DLL" : "executable"}: ${file}`);
    const read = async (offset, length) => {
      if (offset < 0 || offset + length > size) throw invalid();
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw invalid();
      return buffer;
    };
    const dos = await read(0, 64);
    if (dos.toString("ascii", 0, 2) !== "MZ") throw invalid();
    const peOffset = dos.readUInt32LE(60);
    const pe = await read(peOffset, 24);
    if (!pe.subarray(0, 4).equals(Buffer.from([0x50, 0x45, 0, 0]))) throw invalid();
    const machine = pe.readUInt16LE(4);
    const characteristics = pe.readUInt16LE(22);
    if (machine !== 0x8664 || !(characteristics & 0x0002) || Boolean(characteristics & 0x2000) !== dll) throw invalid();
    return size;
  } finally {
    await handle.close();
  }
}

async function describeArtifact(file, name, dll) {
  const size = await verifyPe(file, { dll });
  return { name, size, sha256: await sha256File(file) };
}

/** Fingerprint of the helper's build inputs as the repository stands now (see command-sandbox-inputs.mjs). */
export function currentHelperInputs({ repoRoot = defaultRepoRoot, run = spawnSync } = {}) {
  return helperInputs({ repoRoot, run, target: MXC_TARGET, mxcCommit: MXC_COMMIT });
}

/** Builds from the verified pin and stages helper, DLL and manifest. Returns the manifest. */
export async function buildCommandSandbox({
  repoRoot = defaultRepoRoot, platform = process.platform, arch = process.arch, run = spawnSync, seed, toolchain = process.env.FIREFLY_MXC_TOOLCHAIN,
  // Offline refresh reuses the verified staged DLL and never touches the MXC build.
  helperOnly = process.env.CARGO_NET_OFFLINE === "true",
} = {}) {
  if (platform !== "win32" || arch !== "x64") {
    throw new CommandSandboxBuildError("host-unsupported", `command-sandbox helper builds only on Windows x64 (current: ${platform}/${arch})`);
  }
  const paths = cachePaths(repoRoot);
  if (!helperOnly) await ensureMxcSource({ repoRoot, run, seed });
  const source = await verifyMxcSource({ repoRoot, run });

  // MXC's own rust-toolchain.toml selects its toolchain unless one is passed explicitly.
  const cargoEnv = { ...process.env, ...(toolchain ? { RUSTUP_TOOLCHAIN: toolchain } : {}) };
  const rustc = runChecked(run, "rustc", ["-V"], { cwd: path.join(source.checkout, "src"), env: cargoEnv }, "toolchain-failed", "rustc version").trim();

  if (helperOnly) {
    const staged = await readManifest(paths.stage);
    const library = staged.artifacts.find(a => a.name === MXC_LIBRARY_FILE);
    if (staged.schema !== MANIFEST_SCHEMA || staged.mxc.commit !== source.commit || !library
        || library.sha256 !== await sha256File(path.join(paths.stage, MXC_LIBRARY_FILE))
        || library.size !== await verifyPe(path.join(paths.stage, MXC_LIBRARY_FILE), { dll: true })) {
      throw new CommandSandboxBuildError("artifact-invalid", "offline helper rebuild requires a verified staged MXC DLL");
    }
  } else {
    await rm(path.join(paths.mxcTarget, MXC_TARGET, "release", MXC_LIBRARY_FILE), { force: true });
    runChecked(run, "cargo", ["build", "--locked", "--release", "-p", "mxc_ffi", "--target", MXC_TARGET], {
      cwd: path.join(source.checkout, "src"), stdio: "inherit", env: { ...cargoEnv, CARGO_TARGET_DIR: paths.mxcTarget },
    }, "mxc-build-failed", "MXC mxc_ffi build");
    // The build must not have touched the pinned tree.
    await verifyMxcSource({ repoRoot, run });
  }

  // Fingerprint the sources as they are when the build starts; a dirty tree is recorded as such.
  const inputs = currentHelperInputs({ repoRoot, run });
  await rm(path.join(paths.nativeTarget, "release", HELPER_FILE), { force: true });
  runChecked(run, "cargo", ["build", "--release", "--locked", "--manifest-path", "native/Cargo.toml", "--features", "command-host", "--bin", "firefly-command-host"], {
    cwd: repoRoot, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: paths.nativeTarget },
  }, "helper-build-failed", "firefly-command-host build");

  const helperBuilt = path.join(paths.nativeTarget, "release", HELPER_FILE);
  const libraryBuilt = path.join(paths.mxcTarget, MXC_TARGET, "release", MXC_LIBRARY_FILE);
  if (!helperOnly) await rm(paths.stage, { recursive: true, force: true });
  else await rm(path.join(paths.stage, "unattended-acceptance.json"), { force: true });
  await mkdir(paths.stage, { recursive: true });
  await copyFile(helperBuilt, path.join(paths.stage, HELPER_FILE));
  if (!helperOnly) await copyFile(libraryBuilt, path.join(paths.stage, MXC_LIBRARY_FILE));
  const manifest = {
    schema: MANIFEST_SCHEMA,
    mxc: { repository: MXC_REPO_URL, commit: source.commit, licenseBlob: source.licenseBlob, licenseSha256: source.licenseSha256, target: MXC_TARGET },
    rustc,
    artifacts: [
      await describeArtifact(path.join(paths.stage, HELPER_FILE), HELPER_FILE, false),
      await describeArtifact(path.join(paths.stage, MXC_LIBRARY_FILE), MXC_LIBRARY_FILE, true),
    ],
  };
  await writeFile(path.join(paths.stage, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  // Evidence for stage reuse and packaging checks; the runtime never reads this file.
  const crates = crateSets(readLinkedPackages({ repoRoot, checkout: paths.checkout, target: MXC_TARGET, run }));
  await writeFile(path.join(paths.stage, BUILD_INPUTS_FILE), `${JSON.stringify(buildInputsRecord(inputs, crates), null, 2)}\n`);
  return { stage: paths.stage, manifest };
}

export async function readManifest(directory) {
  return JSON.parse(await readFile(path.join(directory, MANIFEST_FILE), "utf8"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  buildCommandSandbox({ seed: option("--seed"), toolchain: option("--toolchain") ?? process.env.FIREFLY_MXC_TOOLCHAIN })
    .then(({ stage, manifest }) => console.log(`[command-sandbox] staged ${manifest.artifacts.map((a) => `${a.name} (${a.size} bytes)`).join(", ")} in ${stage}\n[command-sandbox] mxc ${manifest.mxc.commit}; ${manifest.rustc}`))
    .catch((error) => { console.error(`[command-sandbox] ${error.code ?? "error"}: ${error.message}`); process.exitCode = 1; });
}
