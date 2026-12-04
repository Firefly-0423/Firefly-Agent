// Offline metadata only: this script never builds or executes either binary.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cachePaths, MXC_TARGET } from "./command-sandbox.mjs";

export const LICENSES_FILE = "THIRD_PARTY_LICENSES.txt";
export const LICENSES_INDEX = "third-party-licenses.json";
const defaultRepoRoot = fileURLToPath(new URL("../../", import.meta.url));
const digest = text => createHash("sha256").update(text).digest("hex");
// Pinned upstream texts for crates whose published package ships no licence file.
// Used only when the package directory has none; the sha256 is checked on every run.
export const UPSTREAM_LICENSE_OVERRIDES = {
  "flatbuffers@25.12.19": { file: "legal/crate-licenses/flatbuffers-25.12.19-LICENSE", sha256: "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30", repository: "https://github.com/google/flatbuffers", tag: "v25.12.19", path: "LICENSE" },
  "tracelogging@1.2.4": { file: "legal/crate-licenses/tracelogging-LICENSE", sha256: "7dc541691bf807a74bf7c1090662712af131571f9be8fb8a6f6c1e6dbfbe2fbb", repository: "https://github.com/microsoft/tracelogging", tag: "rust1.2.4", path: "LICENSE" },
  "tracelogging_macros@1.2.3": { file: "legal/crate-licenses/tracelogging-LICENSE", sha256: "7dc541691bf807a74bf7c1090662712af131571f9be8fb8a6f6c1e6dbfbe2fbb", repository: "https://github.com/microsoft/tracelogging", tag: "rust1.2.3", path: "LICENSE" },
};
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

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

async function licenseFiles(directory, prefix = "") {
  const files = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => compare(a.name, b.name))) {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) files.push(...await licenseFiles(path.join(directory, entry.name), `${relative}/`));
    else if (entry.isFile() && /^(LICENSE|LICENCE|COPYING|NOTICE|UNLICENSE|license-mit|license-apache)/i.test(entry.name)) files.push(relative);
  }
  return files;
}

