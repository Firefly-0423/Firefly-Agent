import fs, { type Stats } from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { FIREFLY_DATA_DIRECTORY, usesV13DataDirectory } from "./data-directory";

const targetName = "Firefly";
const schemaFile = "schema_version.json";
const schemaVersion = 1;
const archiveMagic = Buffer.from("FFCB1\r\n\0");
const backupName = /^\.Firefly-1\.3-cold-[0-9a-f-]{36}\.ffbackup$/;
const tagLength = 16;
const ivLength = 12;
const stem = ".Firefly-1.3-";

export interface DataMigrationInput {
  appData: string;
  appVersion: string;
  platform: NodeJS.Platform;
  protection: {
    seal(bytes: Buffer): Buffer;
    unseal(ciphertext: Buffer): Buffer;
  };
  /** The startup owner must prove the legacy application's writer exclusion is still held. */
  assertQuiescent(stage: "backup" | "publish"): void;
}
export type DataMigrationResult =
  | { status: "legacy-version" }
  | { status: "current" | "fresh"; target: string }
  | { status: "migrated"; target: string; backup: string };

type Entry = { relative: string; directory: boolean; size: number; identity: string };
type Schema = { application: "Firefly"; schema_version: number; source: typeof FIREFLY_DATA_DIRECTORY | null; backup: string | null; backupSha256: string | null };
type Receipt = Schema & { proof: string };

const fail = (code: string): never => { throw Error("FIREFLY_MIGRATION_" + code); };
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const samePath = (a: string, b: string): boolean => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

