import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = fs.realpathSync.native(path.join(here, "../../.."));
const output = path.join(repo, "output");
assert.deepEqual(process.argv.slice(2), ["--synthetic"], "Only --synthetic is accepted");
assert.equal(process.platform, "win32");
assert.equal(fs.realpathSync.native(process.cwd()), repo);
fs.mkdirSync(output, { recursive: true });
assert.equal(fs.realpathSync.native(output), output);

function removeFixture(root, parent, prefix) {
  assert.equal(path.dirname(root), parent);
  assert.ok(path.basename(root).startsWith(prefix));
  assert.equal(fs.realpathSync.native(root), root);
  fs.rmSync(root, { recursive: true, maxRetries: 5 });
}
function inventory(root) {
  const files = Object.create(null);
  for (const item of fs.readdirSync(root, { recursive: true }).sort()) {
    const file = path.join(root, item);
    assert.equal(fs.realpathSync.native(file), file);
    const stat = fs.lstatSync(file);
    files[item] = stat.isDirectory() ? null : createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  return files;
}

function runFixture(base, build) {
  const root = fs.mkdtempSync(path.join(base, "firefly-data-migration-"));
  try {
    const marker = randomUUID();
    fs.writeFileSync(path.join(root, "synthetic.id"), marker, { flag: "wx" });
    const temp = path.join(root, "temp");
    fs.mkdirSync(temp);
    const { buildMinimalHelperEnv } = require(path.join(build, "main/base/security/child-process-env.js"));
    const env = buildMinimalHelperEnv();
    for (const key of Object.keys(env)) {
      if (/^(APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|HOME|USERPROFILE)$/i.test(key)) delete env[key];
    }
    Object.assign(env, {
      APPDATA: root, LOCALAPPDATA: root, TEMP: temp, TMP: temp, TMPDIR: temp, USERPROFILE: root, HOME: root,
      FF_TEST_ROOT: root, FF_TEST_BUILD: build, FF_TEST_MARKER: marker,
    });
    function run(stage) {
      const child = spawnSync(require("electron"), [
        path.join(here, "entry.cjs"), "--synthetic", "--user-data-dir=" + path.join(temp, stage),
        "--disk-cache-dir=" + path.join(temp, "cache"), "--crash-dumps-dir=" + path.join(temp, "crashes"),
      ], { env: { ...env, FF_TEST_STAGE: stage }, windowsHide: true, timeout: 45000, encoding: "utf8" });
      if (child.error) throw child.error;
      const reason = child.stderr?.match(/FF_TEST_FAILURE [\w. -]+/)?.[0] ?? "no child diagnostic";
      assert.equal(child.status, 0, stage + ": " + reason);
      const report = JSON.parse(fs.readFileSync(path.join(root, stage + ".json"), "utf8"));
      assert.equal(report.stage, stage);
      assert.equal(report.marker, marker);
      assert.equal(report.pid, child.pid);
      return report;
    }
    const source = path.join(root,"Firefly-1.2.0"), target=path.join(root,"Firefly-1.3");
    const resources=path.join(root,"native-resources","bin");fs.mkdirSync(resources,{recursive:true});
    fs.copyFileSync(path.join(repo,"native","target","release","firefly-workspace-restart.exe"),path.join(resources,"firefly-workspace-restart.exe"));
    const historical=path.join(root,"Firefly");fs.mkdirSync(historical);fs.writeFileSync(path.join(historical,"historical.txt"),"synthetic old 1.1");
    const seed = run("seed");
    const original = inventory(source);
    const stale=path.join(root,".Firefly-1.3-migration.lock");fs.writeFileSync(stale,"synthetic interrupted marker");
    assert.equal(fs.existsSync(target), false);
    const initial = run("bootstrap");
    assert.equal(initial.status, "migrated");
    const migrated = inventory(target);
    assert.ok(migrated["schema_version.json"]);
    delete migrated["schema_version.json"];
    assert.ok(migrated["Local State"]);
    assert.ok(migrated["host-credential-vault.json"]);
    assert.equal(migrated[path.join("memory","data","memory.sqlite")],original[path.join("memory","data","memory.sqlite")]);
    const oldKey=JSON.parse(fs.readFileSync(path.join(source,"Local State"),"utf8")).os_crypt.encrypted_key;
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target,"Local State"),"utf8")),{os_crypt:{encrypted_key:oldKey}});
    assert.equal(Object.keys(migrated).some(name=>/^(?:Cache|GPUCache|Network|Partitions|logs|browser)(?:[\\/]|$)/.test(name)),false);
    const targetReport=run("target");assert.equal(targetReport.credentialReview.cleared,1);
    const reopened = run("recheck");
    assert.equal(reopened.status, "current");
    assert.match(reopened.recovery, /^restored-[A-Za-z0-9]{6}$/);
    const restored=inventory(path.join(root,reopened.recovery));
    for(const [leaf,digest] of Object.entries(restored))assert.equal(digest,original[leaf]);
    assert.ok(restored["model-settings.json"]);
    assert.equal(restored[path.join("memory","data","memory.sqlite")],original[path.join("memory","data","memory.sqlite")]);
    const name=fs.readdirSync(root).find(name=>name.endsWith(".ffbackup"));const backup=path.join(root,name),holding=backup+".holding";
    fs.renameSync(backup,holding);
    try{const restarted=run("restart");assert.equal(restarted.credentialReview.cleared,0);}finally{fs.renameSync(holding,backup);}
    run("restored");
    assert.equal(fs.readFileSync(stale,"utf8"),"synthetic interrupted marker");
    assert.deepEqual(inventory(source), original);
    assert.equal(fs.readFileSync(path.join(historical,"historical.txt"),"utf8"),"synthetic old 1.1");
    assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".ffbackup")).length, 1);
    return { drive: path.parse(base).root, electron: seed.electron, entryCount: Object.keys(original).length,
      isolatedBootstrap: true, targetOpened: true, restartVerified: true, originalPreserved: true,
      restoredFromArchive: true, memoryRow: true, chatSession: true, vaultValue: true, modelKey: true, historical11Preserved:true, preReadyNativeProtection:true,canonicalSqliteChat:true,oldWorkspaceAuthorizationNotRestored:true,legacyMarkerPreserved:true,actualModelLoaderReentry:true,normalStartupWithoutColdBackup:true };
  } finally { removeFixture(root, base, "firefly-data-migration-"); }
}

const build = fs.mkdtempSync(path.join(output, "firefly-migration-build-"));
try {
  const compiled = spawnSync(process.execPath, [
    require.resolve("typescript/bin/tsc"), "-p", process.env.FIREFLY_MIGRATION_TEST_TSCONFIG || "tsconfig.main.json", "--noEmit","false","--outDir", build, "--sourceMap", "false",
  ], { stdio: "inherit", windowsHide: true });
  assert.equal(compiled.status, 0, "Main compilation failed");
  for (const base of [fs.realpathSync.native(os.tmpdir()), output]) {
    console.log(JSON.stringify(runFixture(base, build)));
  }
} finally { removeFixture(build, output, "firefly-migration-build-"); }