export async function generateCommandSandboxLicenses({ repoRoot = defaultRepoRoot, run = spawnSync, overrides = UPSTREAM_LICENSE_OVERRIDES } = {}) {
  const { stage, checkout } = cachePaths(repoRoot);
  // Invalidate old evidence first, so a failed refresh cannot leave a usable stale index.
  await rm(path.join(stage, LICENSES_INDEX), { force: true });
  const sources = [
    { binary: "mxc_ffi.dll", target: "mxc_ffi", manifest: path.join(checkout, "src/Cargo.toml"), features: [] },
    { binary: "firefly-command-host.exe", target: "firefly-command-host", manifest: path.join(repoRoot, "native/Cargo.toml"), features: ["--features", "command-host"] },
  ];
  const counts = {}, packages = new Map(), texts = new Map(), missing = [];
  for (const source of sources) {
    const args = ["metadata", "--format-version", "1", "--locked", "--offline", "--filter-platform", MXC_TARGET, "--manifest-path", source.manifest, ...source.features];
    const result = run("cargo", args, { cwd: repoRoot, encoding: "utf8", shell: false, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error(`Offline cargo metadata failed for ${source.binary}; ensure Cargo and all locked cached registry sources are available locally (no network attempted).`);
    const linked = linkedPackages(JSON.parse(result.stdout), source.target);
    counts[source.binary] = linked.length;
    for (const pkg of linked) {
      const key = JSON.stringify([pkg.name, pkg.version, pkg.license, pkg.repository]);
      let entry = packages.get(key);
      if (!entry) {
        entry = { name: pkg.name, version: pkg.version, license: pkg.license, repository: pkg.repository, binaries: [], files: [] };
        packages.set(key, entry);
      }
      entry.binaries.push(source.binary);
      const directory = path.dirname(pkg.manifest_path);
      let files;
      try { files = await licenseFiles(directory); }
      catch { throw new Error(`Missing cached registry sources for ${pkg.name}@${pkg.version}; offline licence generation cannot continue.`); }
      let found = false;
      for (const file of files) {
        const text = await readFile(path.join(directory, file), "utf8");
        if (!text.trim()) continue;
        found = true;
        const id = digest(text);
        texts.set(id, text);
        if (!entry.files.some(ref => ref.file === file && ref.text === id)) entry.files.push({ file, text: id });
      }
      const override = found ? undefined : overrides[`${pkg.name}@${pkg.version}`];
      if (override) {
        let bytes;
        try { bytes = await readFile(path.join(repoRoot, override.file)); }
        catch { throw new Error(`Pinned upstream licence file missing for ${pkg.name}@${pkg.version}: ${override.file}`); }
        if (createHash("sha256").update(bytes).digest("hex") !== override.sha256) throw new Error(`Pinned upstream licence SHA-256 mismatch for ${pkg.name}@${pkg.version}: ${override.file}`);
        const text = bytes.toString("utf8");
        const id = digest(text);
        texts.set(id, text);
        if (!entry.files.some(ref => ref.text === id)) entry.files.push({ file: `(upstream ${override.repository} tag ${override.tag}, ${override.path}; not in the crate package)`, text: id });
      } else if (!found) missing.push(`${pkg.name}@${pkg.version}`);
    }
  }
  if (missing.length) {
    const crates = [...new Set(missing)].sort(compare);
    throw Object.assign(new Error(`Crates without licence file text: ${crates.join(", ")}`), {
      counts, texts: texts.size, missing: crates,
      packages: [...packages.values()].map(p => ({ name: p.name, version: p.version, license: p.license, binaries: p.binaries, files: p.files.length })),
    });
  }
  const entries = [...packages.entries()].sort(([a], [b]) => compare(a, b)).map(([, entry]) => ({
    ...entry, binaries: [...new Set(entry.binaries)].sort(compare),
    files: entry.files.sort((a, b) => compare(a.file, b.file) || compare(a.text, b.text)),
  }));
  let output = "Command sandbox third-party Rust licences\nPlatform: " + MXC_TARGET + "\n\n";
  for (const pkg of entries) output += `Crate: ${pkg.name} ${pkg.version}\nLicense: ${pkg.license ?? "(not declared)"}\nRepository: ${pkg.repository ?? "(not declared)"}\nBinaries: ${pkg.binaries.join(", ")}\n${pkg.files.map(file => `File: ${file.file} -> Text: ${file.text}\n`).join("")}\n`;
  for (const [id, text] of [...texts].sort(([a], [b]) => compare(a, b))) output += `Text: ${id}\n${text}\nEnd text: ${id}\n\n`;
  const index = { schema: 1, platform: MXC_TARGET, sha256: digest(output), packages: entries };
  await mkdir(stage, { recursive: true });
  await writeFile(path.join(stage, LICENSES_FILE), output, "utf8");
  await writeFile(path.join(stage, LICENSES_INDEX), JSON.stringify(index, null, 2) + "\n", "utf8");
  return { stage, index, counts, texts: texts.size };
}

export async function verifyCommandSandboxLicenses(directory) {
  const text = await readFile(path.join(directory, LICENSES_FILE), "utf8");
  assert(text.trim(), `${LICENSES_FILE} is empty`);
  const index = JSON.parse(await readFile(path.join(directory, LICENSES_INDEX), "utf8"));
  assert(index.schema === 1 && index.platform === MXC_TARGET && Array.isArray(index.packages) && index.packages.length > 0, "invalid third-party licence index");
  for (const pkg of index.packages) {
    assert(text.includes(`Crate: ${pkg.name} ${pkg.version}\n`), `missing licence entry for ${pkg.name}@${pkg.version}`);
    assert(Array.isArray(pkg.files) && pkg.files.length > 0, `missing licence texts for ${pkg.name}@${pkg.version}`);
    for (const file of pkg.files) assert(text.includes(`Text: ${file.text}\n`) && text.includes(`End text: ${file.text}\n`), `missing full licence text for ${pkg.name}@${pkg.version}`);
  }
  assert.equal(digest(text), index.sha256, `${LICENSES_FILE} SHA-256 mismatch`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generateCommandSandboxLicenses().then(({ counts, texts }) => console.log(JSON.stringify({ counts, texts })))
    .catch(error => {
      console.error(error.message);
      if (error.counts) console.error(JSON.stringify({ counts: error.counts, texts: error.texts, missing: error.missing }));
      process.exitCode = 1;
    });
}