function present(file: string): Stats | undefined {
  try { return fs.lstatSync(file); } catch (error) { if (!missing(error)) throw error; return undefined; }
}
function checkPlain(file: string, stats: Stats): void {
  if (stats.isSymbolicLink() || (!stats.isDirectory() && (!stats.isFile() || stats.nlink !== 1))
    || !samePath(fs.realpathSync.native(file), file)) fail("PATH_NOT_OWNED");
}
function receiptPayload(target: string, schema: Schema): Buffer {
  const slot = process.platform === "win32" ? target.toLowerCase() : target;
  return Buffer.from(JSON.stringify(["Firefly-1.3-migration", slot, schema.application, schema.schema_version, schema.source, schema.backup, schema.backupSha256]));
}
function fileSha256(file: string): string {
  const descriptor = fs.openSync(file, "r");
  try {
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024);
    for (let count; (count = fs.readSync(descriptor, buffer)) > 0;) digest.update(buffer.subarray(0, count));
    return digest.digest("hex");
  } finally { fs.closeSync(descriptor); }
}
function destinationSchema(target: string, appData: string, protection: DataMigrationInput["protection"]): Schema | undefined {
  const stats = present(target);
  if (!stats) return undefined;
  if (!stats.isDirectory()) fail("DESTINATION_CONFLICT");
  try {
    checkPlain(target, stats);
    const metadata = path.join(target, schemaFile), stat = fs.lstatSync(metadata);
    checkPlain(metadata, stat);
    if (!stat.isFile() || stat.size > 4096) return fail("DESTINATION_CONFLICT");
    const schema = JSON.parse(fs.readFileSync(metadata, "utf8")) as Partial<Receipt> | null;
    if (!schema || schema.application !== "Firefly" || schema.schema_version !== schemaVersion
      || typeof schema.proof !== "string") return fail("DESTINATION_CONFLICT");
    const proof = Buffer.from(schema.proof, "base64");
    if (proof.length === 0 || proof.toString("base64") !== schema.proof) return fail("DESTINATION_CONFLICT");
    const known = schema as Receipt;
    const expected = receiptPayload(target, known);
    const actual = protection.unseal(proof);
    if (!Buffer.isBuffer(actual) || actual.length !== expected.length || !timingSafeEqual(actual, expected)) return fail("DESTINATION_CONFLICT");
    if (schema.source === null && schema.backup === null && schema.backupSha256 === null) return known;
    if (schema.source !== FIREFLY_DATA_DIRECTORY || typeof schema.backup !== "string" || !backupName.test(schema.backup)
      || typeof schema.backupSha256 !== "string" || !/^[0-9a-f]{64}$/.test(schema.backupSha256)) return fail("DESTINATION_CONFLICT");
    const backup = path.join(appData, schema.backup), archive = fs.lstatSync(backup);
    if (!archive.isFile() || archive.nlink !== 1 || archive.size <= archiveMagic.length) return fail("DESTINATION_CONFLICT");
    checkPlain(backup, archive);
    if (fileSha256(backup) !== schema.backupSha256) return fail("DESTINATION_CONFLICT");
    return known;
  } catch { return fail("DESTINATION_CONFLICT"); }
}
const fingerprint = (stat: Stats): string => [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
function inventory(source: string): Entry[] {
  const root = fs.lstatSync(source);
  if (!root.isDirectory()) return fail("SOURCE_UNKNOWN");
  checkPlain(source, root);
  const entries: Entry[] = [];
  function walk(directory: string): void {
    for (const leaf of fs.readdirSync(directory).sort()) {
      if (/[<>:"/\\|?*\u0000-\u001f]|[. ]$/.test(leaf) || leaf.toLowerCase() === schemaFile) fail("SOURCE_UNSAFE_ENTRY");
      const file = path.join(directory, leaf), stats = fs.lstatSync(file);
      checkPlain(file, stats);
      if (!Number.isSafeInteger(stats.size)) fail("SOURCE_UNSAFE_ENTRY");
      entries.push({ relative: path.relative(source, file), directory: stats.isDirectory(), size: stats.size, identity: fingerprint(stats) });
      if (stats.isDirectory()) walk(file);
    }
  }
  walk(source);
  const files = new Set(entries.filter((entry) => !entry.directory).map((entry) => entry.relative));
  // Do not infer ownership just from the directory name. An unsupported legacy layout is a stop, not permission to initialize.
  if (!files.has("app-settings.json") || !files.has("model-settings.json")) fail("SOURCE_UNKNOWN");
  return entries;
}
function readEntry(source: string, entry: Entry, consume: (bytes: Buffer) => void): string {
  const file = path.join(source, entry.relative);
  const before = fs.lstatSync(file);
  checkPlain(file, before);
  if (fingerprint(before) !== entry.identity) fail("SOURCE_CHANGED");
  const descriptor = fs.openSync(file, "r");
  try {
    if (fingerprint(fs.fstatSync(descriptor)) !== entry.identity) fail("SOURCE_CHANGED");
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024);
    let length = 0;
    for (let count; (count = fs.readSync(descriptor, buffer)) > 0;) {
      length += count;
      if (length > entry.size) fail("SOURCE_CHANGED");
      const chunk = buffer.subarray(0, count);
      digest.update(chunk);
      consume(chunk);
    }
    if (length !== entry.size || fingerprint(fs.fstatSync(descriptor)) !== entry.identity) fail("SOURCE_CHANGED");
    return digest.digest("hex");
  } finally { fs.closeSync(descriptor); }
}
function writeAll(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, null);
    if (written <= 0) fail("SHORT_WRITE");
    offset += written;
  }
}
const u32 = (n: number): Buffer => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(n); return bytes; };
function readExact(fd: number, size: number, position: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const length = fs.readSync(fd, bytes, offset, size - offset, position + offset);
    if (length <= 0) return fail("BACKUP_INVALID");
    offset += length;
  }
  return bytes;
}
function writeBackup(archive: string, source: string, entries: Entry[], protection: DataMigrationInput["protection"]): { digest: Buffer; files: Map<string, string> } {
  const key = randomBytes(32);
  let sealed: Buffer;
  try { sealed = protection.seal(key); } catch { key.fill(0); return fail("PROTECTION_UNAVAILABLE"); }
  if (!Buffer.isBuffer(sealed) || sealed.length < 16 || sealed.length > 64 * 1024 || sealed.includes(key)) {
    key.fill(0);
    return fail("PROTECTION_UNAVAILABLE");
  }
  const iv = randomBytes(ivLength);
  const header = Buffer.concat([archiveMagic, u32(sealed.length), sealed, iv]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  key.fill(0);
  cipher.setAAD(header);
  const digest = createHash("sha256"), files = new Map<string, string>();
  const descriptor = fs.openSync(archive, "wx", 0o600);
  try {
    writeAll(descriptor, header);
    const append = (bytes: Buffer): void => {
      digest.update(bytes);
      writeAll(descriptor, cipher.update(bytes));
    };
    for (const entry of entries) {
      const metadata = Buffer.from(JSON.stringify({ path: entry.relative.split(path.sep).join("/"), directory: entry.directory, size: entry.directory ? 0 : entry.size }));
      append(u32(metadata.length));
      append(metadata);
      if (!entry.directory) files.set(entry.relative, readEntry(source, entry, append));
    }
    append(u32(0));
    writeAll(descriptor, cipher.final());
    writeAll(descriptor, cipher.getAuthTag());
    fs.fsyncSync(descriptor);
    return { digest: digest.digest(), files };
  } finally { fs.closeSync(descriptor); }
}
function verifyBackup(file: string, expectedHash: Buffer, protection: DataMigrationInput["protection"]): string {
  const descriptor = fs.openSync(file, "r");
  try {
    const fileLength = fs.fstatSync(descriptor).size;
    const prefix = readExact(descriptor, archiveMagic.length + 4, 0);
    if (!prefix.subarray(0, archiveMagic.length).equals(archiveMagic)) fail("BACKUP_INVALID");
    const length = prefix.readUInt32BE(archiveMagic.length);
    const headerLength = prefix.length + length + ivLength;
    if (length < 16 || length > 64 * 1024 || fileLength < headerLength + tagLength + 4) fail("BACKUP_INVALID");
    const header = readExact(descriptor, headerLength, 0);
    const key = protection.unseal(header.subarray(prefix.length, prefix.length + length));
    if (!Buffer.isBuffer(key) || key.length !== 32) fail("BACKUP_INVALID");
    const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(-ivLength));
    key.fill(0);
    decipher.setAAD(header);
    const tag = readExact(descriptor, tagLength, fileLength - tagLength);
    decipher.setAuthTag(tag);
    const digest = createHash("sha256"), encryptedDigest = createHash("sha256").update(header);
    for (let offset = headerLength; offset < fileLength - tagLength;) {
      const size = Math.min(256 * 1024, fileLength - tagLength - offset);
      const chunk = readExact(descriptor, size, offset);
      encryptedDigest.update(chunk);
      digest.update(decipher.update(chunk));
      offset += size;
    }
    digest.update(decipher.final());
    if (!timingSafeEqual(digest.digest(), expectedHash)) fail("BACKUP_INVALID");
    return encryptedDigest.update(tag).digest("hex");
  } catch { return fail("BACKUP_INVALID"); } finally { fs.closeSync(descriptor); }
}
function materialize(source: string, staged: string, entries: Entry[], contents: Map<string, string>): void {
  for (const entry of entries) {
    const to = path.join(staged, entry.relative);
    if (entry.directory) { fs.mkdirSync(to, { mode: 0o700 }); continue; }
    const out = fs.openSync(to, "wx", 0o600);
    try {
      const digest = readEntry(source, entry, (chunk) => writeAll(out, chunk));
      if (digest !== contents.get(entry.relative)) fail("SOURCE_CHANGED");
      fs.fsyncSync(out);
    } finally { fs.closeSync(out); }
  }
}
function persistSchema(staged: string, target: string, schema: Schema, protection: DataMigrationInput["protection"]): void {
  let proof: Buffer;
  try {
    const expected = receiptPayload(target, schema);
    proof = protection.seal(expected);
    if (!Buffer.isBuffer(proof) || proof.length === 0 || proof.includes(expected)) return fail("PROTECTION_UNAVAILABLE");
    const verified = protection.unseal(proof);
    if (!Buffer.isBuffer(verified) || verified.length !== expected.length || !timingSafeEqual(verified, expected)) return fail("PROTECTION_UNAVAILABLE");
  } catch { return fail("PROTECTION_UNAVAILABLE"); }
  const record = Buffer.from(JSON.stringify({ ...schema, proof: proof.toString("base64") }) + "\n");
  if (record.length > 4096) return fail("PROTECTION_UNAVAILABLE");
  const fd = fs.openSync(path.join(staged, schemaFile), "wx", 0o600);
  try { writeAll(fd, record); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
function removeOwnedStage(appData: string, work: string): void {
  if (!samePath(path.dirname(work), appData) || !path.basename(work).startsWith(stem + "stage-")) fail("CLEANUP_UNSAFE");
  if (!samePath(fs.realpathSync.native(work), work)) fail("CLEANUP_UNSAFE");
  // Owned temporary directory only; no source/destination or other backup is ever removed.
  fs.rmSync(work, { recursive: true, force: false });
}

/** Filesystem transaction only. Not a startup hook; the 1.3 bootstrap must prove cold access first. */
export async function migrateFireflyDataDirectory(input: DataMigrationInput): Promise<DataMigrationResult> {
  if (!usesV13DataDirectory(input.appVersion)) return { status: "legacy-version" };
  if (!path.isAbsolute(input.appData)) return fail("ROOT_INVALID");
  const appData = fs.realpathSync.native(input.appData);
  if (!samePath(appData, path.resolve(input.appData)) || !fs.statSync(appData).isDirectory()) return fail("ROOT_INVALID");
  const target = path.join(appData, targetName);
  if (destinationSchema(target, appData, input.protection)) return { status: "current", target };
  // Node's POSIX rename can replace an empty directory. Do not call it without a native no-replace guarantee.
  if (input.platform !== "win32" || process.platform !== "win32") return fail("PLATFORM_UNVERIFIED");
  const source = path.join(appData, FIREFLY_DATA_DIRECTORY);
  const lockPath = path.join(appData, stem + "migration.lock");
  const lock = fs.openSync(lockPath, "wx", 0o600);
  const lockIdentity = fingerprint(fs.fstatSync(lock));
  let work: string | undefined;
  try {
    if (destinationSchema(target, appData, input.protection)) return { status: "current", target };
    let entries: Entry[] | undefined;
    if (present(source)) {
      input.assertQuiescent("backup");
      entries = inventory(source);
    }
    work = fs.mkdtempSync(path.join(appData, stem + "stage-"));
    const staged = path.join(work, "data");
    let backup: string | undefined;
    let backupSha256: string | null = null;
    if (entries) {
      const temporary = path.join(work, "backup.tmp");
      const proof = writeBackup(temporary, source, entries, input.protection);
      backupSha256 = verifyBackup(temporary, proof.digest, input.protection);
      backup = path.join(appData, stem + "cold-" + randomUUID() + ".ffbackup");
      fs.linkSync(temporary, backup); // Atomic exclusive backup publication. Never overwrite an existing file.
      fs.unlinkSync(temporary);
      fs.mkdirSync(staged, { mode: 0o700 });
      materialize(source, staged, entries, proof.files);
      input.assertQuiescent("publish");
      if (JSON.stringify(inventory(source)) !== JSON.stringify(entries)) fail("SOURCE_CHANGED");
    } else {
      if (present(source)) fail("SOURCE_CHANGED");
      fs.mkdirSync(staged, { mode: 0o700 });
    }
    persistSchema(staged, target, { application: "Firefly", schema_version: schemaVersion, source: backup ? FIREFLY_DATA_DIRECTORY : null,
      backup: backup ? path.basename(backup) : null, backupSha256 }, input.protection);
    if (present(target)) fail("DESTINATION_CONFLICT");
    // Win32 rename cannot replace an existing directory; target and stage are on the same volume.
    fs.renameSync(staged, target);
    return backup ? { status: "migrated", target, backup } : { status: "fresh", target };
  } finally {
    try { if (work !== undefined) removeOwnedStage(appData, work); }
    finally {
      fs.closeSync(lock);
      const actual = present(lockPath);
      if (actual && fingerprint(actual) === lockIdentity) fs.unlinkSync(lockPath);
    }
  }
}
