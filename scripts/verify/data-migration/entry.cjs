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
  let leaf = bootstrap ? "isolated-bootstrap" : stage === "seed" ? "Firefly-1.2.0" : "Firefly-1.3";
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
  if(!bootstrap)assert.equal(app.requestSingleInstanceLock(),true);
  assert.equal(app.isReady(), false);
  return { profile, bootstrap };
}

// The actual Main pre-ready Windows migration adapter (fixed helper, DPAPI and legacy lock).
function migrateBeforeReady() {
  assert.equal(app.isReady(),false);
  checkpoint="cold-check";
  const {prepareProductionMigration}=moduleAt("base/identity/production-migration-bootstrap");
  const resourcesPath=path.join(root,"native-resources");
  const result=prepareProductionMigration({appData:root,appVersion:"1.3.0",resourcesPath});
  assert.equal(result.target,path.join(root,"Firefly-1.3"));
  assert.equal(app.getPath("userData"),path.join(root,"isolated-bootstrap"));
  if(stage==="bootstrap") {
    assert.equal(result.status,"migrated");
    return {status:result.status};
  }
  assert.equal(result.status,"current");
  checkpoint="restore";
  const {invokeWorkspaceRestartNative,packagedWorkspaceRestartHelper}=moduleAt("base/identity/workspace-restart-native");
  const backups=fs.readdirSync(root).filter(name=>name.endsWith(".ffbackup"));
  assert.equal(backups.length,1);
  const recovery=restoreSyntheticBackup(result.backupForRecovery(),bytes=>{
    const result=invokeWorkspaceRestartNative(packagedWorkspaceRestartHelper(resourcesPath),["migration","unprotect"],bytes);
    assert.equal(result.status,0);
    return result.stdout;
  });
  return {status:result.status,recovery:path.basename(recovery)};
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
  const modelFile=path.join(storage.dataRoot,"model-settings.json");
  if(seed){
    const good=vault.seal("fixture-api-"+marker),bad=vault.seal("fixture-bad-"+marker);
    const tampered=Buffer.from(bad.ciphertext,"base64");tampered[tampered.length-1]^=1;bad.ciphertext=tampered.toString("base64");
    const base={provider:"openai",model:"synthetic-model",baseUrl:"https://fixture.invalid/v1"};
    fs.writeFileSync(modelFile,JSON.stringify({schemaVersion:2,provider:"openai",defaultModelProfileId:"synthetic",modelProfiles:[
      {...base,id:"synthetic",displayName:"good",apiKey:good},{...base,id:"bad",displayName:"bad",apiKey:bad}
    ]}));
  }
  if(stage==="target"||stage==="restart"){
    checkpoint="actual-model-settings-loader";
    const model=moduleAt("model/config/model-settings");
    model.assertModelSettingsReadable();
    const loaded=model.loadModelSettings();
    const good=loaded.modelProfiles.find(row=>row.id==="synthetic"),bad=loaded.modelProfiles.find(row=>row.id==="bad");
    assert.equal(good.apiKey,"fixture-api-"+marker);
    if(stage==="target"){
      assert.equal(bad.apiKey,"");
      model.saveModelSettings({modelProfiles:loaded.modelProfiles.map(row=>row.id==="bad"?{...row,apiKey:"fixture-reentered-"+marker}:row)});
    }else assert.equal(bad.apiKey,"fixture-reentered-"+marker);
  }else{
    assert.equal(vault.unseal(JSON.parse(fs.readFileSync(modelFile,"utf8")).modelProfiles[0].apiKey),"fixture-api-"+marker);
  }
  checkpoint = "chat";
  const chats=moduleAt("features/sessions/chats-store");
  const {createWorkspaceBindingOwner,directoryKey}=moduleAt("features/sessions/workspace-binding-owner");
  const owner=createWorkspaceBindingOwner();
  chats.initialize(owner);
  const {ConversationTranscriptStore}=moduleAt("conversation/transcript/conversation-transcript-store");
  const transcript=new ConversationTranscriptStore(storage.dataRoot);
  const ledger=transcript.startSqliteOwner({legacyDataRoot:storage.dataRoot,assertPrimary:()=>app.hasSingleInstanceLock()});
  const messages=[{id:"sample",role:"user",content:"synthetic chat "+marker,at:17}];
  const id=seed?chats.createSession({mode:"chat",initialMessages:messages},owner).id:original.id;
  const project=path.join(root,"workspace-history");
  let workId;
  try{
    assert.deepEqual(chats.getSession(id)?.messages,messages);
    if(seed){
      await transcript.append(id,{id:"canonical",kind:"user",turnId:"canonical",revision:1,payload:{text:"synthetic canonical "+marker}});
      fs.mkdirSync(project);fs.writeFileSync(path.join(project,"sample.txt"),marker);
      workId=chats.createSession({mode:"work",identityId:"synthetic-identity"},owner).id;
      assert.ok(chats.setWorkspaceBinding(workId,{workspaceRoot:project,displayName:"synthetic",boundAt:17},{root:project,key:directoryKey(project)}));
      assert.ok(chats.getWorkspaceBinding(workId)?.workspaceRoot===project);
    }else{
      workId=original.workId;
      assert.ok(chats.getSession(workId));
      assert.equal(chats.getSessionForWorkspaceAccess(workId)?.workspaceBinding,undefined);
    }
    const canonical=(await transcript.read(id)).entries;
    assert.equal(canonical.length,1);
    assert.equal(canonical[0].id,"canonical");
    assert.equal(canonical[0].payload.text,"synthetic canonical "+marker);
  }finally{ledger.close();owner.dispose();}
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
  return { ref, id, workId };
}

