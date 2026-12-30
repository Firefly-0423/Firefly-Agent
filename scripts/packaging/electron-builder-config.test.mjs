import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdtemp, rm, access, readdir, mkdir, writeFile, realpath } from "node:fs/promises";
import os from "node:os";
import { createRequire } from "node:module";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import YAML from "yaml";
import { syntheticHistoryHelper } from "../verify/history-helpers-fixture.mjs";
import { createCuaFixture } from "../build/cua-driver-fixture.mjs";
import { verifyCuaDriverPackage } from "../verify/cua-driver/package.mjs";
import { readProjectLock } from "../build/pnpm-lock.mjs";
const require = createRequire(import.meta.url);
const { FileMatcher, copyFiles } = require("app-builder-lib/out/fileMatcher.js");
const { copyDir } = require("builder-util");

const source = await readFile(new URL("../../electron-builder.yml", import.meta.url), "utf8");
const installerInclude = await readFile(new URL("../../build/installer.nsh", import.meta.url), "utf8");
const packageJson = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
const projectLock = readProjectLock(fileURLToPath(new URL("../../pnpm-lock.yaml", import.meta.url)));
const packageWorkflow = YAML.parse(await readFile(new URL("../../.github/workflows/package-windows.yml", import.meta.url), "utf8"));

test("extra files still deliver nested prompt support without bundled skills", async context => {
  const config = YAML.parse(source);
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const destination = await mkdtemp(path.join(os.tmpdir(), "firefly-support-test-"));
  context.after(() => rm(destination, { recursive: true, force: true }));
  for (const name of ["prompts"]) {
    const entry = config.extraFiles.find(entry => entry.from === name);
    assert.equal(entry.to, name);
    const matcher = new FileMatcher(path.join(root, entry.from), path.join(destination, entry.to), value => value, entry.filter);
    await copyFiles([matcher], undefined, false);
  }
  await assert.rejects(access(path.join(destination, "skills")), { code: "ENOENT" });
  for (const name of [
    "persona-support/original-voice.md", "persona-support/references/boundary.md", "persona-support/LICENSE",
    "workflow-support/plan-mode.md", "workflow-support/work-hygiene.md", "workflow-support/LICENSE",
    "workflow-support/references/coverage-check.md", "workflow-support/references/execution-handoff.md",
    "workflow-support/references/plan-templates.md",
  ]) {
    assert.deepEqual(await readFile(path.join(destination, "prompts", name)), await readFile(path.join(root, "prompts", name)));
  }
});

test("production TypeScript entry sets exclude tests but retain application and bridge entries", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  for (const [config, entry] of [["tsconfig.main.json", "src/main/index.ts"], ["tsconfig.preload.json", "src/preload/index.ts"]]) {
    const location = path.join(root, config);
    const loaded = ts.readConfigFile(location, ts.sys.readFile);
    assert.equal(loaded.error, undefined);
    const parsed = ts.parseJsonConfigFileContent(loaded.config, ts.sys, root);
    assert.deepEqual(parsed.errors, []);
    assert.ok(parsed.fileNames.some(file => path.resolve(file) === path.resolve(root, entry)));
    assert.deepEqual(parsed.fileNames.filter(file => /\.test\.[cm]?tsx?$/.test(file)), [], config);
  }
});

test("the Firefly package identity is consistent and does not publish updates", () => {
  assert.equal(packageJson.name, "firefly-agent");
  assert.equal(packageJson.version, "1.2.2");
  assert.equal(packageJson.packageManager, "pnpm@12.10.1");
  // pnpm's lock has no name or version; it must instead list exactly the dependencies package.json declares.
  const specifiers = section => Object.fromEntries(Object.entries(projectLock.importer[section] ?? {}).map(([name, entry]) => [name, entry.specifier]));
  assert.deepEqual(specifiers("dependencies"), packageJson.dependencies);
  assert.deepEqual(specifiers("devDependencies"), packageJson.devDependencies);
  assert.match(source, /^appId: com\.serendipitywu02\.firefly$/m);
  assert.match(source, /^productName: Firefly_Agent$/m);
  assert.match(source, /^publish: \[\]$/m);
});

test("the core package excludes retired music components and the QQ bridge", () => {
  assert.match(source, /-\s+"!dist\/components\/\*\*\/\*"/);
  assert.match(source, /-\s+"!models\/\*\*\/\*"/);
  assert.doesNotMatch(source, /vendor\/cloud-music-mcp/);
  assert.doesNotMatch(source, /-\s+models\/\*\*\/\*/);
  assert.doesNotMatch(source, /-\s+from: resources\/components/);
  assert.doesNotMatch(source, /-\s+from: resources\/bin\/mpv/);
  assert.doesNotMatch(source, /-\s+from: src\/main\/platform\/music\/scripts\/qqmusic_gsmtc\.ps1/);
  assert.match(source, /artifactName:\s+Firefly-Agent-Setup-\$\{version\}\.\$\{ext\}/);
});

