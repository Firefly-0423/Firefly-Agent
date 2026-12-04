// Build-input evidence for the staged command-sandbox binaries. Offline metadata and git only; nothing is built here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const BUILD_INPUTS_FILE = "command-sandbox-build-inputs.json";
export const BUILD_INPUTS_SCHEMA = 1;
export const HELPER_SOURCE_PATHS = ["native/Cargo.toml", "native/Cargo.lock", "native/src"];
export const HELPER_FEATURE = "command-host";
export const HELPER_BIN = "firefly-command-host";
export const BINARIES = [
  { binary: "mxc_ffi.dll", target: "mxc_ffi" },
  { binary: "firefly-command-host.exe", target: HELPER_BIN },
];

// Cargo filters platform edges, but its packages array still contains unrelated packages.
// See https://doc.rust-lang.org/cargo/commands/cargo-metadata.html#output-format
export function linkedPackages(metadata, targetName) {
  const roots = metadata.packages.filter(p => metadata.workspace_members.includes(p.id)
    && p.targets.some(target => target.name === targetName));
  assert.equal(roots.length, 1, `expected one workspace target ${targetName}`);
  const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
  const seen = new Set();
  const visit = id => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = nodes.get(id);
    assert(node, `missing resolve node for ${targetName}`);
    for (const dep of node.deps) if (dep.dep_kinds.some(kind => kind.kind === null)) visit(dep.pkg);
  };
  visit(roots[0].id);
  return metadata.packages.filter(p => seen.has(p.id) && !metadata.workspace_members.includes(p.id));
}

/** Offline `cargo metadata` of both binaries: [{ binary, packages }]. Never touches the network. */
export function readLinkedPackages({ repoRoot, checkout, target, run = spawnSync }) {
  const sources = [
    { ...BINARIES[0], manifest: path.join(checkout, "src/Cargo.toml"), features: [] },
    { ...BINARIES[1], manifest: path.join(repoRoot, "native/Cargo.toml"), features: ["--features", HELPER_FEATURE] },
  ];
  return sources.map(source => {
    const args = ["metadata", "--format-version", "1", "--locked", "--offline", "--filter-platform", target, "--manifest-path", source.manifest, ...source.features];
    const result = run("cargo", args, { cwd: repoRoot, encoding: "utf8", shell: false, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error(`Offline cargo metadata failed for ${source.binary}; ensure Cargo and all locked cached registry sources are available locally (no network attempted).`);
    return { binary: source.binary, packages: linkedPackages(JSON.parse(result.stdout), source.target) };
  });
}

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
/** { binary: sorted unique "name@version" } from readLinkedPackages output. */
export function crateSets(linked) {
  return Object.fromEntries(linked.map(({ binary, packages }) => [binary, [...new Set(packages.map(p => `${p.name}@${p.version}`))].sort(compare)]));
}

function gitOutput(run, repoRoot, args, what) {
  const result = run("git", ["-C", repoRoot, ...args], { encoding: "utf8", shell: false, windowsHide: true });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") throw new Error(`${what} failed`);
  return result.stdout;
}

/** Helper toolchain: the compiler the helper build itself resolves from the repository root. */
export function helperRustc({ repoRoot, run = spawnSync }) {
  const result = run("rustc", ["-V"], { cwd: repoRoot, encoding: "utf8", shell: false, windowsHide: true });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string" || !result.stdout.trim()) throw new Error("rustc version failed");
  return result.stdout.trim();
}

/**
 * Fingerprint of everything that decides the helper bytes: committed blob ids of the native sources (so a CRLF
 * checkout does not matter), feature, bin, target, compiler and the MXC pin. A dirty native tree makes the
 * blob ids untrustworthy; callers must then treat the helper as stale.
 */
export function helperInputs({ repoRoot, run = spawnSync, rustc, target, mxcCommit }) {
  const listing = gitOutput(run, repoRoot, ["ls-files", "-s", "--", ...HELPER_SOURCE_PATHS], "git ls-files of native sources");
  const files = listing.split("\n").filter(Boolean).map(line => {
    const match = /^(\d+) ([0-9a-f]+) (\d+)\t(.+)$/.exec(line);
    if (!match) throw new Error("unexpected git ls-files output for native sources");
    return { path: match[4], mode: match[1], blob: match[2] };
  }).sort((a, b) => compare(a.path, b.path));
  if (!files.length) throw new Error("no tracked native sources found for the helper build inputs");
  const dirty = gitOutput(run, repoRoot, ["status", "--porcelain", "--", ...HELPER_SOURCE_PATHS], "git status of native sources").trim() !== "";
  const parts = { schema: BUILD_INPUTS_SCHEMA, files, feature: HELPER_FEATURE, bin: HELPER_BIN, target, rustc: rustc ?? helperRustc({ repoRoot, run }), mxcCommit };
  return { fingerprint: createHash("sha256").update(JSON.stringify(parts)).digest("hex"), dirty, parts };
}

export function buildInputsRecord(inputs, crates) {
  return { schema: BUILD_INPUTS_SCHEMA, fingerprint: inputs.fingerprint, dirty: inputs.dirty, helper: inputs.parts, crates };
}

/** Reads and shape-checks the staged evidence; a missing or malformed file throws. */
export async function readBuildInputs(directory) {
  const record = JSON.parse(await readFile(path.join(directory, BUILD_INPUTS_FILE), "utf8"));
  const sets = record?.crates;
  assert(record && record.schema === BUILD_INPUTS_SCHEMA && /^[0-9a-f]{64}$/.test(record.fingerprint ?? "") && typeof record.dirty === "boolean"
    && sets && typeof sets === "object" && !Array.isArray(sets) && Object.values(sets).every(list => Array.isArray(list) && list.every(name => typeof name === "string")),
  `invalid ${BUILD_INPUTS_FILE}`);
  return record;
}
