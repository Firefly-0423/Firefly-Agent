import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateFireflyDataDirectory, type DataMigrationInput } from "./data-migration";
import { copyMemoryKeyBytes } from "../../memory/core/key-provider";
import { loadOrCreateMemoryKey } from "../../memory/core/protected-key";
import { acquireMemoryOpenLease } from "../../memory/core/windows-open-lock";
import { openMemoryRepository } from "../../memory/database/repository";

const fixtureParent = process.env.FIREFLY_DATA_MIGRATION_TEST_ROOT || os.tmpdir();
const roots: string[] = [];
afterEach(() => {
  const parent = fs.realpathSync.native(fixtureParent);
  for (const target of roots.splice(0)) {
    if (path.dirname(target) !== parent || !path.basename(target).startsWith("firefly-data-migration-")) throw Error("Unexpected temporary migration test directory");
    if (fs.existsSync(target) && fs.realpathSync.native(target) === target) fs.rmSync(target, { force: true, recursive: true });
  }
});

const mapPath = path.join("memory", "data", "stars.bin");
const memoryMarker = Buffer.from("SYNTHETIC_MEMORY_CONSTELLATION\u0000z");
function fixture(withLegacy = true) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(fixtureParent), "firefly-data-migration-"));
  roots.push(root);
  const old = path.join(root, "Firefly-1.2.0"), target = path.join(root, "Firefly-1.3");
  if (withLegacy) {
    fs.mkdirSync(path.join(old, "memory", "data"), { recursive: true });
    fs.mkdirSync(path.join(old, "empty-layout"));
    fs.writeFileSync(path.join(old, "app-settings.json"), '{"launchAtLogin":false}');
    fs.writeFileSync(path.join(old, "model-settings.json"), '{"schemaVersion":2,"modelProfiles":[]}');
    fs.writeFileSync(path.join(old, mapPath), memoryMarker);
  }
  const localKey = randomBytes(32);
  const protection = {
    seal(key: Buffer) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", localKey, iv);
      const locked = Buffer.concat([cipher.update(key), cipher.final()]);
      return Buffer.concat([iv, locked, cipher.getAuthTag()]);
    },
    unseal(wrapped: Buffer) {
      const cipher = createDecipheriv("aes-256-gcm", localKey, wrapped.subarray(0, 12));
      cipher.setAuthTag(wrapped.subarray(-16));
      return Buffer.concat([cipher.update(wrapped.subarray(12, -16)), cipher.final()]);
    },
  };
  const input: DataMigrationInput = {
    appData: root, appVersion: "1.3.0", platform: process.platform, protection,
    assertQuiescent: () => {},
    claimMigration: () => {},
  };
  return { root, old, target, input, protection };
}

function archivedFiles(f: ReturnType<typeof fixture>, archivePath: string): Map<string, Buffer> {
  const archive = fs.readFileSync(archivePath), wrappedLength = archive.readUInt32BE(8), endOfHeader = 12 + wrappedLength + 12;
  const archivedKey = f.protection.unseal(archive.subarray(12, 12 + wrappedLength));
  try {
    const decipher = createDecipheriv("aes-256-gcm", archivedKey, archive.subarray(endOfHeader - 12, endOfHeader));
    decipher.setAAD(archive.subarray(0, endOfHeader)); decipher.setAuthTag(archive.subarray(-16));
    const reopened = Buffer.concat([decipher.update(archive.subarray(endOfHeader, -16)), decipher.final()]);
    let offset = 0; const files = new Map<string, Buffer>();
    for (;;) {
      const length = reopened.readUInt32BE(offset); offset += 4;
      if (!length) break;
      const entry = JSON.parse(reopened.subarray(offset, offset + length).toString("utf8")); offset += length;
      if (!entry.directory) files.set(entry.path, reopened.subarray(offset, offset + entry.size));
      offset += entry.size;
    }
    expect(offset).toBe(reopened.length); return files;
  } finally { archivedKey.fill(0); }
}