test("the assisted installer exposes Firefly setup choices and an uninstall entry", () => {
  assert.match(source, /createDesktopShortcut:\s+false/);
  assert.match(source, /include:\s+build\/installer\.nsh/);
  assert.match(source, /menuCategory:\s+Firefly_Agent/);
});

test("the installer carries upstream and font license notices", () => {
  assert.match(source, /from: LICENSE\s+to: LICENSE/);
  assert.match(source, /from: legal\/THIRD_PARTY_NOTICES\.md\s+to: legal\/THIRD_PARTY_NOTICES\.md/);
  assert.match(source, /from: node_modules\/katex\/LICENSE\s+to: licenses\/KaTeX-LICENSE/);
  assert.match(source, /from: node_modules\/@fontsource-variable\/noto-sans-sc\/LICENSE\s+to: licenses\/NotoSansSC-OFL\.txt/);
  assert.match(source, /from: node_modules\/@fontsource-variable\/jetbrains-mono\/LICENSE\s+to: licenses\/JetBrainsMono-OFL\.txt/);
});

test("the assisted installer stores launch preferences under the 1.2.0 userData directory", async () => {
  // 目录名只在 data-directory.ts 定义一次；安装器必须写到同一个目录，否则应用读不到开机自启选项。
  const constantSource = await readFile(new URL("../../src/main/base/identity/data-directory.ts", import.meta.url), "utf8");
  const directory = constantSource.match(/FIREFLY_DATA_DIRECTORY = "([^"]+)"/)?.[1];
  assert.equal(directory, "Firefly-1.2.0");
  const escaped = directory.replace(/[.]/g, "\\.");
  assert.match(installerInclude, new RegExp(`CreateDirectory "\\$APPDATA\\\\${escaped}"`));
  assert.match(installerInclude, new RegExp(`\\$APPDATA\\\\${escaped}\\\\installer-options\\.json`));
  // 1.2.0 不写 1.1.x 的数据目录。
  assert.doesNotMatch(installerInclude, /\$APPDATA\\Firefly\\installer-options\.json/);
  assert.doesNotMatch(installerInclude, /CreateDirectory "\$APPDATA\\Firefly"/);
  assert.doesNotMatch(
    installerInclude,
    /\$APPDATA\\\$\{PRODUCT_FILENAME\}\\installer-options\.json/,
  );
  assert.doesNotMatch(installerInclude, /\$APPDATA\\\$\{APP_PACKAGE_NAME\}\\installer-options\.json/);
});


