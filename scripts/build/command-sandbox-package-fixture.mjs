import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { cachePaths, currentHelperInputs, MXC_COMMIT, MXC_REPO_URL, MXC_LICENSE_SHA256, MXC_LICENSE_BLOB } from "./command-sandbox.mjs";
import { makeRecord, REQUIRED_CASES } from "../verify/command-sandbox/unattended-acceptance.mjs";
import { generateCommandSandboxLicenses } from "./command-sandbox-licenses.mjs";
import { BUILD_INPUTS_FILE, buildInputsRecord, crateSets, readLinkedPackages } from "./command-sandbox-inputs.mjs";

export async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "command-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { stage, checkout } = cachePaths(root);
  await mkdir(stage, { recursive: true });
  const artifacts = [];
  for (const name of ["firefly-command-host.exe", "mxc_ffi.dll"]) {
    const bytes = Buffer.from(name);
    await writeFile(path.join(stage, name), bytes);
    artifacts.push({ name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  const manifest = { schema: 1, mxc: { repository: MXC_REPO_URL, commit: MXC_COMMIT }, artifacts };
  await writeFile(path.join(stage, "command-sandbox-manifest.json"), JSON.stringify(manifest));
  // Use the committed licence bytes embedded in the notice, not a fake expected digest.
  const notices = await readFile(new URL("../../legal/THIRD_PARTY_NOTICES.md", import.meta.url), "utf8").then(s => s.replaceAll("\r\n", "\n"));
  const license = Buffer.from(notices.split("## Microsoft MXC")[1].split("```text\n")[1].split("```")[0].trimEnd());
  assert.equal(createHash("sha256").update(license).digest("hex"), MXC_LICENSE_SHA256);
  const record = makeRecord({
    artifacts: Object.fromEntries(artifacts.map(a => [a.name, a.sha256])), mxcCommit: MXC_COMMIT,
    windowsBuild: "10.0.26100.1234",
    interpreters: Object.fromEntries(["cmd", "powershell5", "powershell7"].map(kind => [kind, kind === "powershell7"
      ? { status: "skipped", reason: "official install absent" }
      : { status: "qualified", cases: [...REQUIRED_CASES, ...(kind === "cmd" ? [] : ["utf8", "using", "param"])].map(name => ({ name, passed: true })) }])),
  });
  const calls = [], logs = [];
  const crateDir = path.join(root, "alpha");
  await mkdir(crateDir);
  await writeFile(path.join(crateDir, "LICENSE"), "Full alpha licence\n");
  // Mutable stand-in for the native sources and toolchain that the fingerprint reads.
  const native = { listing: "100644 1111111111111111111111111111111111111111 0\tnative/Cargo.toml\n100644 2222222222222222222222222222222222222222 0\tnative/src/main.rs\n", status: "", rustc: "rustc 1.0.0 (test)" };
  const run = (command, args, options) => {
    calls.push([command, args, options]);
    if (command === "rustc") return { status: 0, stdout: `${native.rustc}
` };
    if (command === "git" && args.includes("ls-files")) return { status: 0, stdout: native.listing };
    if (command === "git" && args.includes("--porcelain") && args.includes("native/Cargo.toml")) return { status: 0, stdout: native.status };
    if (command === "cargo") {
      const target = args.includes("command-host") ? "firefly-command-host" : "mxc_ffi";
      return { status: 0, stdout: JSON.stringify({
        packages: [{ id: "root", name: "root", targets: [{ name: target }] }, { id: "alpha", name: "alpha", version: "1.0.0", license: "MIT", repository: null, manifest_path: path.join(crateDir, "Cargo.toml") }],
        workspace_members: ["root"], resolve: { nodes: [{ id: "root", deps: [{ pkg: "alpha", dep_kinds: [{ kind: null }] }] }, { id: "alpha", deps: [] }] },
      }) };
    }
    return { status: 0, stdout: args.includes("show") ? license : args.includes("HEAD:LICENSE.md") ? MXC_LICENSE_BLOB : args.includes("HEAD") ? MXC_COMMIT : args.includes("origin") ? MXC_REPO_URL : "" };
  };
  await generateCommandSandboxLicenses({ repoRoot: root, run });
  const crates = crateSets(readLinkedPackages({ repoRoot: root, checkout, target: "x86_64-pc-windows-msvc", run }));
  const writeBuildInputs = () => writeFile(path.join(stage, BUILD_INPUTS_FILE), JSON.stringify(buildInputsRecord(currentHelperInputs({ repoRoot: root, run }), crates)));
  await writeBuildInputs();
  calls.length = 0;
  return { native, crates, writeBuildInputs, root, stage, checkout, manifest, license, record, calls, logs, options: { repoRoot: root, run, log: line => logs.push(line) } };
}