describe("1.3 Firefly data-directory migration", () => {
  it.runIf(process.platform === "win32")("keeps retired extension bytes in the original and cold backup only; plugins still migrate", async () => {
    const f = fixture();
    const retired = ["Skills/personal/SKILL.md", "external-skills/incomplete.json", "SKILLS-enabled.json"];
    const plugin = "plugin-data/sample/local.txt";
    const bytes = Buffer.from([0xff, 0, 0x61, 0xe0]);
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    for (const file of [...retired, plugin]) {
      fs.mkdirSync(path.dirname(path.join(f.old, file)), { recursive: true });
      fs.writeFileSync(path.join(f.old, file), bytes);
    }
    const result = await migrateFireflyDataDirectory(f.input);
    if (result.status !== "migrated") throw Error("expected cold migration");
    const backup = archivedFiles(f, result.backup);
    for (const file of retired) {
      expect(sha(fs.readFileSync(path.join(f.old, file)))).toBe(sha(bytes));
      expect(sha(backup.get(file)!)).toBe(sha(bytes));
      expect(fs.existsSync(path.join(f.target, file.split("/")[0]!))).toBe(false);
    }
    expect(fs.readFileSync(path.join(f.target, plugin))).toEqual(bytes);
    // Re-opening a published profile must not remove any historical user files.
    fs.mkdirSync(path.join(f.target, "skills"));
    const inert = path.join(f.target, "skills", "personal.txt");
    fs.writeFileSync(inert, bytes);
    expect((await migrateFireflyDataDirectory(f.input)).status).toBe("current");
    expect(sha(fs.readFileSync(inert))).toBe(sha(bytes));
  });
  it.runIf(process.platform === "win32")("rejects a shared file before backup without changing either link", async () => {
    const f = fixture(), dir = path.join(f.old, "skills", "personal");
    fs.mkdirSync(dir, { recursive: true });
    const body = path.join(dir, "SKILL.md"), other = path.join(f.root, "outside.txt");
    const bytes = Buffer.from("local fixture");
    fs.writeFileSync(other, bytes);
    fs.linkSync(other, body);
    await expect(migrateFireflyDataDirectory(f.input)).rejects.toThrow("FIREFLY_MIGRATION_PATH_NOT_OWNED");
    expect(fs.existsSync(f.target)).toBe(false);
    expect(fs.readFileSync(other)).toEqual(bytes);
    expect(fs.readFileSync(body)).toEqual(bytes);
    expect(fs.statSync(body).nlink).toBe(2);
  });
  it("does not migrate or create any file for 1.2.x", async () => {
    const f = fixture();
    expect(await migrateFireflyDataDirectory({ ...f.input, appVersion: "1.2.9" })).toEqual({ status: "legacy-version" });
    expect(fs.readdirSync(f.root)).toEqual(["Firefly-1.2.0"]);
    expect(fs.readFileSync(path.join(f.old, mapPath))).toEqual(memoryMarker);
  });
  it("never reads or overwrites an existing unknown destination", async () => {
    const f = fixture();
    fs.mkdirSync(f.target);
    fs.writeFileSync(path.join(f.target, "unrelated-user-file.txt"), "old profile");
    await expect(migrateFireflyDataDirectory(f.input)).rejects.toThrow("FIREFLY_MIGRATION_DESTINATION_CONFLICT");
    expect(fs.readdirSync(f.target)).toEqual(["unrelated-user-file.txt"]);
    expect(fs.readFileSync(path.join(f.old, mapPath))).toEqual(memoryMarker);
    expect(fs.readdirSync(f.root).sort()).toEqual(["Firefly-1.2.0", "Firefly-1.3"]);
  });

  it("stops on shape-correct metadata with no host-authenticated ownership proof", async () => {
    const f = fixture();
    fs.mkdirSync(f.target);
    const metadata = path.join(f.target, "schema_version.json");
    const existing = JSON.stringify({ application: "Firefly", schema_version: 1, source: null, backup: null });
    fs.writeFileSync(metadata, existing);
    await expect(migrateFireflyDataDirectory(f.input)).rejects.toThrow("FIREFLY_MIGRATION_DESTINATION_CONFLICT");
    expect(fs.readFileSync(metadata, "utf8")).toBe(existing);
    expect(fs.readFileSync(path.join(f.old, mapPath))).toEqual(memoryMarker);
  });
  it.runIf(process.platform === "win32")("normal starts trust their published target; explicit recovery alone rejects a bad or absent backup", async () => {
    const f=fixture();
    const result=await migrateFireflyDataDirectory(f.input);
    if(result.status!=="migrated")throw Error("expected migration");
    const {verifiedMigrationBackup}=await import("./data-migration");
    expect(verifiedMigrationBackup(f.input)).toBe(result.backup);
    const archive=fs.readFileSync(result.backup);
    archive[archive.length-1]^=1;fs.writeFileSync(result.backup,archive);
    expect(await migrateFireflyDataDirectory(f.input)).toEqual({status:"current",target:f.target});
    expect(()=>verifiedMigrationBackup(f.input)).toThrow("FIREFLY_MIGRATION_BACKUP_INVALID");
    expect(fs.readFileSync(result.backup)).toEqual(archive);
    fs.unlinkSync(result.backup);
    expect(await migrateFireflyDataDirectory(f.input)).toEqual({status:"current",target:f.target});
    expect(()=>verifiedMigrationBackup(f.input)).toThrow("FIREFLY_MIGRATION_BACKUP_UNAVAILABLE");
    expect(fs.readFileSync(path.join(f.old,mapPath))).toEqual(memoryMarker);
    expect(fs.readFileSync(path.join(f.target,mapPath))).toEqual(memoryMarker);
  });

  it.runIf(process.platform === "win32")("does not recognize an authentic receipt copied from a different profile slot", async () => {
    const own = fixture(false), other = fixture(false);
    if ((await migrateFireflyDataDirectory(own.input)).status !== "fresh") throw Error("Expected a fresh profile");
    fs.mkdirSync(other.target);
    fs.copyFileSync(path.join(own.target, "schema_version.json"), path.join(other.target, "schema_version.json"));
    await expect(migrateFireflyDataDirectory({ ...other.input, protection: own.protection })).rejects.toThrow("FIREFLY_MIGRATION_DESTINATION_CONFLICT");
    expect(fs.readdirSync(other.target)).toEqual(["schema_version.json"]);
  });
  it("leaves the old tree untouched if cold access cannot be proven", async () => {
    const f = fixture();
    await expect(migrateFireflyDataDirectory({
      ...f.input, assertQuiescent: () => { throw Error("FIREFLY_MIGRATION_LEGACY_IN_USE"); },
    })).rejects.toThrow("FIREFLY_MIGRATION_LEGACY_IN_USE");
    expect(fs.readdirSync(f.root)).toEqual(["Firefly-1.2.0"]);
    expect(fs.readFileSync(path.join(f.old, mapPath))).toEqual(memoryMarker);
  });
  it("does not release a new data directory when host encryption is unavailable", async () => {
    const f = fixture();
    await expect(migrateFireflyDataDirectory({
      ...f.input, protection: { ...f.protection, seal: () => { throw Error("FIREFLY_MIGRATION_PROTECTION_UNAVAILABLE"); } },
    })).rejects.toThrow("FIREFLY_MIGRATION_PROTECTION_UNAVAILABLE");
    expect(fs.readdirSync(f.root)).toEqual(["Firefly-1.2.0"]);
    expect(fs.readFileSync(path.join(f.old, mapPath))).toEqual(memoryMarker);
  });
  it("refuses a platform without a verified non-replacing atomic publication", async () => {
    const f = fixture();
    await expect(migrateFireflyDataDirectory({ ...f.input, platform: "linux" })).rejects.toThrow("FIREFLY_MIGRATION_PLATFORM_UNVERIFIED");
    expect(fs.readdirSync(f.root)).toEqual(["Firefly-1.2.0"]);
  });
  it.runIf(process.platform === "win32")("publishes a verified cold backup before moving a byte-identical copy and is idempotent", async () => {
    const f = fixture();
    const result = await migrateFireflyDataDirectory(f.input);
    expect(result.status).toBe("migrated");
    if (result.status !== "migrated") throw Error("Expected a successful migration");
    const archive = fs.readFileSync(result.backup);
    expect(archive.subarray(0, 8).toString("ascii")).toBe("FFCB1\r\n\0");
    expect(archive.includes(memoryMarker)).toBe(false);
    expect(archive.includes(Buffer.from("app-settings.json"))).toBe(false);
    const wrappedLength = archive.readUInt32BE(8);
    const endOfHeader = 12 + wrappedLength + 12;
    const archivedKey = f.protection.unseal(archive.subarray(12, 12 + wrappedLength));
    try {
      const decipher = createDecipheriv("aes-256-gcm", archivedKey, archive.subarray(endOfHeader - 12, endOfHeader));
      decipher.setAAD(archive.subarray(0, endOfHeader));
      decipher.setAuthTag(archive.subarray(-16));
      const reopened = Buffer.concat([decipher.update(archive.subarray(endOfHeader, -16)), decipher.final()]);
      expect(reopened.includes(memoryMarker)).toBe(true);
      expect(reopened.includes(Buffer.from("app-settings.json"))).toBe(true);
    } finally { archivedKey.fill(0); }
    expect(fs.readFileSync(path.join(f.old, mapPath))).toEqual(memoryMarker);
    expect(fs.readFileSync(path.join(f.target, mapPath))).toEqual(memoryMarker);
    expect(fs.existsSync(path.join(f.target, "empty-layout"))).toBe(false);
    expect(fs.statSync(path.join(f.old, "empty-layout")).isDirectory()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(f.target, "schema_version.json"), "utf8"))).toMatchObject({ schema_version: 1, source: "Firefly-1.2.0" });
    expect(await migrateFireflyDataDirectory(f.input)).toEqual({ status: "current", target: f.target });
    expect(fs.readdirSync(f.root).filter((name) => name.endsWith(".ffbackup"))).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("reopens the migrated memory repository with the same protected key, auth file and known record", async () => {
    const f = fixture();
    const memoryRoots = (profile: string) => ({
      dataRoot: path.join(profile, "memory", "data"),
      indexRoot: path.join(profile, "memory", "index"),
      tempRoot: path.join(profile, "memory", "temp"),
    });
    const old = memoryRoots(f.old);
    const protection = {
      protect: async (data: Uint8Array) => f.protection.seal(Buffer.from(data)),
      unprotect: async (data: Uint8Array) => f.protection.unseal(Buffer.from(data)),
    };
    const payload = { title: "Synthetic memory star", text: "Only the expected fixture record may be returned" };
    const original = await loadOrCreateMemoryKey({ roots: old, protection });
    try {
      const key = copyMemoryKeyBytes(original);
      try {
        const repository = openMemoryRepository({ databasePath: path.join(old.dataRoot, "memory.sqlite"), key });
        try {
          expect(repository.writeBatch({ commandId: "test-migrate-1", scopeKey: "profile", records: [
            { table: "sources", id: "synthetic-star", revision: 1, payload },
          ] })).toEqual({ inserted: 1 });
        } finally { repository.close(); }
      } finally { key.fill(0); }
    } finally { await original.destroy(); }

    const originalBytes = ["memory.sqlite", "memory.sqlite.auth", "memory-key.protected"]
      .map((fileName) => [fileName, fs.readFileSync(path.join(old.dataRoot, fileName))] as const);
    const cold = await acquireMemoryOpenLease(old.dataRoot, path.join(f.root, "synthetic-open-lease"));
    try {
      expect((await migrateFireflyDataDirectory({ ...f.input, assertQuiescent: () => cold.assertHeld() })).status).toBe("migrated");
    } finally { await cold.release(); }

    const migrated = memoryRoots(f.target);
    for (const [fileName, content] of originalBytes) {
      expect(fs.readFileSync(path.join(old.dataRoot, fileName))).toEqual(content);
      expect(fs.readFileSync(path.join(migrated.dataRoot, fileName))).toEqual(content);
    }
    const restored = await loadOrCreateMemoryKey({
      roots: migrated, protection: { ...protection, protect: async () => { throw Error("Must not replace the existing memory key"); } },
    });
    try {
      const key = copyMemoryKeyBytes(restored);
      try {
        const repository = openMemoryRepository({ databasePath: path.join(migrated.dataRoot, "memory.sqlite"), key });
        try {
          expect(repository.readRows("sources", "profile")).toMatchObject([{ id: "synthetic-star", payload }]);
        } finally { repository.close(); }
      } finally { key.fill(0); }
    } finally { await restored.destroy(); }
  });

  it.runIf(process.platform === "win32")("can initialize a fresh 1.3 target without fabricating a backup", async () => {
    const f = fixture(false);
    expect(await migrateFireflyDataDirectory(f.input)).toEqual({ status: "fresh", target: f.target });
    expect(fs.readdirSync(f.root)).toEqual(["Firefly-1.3"]);
    expect(JSON.parse(fs.readFileSync(path.join(f.target, "app-settings.json"), "utf8"))).toEqual({ publicWebQueryEnabled: true });
    expect(JSON.parse(fs.readFileSync(path.join(f.target, "schema_version.json"), "utf8"))).toMatchObject({ schema_version: 1, source: null });
  });
  it.runIf(process.platform === "win32")("preserves an otherwise unknown same-name directory created before publication", async () => {
    const f = fixture();
    let beforePublish = false;
    await expect(migrateFireflyDataDirectory({
      ...f.input, assertQuiescent: (stage) => {
        if (stage !== "publish") return;
        beforePublish = true;
        fs.mkdirSync(f.target);
      },
    })).rejects.toThrow("FIREFLY_MIGRATION_DESTINATION_CONFLICT");
    expect(beforePublish).toBe(true);
    expect(fs.readdirSync(f.target)).toEqual([]);
    expect(fs.readFileSync(path.join(f.old, mapPath))).toEqual(memoryMarker);
  });
  it.runIf(process.platform === "win32")("does not normalize an unowned old source into a new profile", async () => {
    const f = fixture(false);
    fs.mkdirSync(f.old);
    fs.writeFileSync(path.join(f.old, "something-unknown.json"), "other application");
    await expect(migrateFireflyDataDirectory(f.input)).rejects.toThrow("FIREFLY_MIGRATION_SOURCE_UNKNOWN");
    expect(fs.readdirSync(f.root)).toEqual(["Firefly-1.2.0"]);
  });
});