async function main() {
  const { profile, bootstrap } = pathsBeforeReady();
  const migration=bootstrap?migrateBeforeReady():null;
  const reviewTarget=stage==="target"||stage==="restart"?moduleAt("base/identity/production-migration-bootstrap").prepareProductionMigration({appData:root,appVersion:"1.3.0",resourcesPath:path.join(root,"native-resources")}):null;
  await app.whenReady();
  checkpoint = "system-protection";
  const { hostCredentialProtection: vault } = moduleAt("platform/security/host-credential-vault");
  assert.ok(vault.isEncryptionAvailable());
  const protection = {
    seal: bytes => vault.encryptString(Buffer.from(bytes).toString("base64")),
    unseal: blob => Buffer.from(vault.decryptString(blob), "base64"),
  };
  let credentialReview;
  if(reviewTarget){
    checkpoint="actual-credential-review";
    moduleAt("platform/security/workspace-restart-credentials").createPackagedWorkspaceRestartCredentials({resourcesPath:path.join(root,"native-resources"),profile:{...profile,kind:"production",isolationRoot:undefined},assertPrimary:()=>app.hasSingleInstanceLock()});
    credentialReview=reviewTarget.reviewCredentials(moduleAt("platform/settings/credential-storage").reviewMigratedCredentialDocument);
    assert.equal(credentialReview.cleared,stage==="target"?1:0);
  }
  const evidence = migration ?? await verifyProfile(profile, protection);
  fs.writeFileSync(path.join(root, stage + ".json"), JSON.stringify({
    marker, stage, pid: process.pid, electron: process.versions.electron, ...evidence,credentialReview,
  }), { flag: "wx" });
}

main().then(() => app.exit(0)).catch(error => {
  const code = error?.code ?? error?.message;
  const safe=typeof code==="string"?code.match(/^[A-Z_0-9]+(?=:|$)/)?.[0]??"UNEXPECTED":"UNEXPECTED";
  fs.writeSync(2, "FF_TEST_FAILURE " + checkpoint + " " + safe + "\n");
  app.exit(1);
});