test("installer only offers and writes 1.2 launch choices; 1.3 does not touch either data directory", () => {
  const guard = /^!searchparse "\$\{VERSION\}" "" FIREFLY_INSTALL_MAJOR "\." FIREFLY_INSTALL_MINOR "\."$/m;
  assert.match(installerInclude, guard);
  const guarded = (source) => source.match(/!if "\$\{FIREFLY_INSTALL_MAJOR\}\.\$\{FIREFLY_INSTALL_MINOR\}" == "1\.2"\s*([\s\S]*?)!endif/g) ?? [];
  assert.ok(guarded(installerInclude).some((body) => body.includes("FireflyAutostartBox")));
  assert.ok(guarded(installerInclude).some((body) => body.includes("FireflyWantsAutostart")));
  assert.ok(guarded(installerInclude).some((body) => body.includes('CreateDirectory "$APPDATA\\Firefly-1.2.0"') && body.includes("installer-options.json")));
  const inactive = installerInclude.replace(/!if "\$\{FIREFLY_INSTALL_MAJOR\}\.\$\{FIREFLY_INSTALL_MINOR\}" == "1\.2"\s*([\s\S]*?)!endif/g, "");
  assert.doesNotMatch(inactive, /\$APPDATA\\Firefly(?:[-\\"]|$)|installer-options\.json/);
});

test("upgrade staging is Firefly-owned rather than sharing Firefly paths", () => {
  assert.match(installerInclude, /\.Firefly\.content-preserve/);
  assert.match(installerInclude, /\.Firefly\.models-preserve/);
});


test("both history helpers ship outside ASAR in resources/bin", async context => {
  const entries = YAML.parse(source).extraResources.filter(entry => entry.from.startsWith("native/target/release/firefly-history-"));
  assert.deepEqual(entries, [
    { from: "native/target/release/firefly-history-read.exe", to: "bin/firefly-history-read.exe" },
    { from: "native/target/release/firefly-history-presence.exe", to: "bin/firefly-history-presence.exe" },
  ]);
  const root = await mkdtemp(path.join(os.tmpdir(), "firefly-history-package-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const entry of entries) {
    const helper = path.join(root, entry.from);
    await mkdir(path.dirname(helper), { recursive: true });
    await writeFile(helper, syntheticHistoryHelper());
    await copyFiles([new FileMatcher(helper, path.join(root, "resources", entry.to), value => value, entry.filter)], undefined, false);
    assert.deepEqual(await readFile(path.join(root, "resources", entry.to)), syntheticHistoryHelper());
  }
});

test("the workspace helper resource is copied outside ASAR and remains a valid PE", async context => {
  const entry = YAML.parse(source).extraResources.find(entry => entry.from === "native/target/release/firefly-workspace.exe");
  assert.deepEqual(entry, { from: "native/target/release/firefly-workspace.exe", to: "bin/firefly-workspace.exe" });
  const root = await mkdtemp(path.join(os.tmpdir(), "workspace-resource-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const helper = path.join(root, entry.from); await mkdir(path.dirname(helper), { recursive: true }); await writeFile(helper, syntheticHistoryHelper());
  await copyFiles([new FileMatcher(helper, path.join(root, "resources", entry.to), value => value)], undefined, false);
  const { verifyWorkspaceHelper } = await import("../verify/workspace-helper.mjs");
  assert.equal((await verifyWorkspaceHelper(path.join(root, "resources", "bin"))).size, syntheticHistoryHelper().length);
});

test("the manual terminal package copies exactly the executable and SHA manifest outside ASAR", async context => {
  const entries = YAML.parse(source).extraResources.filter(entry => entry.from.startsWith("native/target/release/firefly-user-terminal"));
  assert.deepEqual(entries, [
    { from: "native/target/release/firefly-user-terminal.exe", to: "bin/firefly-user-terminal.exe" },
    { from: "native/target/release/firefly-user-terminal-manifest.json", to: "bin/firefly-user-terminal-manifest.json" },
  ]);
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "firefly-terminal-resource-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const bytes = syntheticHistoryHelper();
  const manifest = { schemaVersion: 1, binaryName: "firefly-user-terminal.exe", platform: "win32", arch: "x64",
    size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  await mkdir(path.dirname(path.join(root, entries[0].from)), { recursive: true });
  await writeFile(path.join(root, entries[0].from), bytes);
  await writeFile(path.join(root, entries[1].from), `${JSON.stringify(manifest)}\n`);
  const destination = path.join(root, "resources");
  for (const entry of entries) {
    await copyFiles([new FileMatcher(path.join(root, entry.from), path.join(destination, entry.to), value => value)], undefined, false);
  }
  assert.deepEqual((await readdir(path.join(destination, "bin"))).sort(), ["firefly-user-terminal-manifest.json", "firefly-user-terminal.exe"]);
  const { verifyUserTerminalHelper } = await import("../build/user-terminal-helper.mjs");
  assert.equal((await verifyUserTerminalHelper(path.join(destination, "bin"))).sha256, manifest.sha256);
  const changed = Buffer.from(bytes); changed[500] = 1;
  await writeFile(path.join(destination, entries[0].to), changed);
  await assert.rejects(verifyUserTerminalHelper(path.join(destination, "bin")), /integrity/i);
});

test("command sandbox resources ship exact allowlisted files outside ASAR", async context => {
  const entries = YAML.parse(source).extraResources.filter(entry => entry.from.startsWith("native/.cache/mxc/stage"));
  assert.deepEqual(entries, [
    { from: "native/.cache/mxc/stage/firefly-command-host.exe", to: "bin/command-sandbox/firefly-command-host.exe" },
    { from: "native/.cache/mxc/stage/mxc_ffi.dll", to: "bin/command-sandbox/mxc_ffi.dll" },
    { from: "native/.cache/mxc/stage/command-sandbox-manifest.json", to: "bin/command-sandbox/command-sandbox-manifest.json" },
    { from: "native/.cache/mxc/stage/LICENSE.md", to: "bin/command-sandbox/LICENSE.md" },
    { from: "native/.cache/mxc/stage/THIRD_PARTY_LICENSES.txt", to: "bin/command-sandbox/THIRD_PARTY_LICENSES.txt" },
    { from: "native/.cache/mxc/stage/third-party-licenses.json", to: "bin/command-sandbox/third-party-licenses.json" },
    { from: "native/.cache/mxc/stage/command-sandbox-build-inputs.json", to: "bin/command-sandbox/command-sandbox-build-inputs.json" },
    { from: "native/.cache/mxc/stage", to: "bin/command-sandbox", filter: ["unattended-acceptance.json"] },
  ]);
  const root = await mkdtemp(path.join(os.tmpdir(), "command-resource-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const stage = path.join(root, "native/.cache/mxc/stage");
  await mkdir(stage, { recursive: true });
  const required = ["firefly-command-host.exe", "mxc_ffi.dll", "command-sandbox-manifest.json", "LICENSE.md", "THIRD_PARTY_LICENSES.txt", "third-party-licenses.json", "command-sandbox-build-inputs.json"];
  for (const name of [...required, "unrelated.txt"]) await writeFile(path.join(stage, name), name);
  for (const present of [false, true]) {
    if (present) await writeFile(path.join(stage, "unattended-acceptance.json"), "evidence");
    const destination = path.join(root, String(present));
    for (const entry of entries) await copyFiles([new FileMatcher(path.join(root, entry.from), path.join(destination, entry.to), value => value, entry.filter)], undefined, false);
    assert.deepEqual((await readdir(path.join(destination, "bin/command-sandbox"))).sort(), [...required, ...(present ? ["unattended-acceptance.json"] : [])].sort());
    await assert.rejects(access(path.join(destination, "bin/command-sandbox/unrelated.txt")), { code: "ENOENT" });
  }
});

test("Cua Driver resources copy exactly the five runtime and license files outside ASAR", async context => {
  const entry = YAML.parse(source).extraResources.find(entry => entry.from === "resources/bin/cua-driver");
  assert.deepEqual(entry, { from: "resources/bin/cua-driver", to: "bin/cua-driver" });
  const fixture = await createCuaFixture(context);
  await fixture.populateOutputDir();
  const destination = path.join(fixture.root, "win-unpacked/resources", entry.to);
  await copyFiles([new FileMatcher(fixture.outputDir, destination, value => value, entry.filter)], undefined, false);
  assert.deepEqual((await readdir(destination)).sort(), [
    "LICENSE", "THIRD_PARTY_NOTICES.md", "cua-cursor-theme.exe", "cua-driver-uia.exe", "cua-driver.exe",
  ]);
  assert.deepEqual(await verifyCuaDriverPackage(destination, { manifest: fixture.manifest }), {
    directory: destination, version: "0.73.1", fileCount: 5,
  });
});

test("both Windows package entrypoints prepare and verify helpers and Cua Driver before and after packaging", () => {
  assert.equal(packageJson.scripts["build:history-helpers"], "node scripts/build/history-helpers.mjs");
  assert.equal(packageJson.scripts["verify:history-helpers"], "node scripts/verify/history-helpers.mjs");
  assert.equal(packageJson.scripts["build:text-search-helper"], "node scripts/build/text-search-helper.mjs");
  for (const key of ["package:win:dir", "package:win"]) {
    const steps = packageJson.scripts[key]?.split(" && ");
    assert.ok(steps, `${key} is a supported Windows package entrypoint`);
    for (const step of ["pnpm run build", "pnpm run build:screenshot-helper", "pnpm run build:history-helpers", "pnpm run verify:history-helpers", "pnpm run build:text-search-helper", "pnpm run build:workspace-helper", "pnpm run verify:workspace-helper", "pnpm run build:cua-supervisor", "pnpm run verify:cua-supervisor", "pnpm run prepare:mingit"])
      assert.ok(steps.includes(step), `${key} must include ${step}`);
    const build = steps.indexOf("pnpm run build:history-helpers");
    const verify = steps.indexOf("pnpm run verify:history-helpers");
    const pack = steps.findIndex(step => step.startsWith("electron-builder --win"));
    const cuaSupervisorBuild = steps.indexOf("pnpm run build:cua-supervisor");
    const cuaSupervisorVerify = steps.indexOf("pnpm run verify:cua-supervisor");
    assert.ok(cuaSupervisorBuild < cuaSupervisorVerify && cuaSupervisorVerify < pack);
    const userTerminalBuild = steps.indexOf("pnpm run build:user-terminal-helper");
    const userTerminalVerify = steps.indexOf("pnpm run verify:user-terminal-helper");
    assert.ok(userTerminalBuild >= 0 && userTerminalBuild < userTerminalVerify && userTerminalVerify < pack);
    assert.ok(steps.indexOf("pnpm run verify:user-terminal-helper release/win-unpacked/resources/bin") > pack);
    assert.ok(steps.indexOf("pnpm run prepare:command-sandbox") >= 0 && steps.indexOf("pnpm run prepare:command-sandbox") < pack);
    assert.ok(steps.indexOf("pnpm run verify:command-sandbox") > steps.indexOf("pnpm run prepare:command-sandbox") && steps.indexOf("pnpm run verify:command-sandbox") < pack);
    assert.ok(steps.indexOf("pnpm run verify:command-sandbox release/win-unpacked/resources/bin/command-sandbox") > pack);
    assert.ok(steps.indexOf("pnpm run prepare:cua-driver") >= 0 && steps.indexOf("pnpm run prepare:cua-driver") < pack);
    assert.ok(steps.indexOf("pnpm run verify:cua-driver:package") > steps.indexOf("pnpm run prepare:cua-driver") && steps.indexOf("pnpm run verify:cua-driver:package") < pack);
    assert.ok(steps.indexOf("pnpm run verify:cua-driver:package release/win-unpacked/resources/bin/cua-driver") > pack);
    assert.ok(steps.indexOf("pnpm run prepare:tinyasr") >= 0 && steps.indexOf("pnpm run prepare:tinyasr") < pack);
    if (key === "package:win:dir")
      assert.ok(steps.indexOf("pnpm run verify:cua-supervisor release/win-unpacked/resources/bin") > pack);
    assert.ok(build < verify && verify < pack, `${key} must verify built helpers before electron-builder`);
    assert.ok(verify < steps.indexOf("pnpm run build:text-search-helper") && steps.indexOf("pnpm run build:text-search-helper") < pack, `${key} must stage the trusted text-search binary before packaging`);
    assert.ok(steps.indexOf("pnpm run build:workspace-helper") < steps.indexOf("pnpm run verify:workspace-helper") && steps.indexOf("pnpm run verify:workspace-helper") < pack);
  }
  assert.equal(packageJson.scripts["prepare:command-sandbox"], "node scripts/build/prepare-command-sandbox.mjs");
  assert.equal(packageJson.scripts["verify:command-sandbox"], "node scripts/verify/command-sandbox/package.mjs");
  assert.equal(packageJson.scripts["prepare:cua-driver"], "node scripts/build/prepare-cua-driver.mjs");
  assert.equal(packageJson.scripts["verify:cua-driver:package"], "node scripts/verify/cua-driver/package.mjs");
  assert.match(packageJson.scripts["package:win:dir"], /electron-builder --win --dir --x64 && pnpm run verify:tinyasr release\/win-unpacked\/resources\/bin\/tinyasr && node scripts\/verify\/text-search-helper\.mjs release\/win-unpacked\/resources\/bin && pnpm run verify:workspace-helper release\/win-unpacked\/resources\/bin && pnpm run verify:history-helpers release\/win-unpacked\/resources\/bin && pnpm run verify:cua-supervisor release\/win-unpacked\/resources\/bin && pnpm run verify:user-terminal-helper release\/win-unpacked\/resources\/bin && pnpm run verify:command-sandbox release\/win-unpacked\/resources\/bin\/command-sandbox && pnpm run verify:cua-driver:package release\/win-unpacked\/resources\/bin\/cua-driver$/);
  assert.match(packageJson.scripts["package:win"], /electron-builder --win nsis --publish never --x64 && pnpm run verify:user-terminal-helper release\/win-unpacked\/resources\/bin && pnpm run verify:command-sandbox release\/win-unpacked\/resources\/bin\/command-sandbox && pnpm run verify:cua-driver:package release\/win-unpacked\/resources\/bin\/cua-driver && pnpm run verify:installer$/);
});

test("installer verification rejects missing packaged helpers before checking legacy artifacts", () => {
  assert.equal(packageJson.scripts["verify:installer"], "pnpm run verify:tinyasr release/win-unpacked/resources/bin/tinyasr && node scripts/verify/text-search-helper.mjs release/win-unpacked/resources/bin && node scripts/verify/history-helpers.mjs release/win-unpacked/resources/bin && node scripts/verify/workspace-helper.mjs release/win-unpacked/resources/bin && node scripts/verify/cua-supervisor.mjs release/win-unpacked/resources/bin && node scripts/build/user-terminal-helper.mjs --verify release/win-unpacked/resources/bin && node scripts/verify/installer-artifacts.mjs");
});

test("the real Windows NSIS workflow uses the same verified package entrypoint", () => {
  const steps = packageWorkflow.jobs.package.steps;
  assert.ok(steps.some(step => step.run === "pnpm run package:win"));
  assert.ok(!steps.some(step => /(npx|pnpm exec) electron-builder/.test(step.run ?? "")));
  assert.ok(steps.some(step => step.run === "pnpm run verify:installer"));
  // Electron 43 no longer downloads its binary on install; packaging needs it prepared first.
  const prepare = steps.findIndex(step => /pnpm exec install-electron/.test(step.run ?? ""));
  assert.ok(prepare >= 0 && prepare < steps.findIndex(step => step.run === "pnpm run package:win"));
  assert.deepEqual(packageWorkflow.permissions, { contents: "read" });
});

test("pinned retrieval models and provenance ship externally without unrelated models", async context => {
  const entry = YAML.parse(source).extraResources.find(entry => entry.from === "models");
  assert.ok(entry, "package must include the pinned local retrieval models");
  const root = await mkdtemp(path.join(os.tmpdir(), "firefly-model-package-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const required = ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "sentencepiece.bpe.model", "onnx/model_quantized.onnx", "README.md"];
  const shipped = [...required.map(name => "Xenova/bge-m3/" + name), ...required.map(name => "bge-reranker-base/" + name), "provenance/FlagEmbedding-LICENSE", "provenance/smh-pinned-assets.json"];
  for (const name of [...shipped, "unrelated-model/onnx/model.onnx", "cache/untrusted.bin"]) {
    const location = path.join(root, "models", name);
    await mkdir(path.dirname(location), { recursive: true });
    await writeFile(location, name);
  }
  await copyFiles([new FileMatcher(path.join(root, entry.from), path.join(root, "resources", entry.to), value => value, entry.filter)], undefined, false);
  for (const name of shipped) assert.equal(await readFile(path.join(root, "resources/models", name), "utf8"), name);
  await assert.rejects(access(path.join(root, "resources/models/unrelated-model/onnx/model.onnx")), { code: "ENOENT" });
  await assert.rejects(access(path.join(root, "resources/models/cache/untrusted.bin")), { code: "ENOENT" });
});

test("Main compilation omits simulator sources while the independent simulator entry set retains them", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const compileSet = config => {
    const loaded = ts.readConfigFile(path.join(root, config), ts.sys.readFile);
    assert.equal(loaded.error, undefined);
    const parsed = ts.parseJsonConfigFileContent(loaded.config, ts.sys, root);
    assert.deepEqual(parsed.errors, []);
    return ts.createProgram(parsed.fileNames, parsed.options).getSourceFiles()
      .map(file => path.relative(root, file.fileName).split(path.sep).join("/"));
  };
  const main = compileSet("tsconfig.main.json");
  assert.ok(main.includes("src/main/index.ts"));
  assert.deepEqual(main.filter(file => file.startsWith("src/main/features/diagnostics/sim/")), [],
    "production Main must not compile simulator roots or import them transitively");
  const sim = compileSet("tsconfig.sim.json");
  assert.ok(sim.includes("src/main/features/diagnostics/sim/dmae-sim.ts"));
  assert.ok(sim.includes("src/main/features/diagnostics/sim/run-l2-sim.ts"));
  assert.ok(sim.includes("src/main/knowledge/rag/worldbook.ts"));
});

test("installer file selection excludes both simulator outputs while retaining production entries", async context => {
  const config = YAML.parse(source);
  const root = await mkdtemp(path.join(os.tmpdir(), "firefly-simulator-package-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const input = path.join(root, "input"), destination = path.join(root, "selected");
  const retained = [
    "dist/main/main/index.js", "dist/preload/preload/index.js",
    "dist/renderer/react/index.html", "dist/cli/index.js", "package.json",
  ];
  const omitted = [
    "dist/main/main/features/diagnostics/sim/dmae-sim.js", "dist/main/main/features/diagnostics/sim/render/stats.js",
    "dist/sim/main/features/diagnostics/sim/run-l2-sim.js",
  ];
  for (const file of [...retained, ...omitted]) {
    const location = path.join(input, file);
    await mkdir(path.dirname(location), { recursive: true });
    await writeFile(location, file);
  }
  await copyFiles([new FileMatcher(input, destination, value => value, config.files)], undefined, false);
  for (const file of retained) assert.equal(await readFile(path.join(destination, file), "utf8"), file);
  for (const file of omitted) await assert.rejects(access(path.join(destination, file)), { code: "ENOENT" });
});


test("disclaimers copy as two offline resources without other documentation", async context => {
  const config = YAML.parse(source);
  assert.equal(config.extraResources.some(entry => entry.from === "docs" || entry.from.startsWith("docs/") || entry.from.startsWith("legal/")), false);
  const entries = config.extraFiles.filter(entry => entry.from === "LICENSE" || entry.from === "docs" || entry.from.startsWith("docs/") || entry.from.startsWith("legal/"));
  assert.deepEqual(entries, [
    { from: "LICENSE", to: "LICENSE" },
    { from: "legal/MODEL_LICENSE.md", to: "legal/MODEL_LICENSE.md" },
    { from: "legal/THIRD_PARTY_NOTICES.md", to: "legal/THIRD_PARTY_NOTICES.md" },
    { from: "legal/disclaimer.zh-CN.md", to: "legal/disclaimer.zh-CN.md" },
    { from: "legal/disclaimer.en.md", to: "legal/disclaimer.en.md" },
    { from: "legal/MiniMax-document-themes-LICENSE.txt", to: "legal/MiniMax-document-themes-LICENSE.txt" },
  ]);
  const destination = await mkdtemp(path.join(os.tmpdir(), "firefly-disclaimers-"));
  context.after(() => rm(destination, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../../", import.meta.url));
  for (const entry of entries) {
    await copyFiles([new FileMatcher(path.join(root, entry.from), path.join(destination, entry.to), value => value)], undefined, false);
    assert.deepEqual(await readFile(path.join(destination, entry.to)), await readFile(path.join(root, entry.from)));
  }
  assert.deepEqual((await readdir(path.join(destination, "legal"))).sort(), ["MODEL_LICENSE.md", "MiniMax-document-themes-LICENSE.txt", "THIRD_PARTY_NOTICES.md", "disclaimer.en.md", "disclaimer.zh-CN.md"]);
  // Every relative link in a shipped notice must resolve inside the staged install; repository-only targets use absolute GitHub URLs.
  for (const file of await readdir(path.join(destination, "legal"))) {
    const text = await readFile(path.join(destination, "legal", file), "utf8");
    for (const [, target] of text.matchAll(/\]\((?!https?:|mailto:|#)([^)#\s]+)/g)) {
      await access(path.join(destination, "legal", target));
    }
  }
  // The model README ships under the renderer public folder, not beside legal/, so it may not use relative links outside its folder.
  const modelReadme = await readFile(path.join(root, "src/renderer/public/models/firefly/README.md"), "utf8");
  for (const [, target] of modelReadme.matchAll(/\]\((?!https?:|mailto:|#)([^)#\s]+)/g)) {
    assert.equal(target.startsWith("../"), false, `model README link escapes its folder: ${target}`);
  }
  const input = await mkdtemp(path.join(os.tmpdir(), "firefly-docs-input-"));
  context.after(() => rm(input, { recursive: true, force: true }));
  await mkdir(path.join(input, "docs/user-guide"), { recursive: true });
  await writeFile(path.join(input, "docs/user-guide/index.md"), "unrelated guide");
  const application = path.join(destination, "application");
  await copyFiles([new FileMatcher(input, application, value => value, config.files)], undefined, false);
  await assert.rejects(access(path.join(application, "docs/user-guide/index.md")), { code: "ENOENT" });
});

test("the product resources exclude both classes of retired skill presets and the offline plugin catalog", () => {
  const config = YAML.parse(source);
  const extras = [...config.extraFiles, ...config.extraResources];
  const retired = filepath => ["skills", "vendor/firefly-skills", "firefly-skills", "plugin-marketplace"]
    .some(prefix => filepath === prefix || filepath.startsWith(prefix + "/"));
  assert.deepEqual(extras.filter(({ from, to }) => retired(from) || retired(to)), []);
  assert.ok(config.files.includes("!vendor/firefly-skills/**/*"));
  assert.ok(config.files.includes("!dist/main/plugin-marketplace/**/*"));
  assert.doesNotMatch(String(packageJson.scripts["build:main"]), /plugin-marketplace/);
});

test("checked preservation runs before either upgrader can remove old files", () => {
  const guardedRename = installerInclude.match(/!macro FireflyVerifiedRename SOURCE TARGET[\s\S]*?!macroend/)?.[0] ?? "";
  assert.match(guardedRename, /Rename "\$\{SOURCE\}" "\$\{TARGET\}"/);
  assert.match(guardedRename, /\$\{Errors\}/);
  assert.match(guardedRename, /!insertmacro FireflyStopPreservation/);
  const stop = installerInclude.match(/!macro FireflyStopPreservation REASON[\s\S]*?!macroend/)?.[0] ?? "";
  assert.match(stop, /SetErrorLevel [1-9][0-9]*\s+Quit/);
  const interactive = installerInclude.match(/Function FireflyBeforeInstallFiles[\s\S]*?FunctionEnd/)?.[0] ?? "";
  const silent = installerInclude.match(/!macro customInit[\s\S]*?!macroend/)?.[0] ?? "";
  const remove = installerInclude.match(/!macro customRemoveFiles[\s\S]*?!macroend/)?.[0] ?? "";
  assert.match(interactive, /!insertmacro FireflyPrepareUpgrade/);
  assert.match(silent, /!insertmacro FireflyPrepareUpgrade/);
  assert.match(remove, /!insertmacro FireflyStashUserContent\s+RMDir \/r "\$INSTDIR"/);
});

test("silent preservation follows the pinned electron-builder mode switch without replacing signing or UAC", async () => {
  const nsis = YAML.parse(source).nsis;
  assert.equal(nsis.oneClick, false);
  assert.equal(nsis.script, undefined); // A custom script bypasses the builder-generated signed uninstaller.
  const builder = require("app-builder-lib/package.json");
  assert.equal(builder.version, "26.15.3", "Re-check this ordering when changing the packaging toolchain");
  const templates = path.join(path.dirname(require.resolve("app-builder-lib/package.json")), "templates", "nsis");
  const script = await readFile(path.join(templates, "installer.nsi"), "utf8");
  const section = await readFile(path.join(templates, "installSection.nsh"), "utf8");
  assert.match(script, /!insertmacro initMultiUser\s+!ifmacrodef customInit\s+!insertmacro customInit/);
  assert.match(script, /\$hasPerMachineInstallation == "1"[^\r\n]*\s+\$\{andIf\} \$\{Silent\}[\s\S]*?\$\{UAC_IsAdmin\}[\s\S]*?!insertmacro UAC_RunElevated[\s\S]*?Quit\s+\$\{else\}\s+!insertmacro setInstallModePerAllUsers[\s\S]*?!include "installSection.nsh"/);
  assert.match(section, /!insertmacro uninstallOldVersion SHELL_CONTEXT[\s\S]*?!insertmacro installApplicationFiles/);
  const init = installerInclude.match(/!macro customInit[\s\S]*?!macroend/)?.[0] ?? "";
  assert.match(init, /\$hasPerMachineInstallation == "1"\s+\$\{If\} \$\{UAC_IsAdmin\}\s+!insertmacro setInstallModePerAllUsers\s+!insertmacro FireflyPrepareUpgrade\s+\$\{EndIf\}\s+\$\{Else\}\s+!insertmacro FireflyPrepareUpgrade/);
});

test("workspace restart helper ships outside ASAR and packaged bytes match the verified single-link staging resource", async context=>{
  const entry=YAML.parse(source).extraResources.find(entry=>entry.to==="bin/firefly-workspace-restart.exe");
  assert.deepEqual(entry,{from:"native/target/workspace-restart-stage/firefly-workspace-restart.exe",to:"bin/firefly-workspace-restart.exe"});
  const root=await mkdtemp(path.join(await realpath(os.tmpdir()),"workspace-restart-package-"));
  context.after(()=>rm(root,{recursive:true,force:true}));
  const staged=path.join(root,entry.from);await mkdir(path.dirname(staged),{recursive:true});await writeFile(staged,syntheticHistoryHelper());
  const destination=path.join(root,"resources",entry.to);
  await copyFiles([new FileMatcher(staged,destination,value=>value,entry.filter)],undefined,false);
  const {verifyWorkspaceRestartHelper}=await import("../verify/workspace-helper.mjs");
  assert.equal((await verifyWorkspaceRestartHelper(path.dirname(destination),staged)).size,syntheticHistoryHelper().length);
  await writeFile(destination,Buffer.concat([syntheticHistoryHelper(),Buffer.from("different")]));
  await assert.rejects(verifyWorkspaceRestartHelper(path.dirname(destination),staged),/mismatch/i);
});
test("the offline ASR pack uses an explicit builder allowlist outside ASAR", async context => {
  const { releaseFiles } = await import("./tinyasr.mjs");
  const entry = YAML.parse(source).extraResources.find(row => row.to === "bin/tinyasr");
  assert.equal(entry.from, "resources/bin/tinyasr");
  assert.deepEqual([...entry.filter].sort(), releaseFiles);
  const tmp = await mkdtemp(path.join(await realpath(os.tmpdir()),"tinyasr-copy-"));
  context.after(() => rm(tmp, {recursive:true,force:true}));
  const from = path.join(tmp,entry.from), to = path.join(tmp,"win-unpacked","resources",entry.to);
  for (const f of [...releaseFiles, "models/yue.tzf", "models/unlisted.tzf", "old.dll"]) {
    await mkdir(path.dirname(path.join(from,f)),{recursive:true});
    await writeFile(path.join(from,f), f);
  }
  await copyFiles([new FileMatcher(from,to,value=>value,entry.filter)],undefined,false);
  for (const f of releaseFiles) assert.equal(await readFile(path.join(to,f),"utf8"), f);
  for (const f of ["models/yue.tzf","models/unlisted.tzf","old.dll"]) await assert.rejects(access(path.join(to,f)),{code:"ENOENT"});
});