describe("1.3 compatible business data only", () => {
  it.runIf(process.platform === "win32")("leaves 1.1 and 1.2 alone; copies only known business files into the independent 1.3 slot", async () => {
    const f=fixture();
    const historical=path.join(f.root,"Firefly");fs.mkdirSync(historical);fs.writeFileSync(path.join(historical,"old.txt"),"1.1 only");
    const included=["firefly-chats/index.json","firefly-tasks/index.json","firefly-runs/history.json","session-events/active/events.sqlite",
      "transcripts/sample/history.jsonl","prompts/soul.md","plugins/local.sample/1.0.0/main.mjs",
      "plugin-data/local.sample/document.txt","channels/history/messages.jsonl","channels/cache/avatar.png","avatar.png","user-profile.json"];
    const excluded=["Cache/entry","logs/firefly.log","Network/Cookies","Partitions/browser/Local Storage/data","memory/index/vec",
      "memory/temp/stage","workspace-restart.json","agent-permission.json","browser/tools-settings.json","scheduled-tasks-workspace-auto.json","unknown-profile-file"];
    for(const name of [...included,...excluded]){
      const file=path.join(f.old,name);
      fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,name);
    }
    const result=await migrateFireflyDataDirectory(f.input);
    expect(result.status).toBe("migrated");
    expect(result.target).toBe(f.target);
    for(const name of included)expect(fs.readFileSync(path.join(f.target,name),"utf8")).toBe(name);
    for(const name of excluded)expect(fs.existsSync(path.join(f.target,name))).toBe(false);
    for(const name of [...included,...excluded])expect(fs.readFileSync(path.join(f.old,name),"utf8")).toBe(name);
    expect(fs.readFileSync(path.join(historical,"old.txt"),"utf8")).toBe("1.1 only");
  });

  it.runIf(process.platform === "win32")("retains compatible settings and encrypted key material, but not desktop grants, old browser state or plaintext API secrets", async () => {
    const f=fixture();
    const oldKey="DPAPI"+String.fromCharCode(1,2,3,4);
    const key=Buffer.from(oldKey,"latin1").toString("base64");
    fs.writeFileSync(path.join(f.old,"Local State"),JSON.stringify({os_crypt:{encrypted_key:key},unrelatedBrowserPreference:"keep only in old"}));
    const protectedApiKey={$safeStorage:1,ciphertext:Buffer.from("v10synthetic").toString("base64")};
    const oldSettings={language:"zh-CN",desktopControlGrant:{mode:"foreground",expiresAt:86400000},computerUseEnabled:true,searchBochaKey:"legacy plaintext"};
    fs.writeFileSync(path.join(f.old,"app-settings.json"),JSON.stringify(oldSettings));
    const oldModel={modelProfiles:[{name:"legacy",apiKey:"plaintext"},{name:"protected",apiKey:protectedApiKey}]};
    fs.writeFileSync(path.join(f.old,"model-settings.json"),JSON.stringify(oldModel));
    const result=await migrateFireflyDataDirectory({...f.input,verifyCredentialKey:bytes=>bytes.equals(Buffer.from([1,2,3,4]))});
    expect(result.status).toBe("migrated");
    const read=(name:string)=>JSON.parse(fs.readFileSync(path.join(f.target,name),"utf8"));
    expect(read("Local State")).toEqual({os_crypt:{encrypted_key:key}});
    expect(read("app-settings.json")).toMatchObject({language:"zh-CN",computerUseEnabled:false,searchBochaKey:""});
    expect(read("app-settings.json")).not.toHaveProperty("desktopControlGrant");
    expect(read("model-settings.json").modelProfiles).toEqual([{name:"legacy",apiKey:""},{name:"protected",apiKey:protectedApiKey}]);
    expect(JSON.parse(fs.readFileSync(path.join(f.old,"app-settings.json"),"utf8"))).toEqual(oldSettings);
    expect(JSON.parse(fs.readFileSync(path.join(f.old,"model-settings.json"),"utf8"))).toEqual(oldModel);
  });

  it.runIf(process.platform === "win32")("preserves task and plugin history without carrying pending execution approval or auto-start into the new slot", async () => {
    const f=fixture();
    const pluginDir=path.join(f.old,"plugins","local.sample","1.0.0");
    fs.mkdirSync(pluginDir,{recursive:true});fs.writeFileSync(path.join(pluginDir,"main.mjs"),"// fixture");
    fs.writeFileSync(path.join(f.old,"plugin-state.json"),JSON.stringify({schemaVersion:1,plugins:{"local.sample":{
      version:"1.0.0",main:"main.mjs",installDir:pluginDir,enabled:true,grantedPermissions:["workspace.read"],confirmations:{"workspace.read":1},
      approvedStart:{contentSha256:"fixture"},manifest:{id:"local.sample"},revision:1}},pendingCleanups:{"old":{path:pluginDir}}}));
    fs.writeFileSync(path.join(f.old,"scheduled-tasks.json"),JSON.stringify({tasks:[{id:"old",enabled:true,title:"old",prompt:"history",pluginUserEnabled:true,approvalFingerprint:"old"}]}));
    const task=path.join(f.old,"firefly-tasks","sessions","old.json");fs.mkdirSync(path.dirname(task),{recursive:true});
    fs.writeFileSync(task,JSON.stringify({id:"old",status:"running",uncertainEffects:[{id:"effect",repeatAuthorization:{source:"user",grantedAt:1}}]}));
    const result=await migrateFireflyDataDirectory(f.input);
    expect(result.status).toBe("migrated");
    const read=(name:string)=>JSON.parse(fs.readFileSync(path.join(f.target,name),"utf8"));
    const plugin=read("plugin-state.json");
    expect(plugin).not.toHaveProperty("pendingCleanups");
    expect(plugin.plugins["local.sample"]).toMatchObject({installDir:path.join(f.target,"plugins","local.sample","1.0.0"),enabled:false,grantedPermissions:[],confirmations:{},reapprovalRequired:true});
    expect(plugin.plugins["local.sample"]).not.toHaveProperty("approvedStart");
    expect(read("scheduled-tasks.json").tasks[0]).toMatchObject({enabled:false,pluginUserEnabled:false,title:"old",prompt:"history"});
    expect(read("scheduled-tasks.json").tasks[0]).not.toHaveProperty("approvalFingerprint");
    expect(read("firefly-tasks/sessions/old.json")).toMatchObject({id:"old",status:"interrupted",uncertainEffects:[{id:"effect"}]});
    expect(read("firefly-tasks/sessions/old.json").uncertainEffects[0]).not.toHaveProperty("repeatAuthorization");
  });
});

