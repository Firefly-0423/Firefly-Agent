"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");
const { restoreSyntheticBackup } = require("./restore.cjs");

const { FF_TEST_ROOT: root, FF_TEST_STAGE: stage, FF_TEST_BUILD: build, FF_TEST_MARKER: marker } = process.env;
const readReport = name => JSON.parse(fs.readFileSync(path.join(root, name + ".json"), "utf8"));
const moduleAt = name => require(path.join(build, "main", name + ".js"));
let checkpoint = "fixture";
function pathsBeforeReady() {
  assert.equal(app.isPackaged, false);
  assert.equal(app.isReady(), false);
  assert.ok(process.argv.includes("--synthetic"));
  assert.ok(["seed", "bootstrap", "target", "recheck", "restart", "restored"].includes(stage));
  assert.match(path.basename(root), /^firefly-data-migration-[A-Za-z0-9]{6}$/);
  assert.equal(fs.realpathSync.native(root), root);
  assert.equal(fs.readFileSync(path.join(root, "synthetic.id"), "utf8"), marker);
  assert.equal(path.dirname(build), path.join(fs.realpathSync.native(process.cwd()), "output"));
  assert.match(path.basename(build), /^firefly-migration-build-[A-Za-z0-9]{6}$/);
  assert.equal(fs.realpathSync.native(build), build);
  const bootstrap = stage === "bootstrap" || stage === "recheck";
  let leaf = bootstrap ? "isolated-bootstrap" : stage === "seed" ? "Firefly-1.2.0" : "Firefly";
  if (stage === "restored") {
    leaf = readReport("recheck").recovery;
    assert.match(leaf, /^restored-[A-Za-z0-9]{6}$/);
  }
  const userData = path.join(root, leaf);
  if (stage !== "seed" && stage !== "bootstrap") assert.equal(fs.realpathSync.native(userData), userData);
  const profile = { kind: "smoke", isolationRoot: root, applicationName: "Firefly-synthetic-migration",
    appData: root, userData, sessionData: userData, logs: path.join(userData, "logs") };
  moduleAt("base/identity/runtime-profile").applyElectronPaths(app, profile);
  app.disableHardwareAcceleration();
  assert.equal(app.isReady(), false);
  return { profile, bootstrap };
}

async function migrate(protection) {
  checkpoint = "cold-check";
  const { migrateFireflyDataDirectory } = moduleAt("base/identity/data-migration");
  const { acquireMemoryOpenLease } = moduleAt("memory/core/windows-open-lock");
  const oldData = path.join(root, "Firefly-1.2.0/memory/data");
  // The synthetic seed process exited before this launch. A memory lease alone is not production writer exclusion.
  const lease = stage === "bootstrap" ? await acquireMemoryOpenLease(oldData, path.join(root, "lease")) : null;
  try {
    checkpoint = "publish";
    const result = await migrateFireflyDataDirectory({ appData: root, appVersion: "1.3.0", platform: process.platform,
      protection, assertQuiescent() { assert.ok(lease); lease.assertHeld(); } });
    assert.equal(result.target, path.join(root, "Firefly"));
    assert.equal(app.getPath("userData"), path.join(root, "isolated-bootstrap"));
    if (stage === "bootstrap") {
      assert.equal(result.status, "migrated");
      return { status: result.status };
    }
    assert.equal(result.status, "current");
    checkpoint = "restore";
    const backups = fs.readdirSync(root).filter(name => name.endsWith(".ffbackup"));
    assert.equal(backups.length, 1);
    const recovery = restoreSyntheticBackup(path.join(root, backups[0]), protection.unseal);
    return { status: result.status, recovery: path.basename(recovery) };
  } finally { await lease?.release(); }
}

async function verifyProfile(profile, protection) {
  const seed = stage === "seed";
  checkpoint = "storage";
  const storage = moduleAt("base/storage/storage-context").initializeStorageContext(profile);
  assert.equal(storage.dataRoot, app.getPath("userData"));
  assert.equal(storage.sessionRoot, app.getPath("sessionData"));
  if (seed) {
    for (const name of ["app-settings.json", "model-settings.json"]) {
      fs.writeFileSync(path.join(storage.dataRoot, name), "{}", { flag: "wx" });
    }
  }
  const original = seed ? {} : readReport("seed");
  checkpoint = "vault";
  const vault = moduleAt("platform/security/host-credential-vault").getHostCredentialVault();
  const secret = { token: "synthetic-only-" + marker };
  const ref = seed ? vault.put("synthetic-profile", secret) : original.ref;
  assert.deepEqual(vault.get("synthetic-profile", ref), secret);
  checkpoint = "chat";
  const chats = moduleAt("features/sessions/chats-store");
  chats.initialize();
  const messages = [{ id: "sample", role: "user", content: "synthetic chat " + marker, at: 17 }];
  const id = seed ? chats.createSession({ mode: "chat", initialMessages: messages }).id : original.id;
  assert.deepEqual(chats.getSession(id)?.messages, messages);
  checkpoint = "memory-key";
  const { loadOrCreateMemoryKey } = moduleAt("memory/core/protected-key");
  const handle = await loadOrCreateMemoryKey({ roots: storage.memory, protection: {
    protect: async bytes => { assert.ok(seed); return protection.seal(bytes); },
    unprotect: async bytes => protection.unseal(Buffer.from(bytes)),
  } });
  try {
    checkpoint = "memory-row";
    const key = moduleAt("memory/core/key-provider").copyMemoryKeyBytes(handle);
    try {
      const databasePath = path.join(storage.memory.dataRoot, "memory.sqlite");
      const repository = moduleAt("memory/database/repository").openMemoryRepository({ databasePath, key });
      try {
        const payload = { title: "synthetic star", text: marker };
        if (seed) assert.deepEqual(repository.writeBatch({ commandId: "seed", scopeKey: "profile", records: [
          { table: "sources", id: "sample", revision: 1, payload },
        ] }), { inserted: 1 });
        const rows = repository.readRows("sources", "profile");
        assert.equal(rows.length, 1);
        assert.equal(rows[0].id, "sample");
        assert.deepEqual(rows[0].payload, payload);
      } finally { repository.close(); }
    } finally { key.fill(0); }
  } finally { await handle.destroy(); }
  return { ref, id };
}

async function main() {
  const { profile, bootstrap } = pathsBeforeReady();
  await app.whenReady();
  checkpoint = "system-protection";
  const { hostCredentialProtection: vault } = moduleAt("platform/security/host-credential-vault");
  assert.ok(vault.isEncryptionAvailable());
  const protection = {
    seal: bytes => vault.encryptString(Buffer.from(bytes).toString("base64")),
    unseal: blob => Buffer.from(vault.decryptString(blob), "base64"),
  };
  const evidence = bootstrap ? await migrate(protection) : await verifyProfile(profile, protection);
  fs.writeFileSync(path.join(root, stage + ".json"), JSON.stringify({
    marker, stage, pid: process.pid, electron: process.versions.electron, ...evidence,
  }), { flag: "wx" });
}

main().then(() => app.exit(0)).catch(error => {
  const code = error?.code ?? error?.message;
  const safe = typeof code === "string" && /^[A-Z_0-9]+$/.test(code) ? code : "UNEXPECTED";
  fs.writeSync(2, "FF_TEST_FAILURE " + checkpoint + " " + safe + "\n");
  app.exit(1);
});