describe("recoverable migration after interruption",()=>{
  it.runIf(process.platform==="win32")("a former wx marker cannot block a fresh actual migration claim and is never deleted",async ()=>{
    const f=fixture();
    const stale=path.join(f.root,".Firefly-1.3-migration.lock");
    fs.writeFileSync(stale,"old interruption marker");
    const claim=vi.fn();
    await expect(migrateFireflyDataDirectory({...f.input,claimMigration:claim})).resolves.toMatchObject({status:"migrated"});
    expect(claim).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(stale,"utf8")).toBe("old interruption marker");
    expect(fs.readFileSync(path.join(f.old,mapPath))).toEqual(memoryMarker);
  });
  it.runIf(process.platform==="win32")("rejects a competing migration claim before touching either profile",async ()=>{
    const f=fixture();
    await expect(migrateFireflyDataDirectory({...f.input,claimMigration:()=>{throw Error("FIREFLY_MIGRATION_BUSY");}})).rejects.toThrow("FIREFLY_MIGRATION_BUSY");
    expect(fs.existsSync(f.target)).toBe(false);
    expect(fs.readdirSync(f.root)).toEqual(["Firefly-1.2.0"]);
  });
});
describe("one-time credential validation of the exact migrated configuration",()=>{
  it.runIf(process.platform==="win32")("reviews only the signed migrated bytes, preserves the original and never reviews a changed document later",async ()=>{
    const f=fixture();
    const settings=path.join(f.old,"model-settings.json");
    const good={$safeStorage:1,ciphertext:"Z29vZA=="},bad={$safeStorage:1,ciphertext:"YmFk"};
    const model={schemaVersion:2,modelProfiles:[{id:"good",provider:"openai",apiKey:good},{id:"bad",provider:"openai",apiKey:bad}]};
    const original=JSON.stringify(model);fs.writeFileSync(settings,original);
    fs.writeFileSync(path.join(f.old,"Local State"),JSON.stringify({os_crypt:{encrypted_key:Buffer.from("DPAPIx").toString("base64")}}));
    const result=await migrateFireflyDataDirectory({...f.input,verifyCredentialKey:()=>true});
    if(result.status!=="migrated")throw Error("expected migration");
    const backup=fs.readFileSync(result.backup);
    const {finalizeMigratedCredentialReview}=await import("./data-migration");
    const approved=vi.fn((file:string,value:unknown)=>{
      if(file!=="model-settings.json")return {value,invalid:0};
      expect(value).toEqual(model);
      return {value:{...model,modelProfiles:[model.modelProfiles[0],{...model.modelProfiles[1],apiKey:""}]},invalid:1};
    });
    expect(finalizeMigratedCredentialReview({...f.input,review:approved}).cleared).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(f.target,"model-settings.json"),"utf8")).modelProfiles).toEqual([model.modelProfiles[0],{...model.modelProfiles[1],apiKey:""}]);
    expect(fs.readFileSync(settings,"utf8")).toBe(original);
    expect(fs.readFileSync(result.backup)).toEqual(backup);
    const later=vi.fn();
    expect(finalizeMigratedCredentialReview({...f.input,review:later})).toMatchObject({reviewed:0,cleared:0});
    expect(later).not.toHaveBeenCalled();
  });
  it.runIf(process.platform==="win32")("never rewrites a user-edited or restored different configuration merely because a review was pending",async ()=>{
    const f=fixture();
    await migrateFireflyDataDirectory(f.input);
    const file=path.join(f.target,"model-settings.json"),changed='{"schemaVersion":2,"modelProfiles":[{"id":"custom","provider":"openai","apiKey":{"$safeStorage":1,"ciphertext":"YmFk"}}]}';
    fs.writeFileSync(file,changed);
    const {finalizeMigratedCredentialReview}=await import("./data-migration");
    const review=vi.fn((file:string,value:unknown)=>({value,invalid:0}));
    expect(finalizeMigratedCredentialReview({...f.input,review}).skipped).toBe(1);
    expect(review.mock.calls.some(([file])=>file==="model-settings.json")).toBe(false);
    expect(fs.readFileSync(file,"utf8")).toBe(changed);
  });
  it.runIf(process.platform==="win32")("does not accept a forged migration credential-review digest",async ()=>{
    const f=fixture();
    await migrateFireflyDataDirectory(f.input);
    const file=path.join(f.target,"schema_version.json");
    const receipt=JSON.parse(fs.readFileSync(file,"utf8"));
    receipt.pendingCredentials=[{file:"model-settings.json",sha256:"0".repeat(64)}];
    fs.writeFileSync(file,JSON.stringify(receipt));
    await expect(migrateFireflyDataDirectory(f.input)).rejects.toThrow("FIREFLY_MIGRATION_DESTINATION_CONFLICT");
  });
});
