import { fileSha256, publishColdDirectory } from "../storage/cold-files";
import fs, { type Stats } from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { FIREFLY_DATA_DIRECTORY, FIREFLY_V13_DATA_DIRECTORY, usesV13DataDirectory } from "./data-directory";

const targetName = FIREFLY_V13_DATA_DIRECTORY;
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
  /** Verify only the DPAPI-wrapped Chromium data key. */
  verifyCredentialKey?(wrapped: Buffer): boolean;
  /** Cold source classification by the existing read-only market Skill verifier. */
  verifyLegacyMarketSkillIds?(source: string): readonly string[];
  /** Process-lifetime exclusive claim for this migration target; no persistent PID or timeout lock file. */
  claimMigration():void;
  /** The startup owner must prove the legacy application's writer exclusion is still held. */
  assertQuiescent(stage: "backup" | "publish"): void;
}
export type DataMigrationResult =
  | { status: "legacy-version" }
  | { status: "current" | "fresh"; target: string }
  | { status: "migrated"; target: string; backup: string };

type Entry = { relative: string; directory: boolean; size: number; identity: string };
const credentialDocuments=["app-settings.json","model-settings.json","tts-settings.json","channels-settings.json"] as const;
export type MigratedCredentialDocument=typeof credentialDocuments[number];
type PendingCredential={file:MigratedCredentialDocument;sha256:string};
function isCredentialDocument(value:unknown):value is MigratedCredentialDocument {
  return credentialDocuments.some(name=>name===value);
}
function validPending(value:unknown):value is PendingCredential[]{
  return Array.isArray(value)&&value.length<=credentialDocuments.length&&value.every(row=>
    row&&isCredentialDocument(row.file)&&typeof row.sha256==="string"&&/^[0-9a-f]{64}$/.test(row.sha256))&&new Set(value.map(row=>row.file)).size===value.length;
}
type Schema = { application: "Firefly"; schema_version: number; source: typeof FIREFLY_DATA_DIRECTORY | null; backup: string | null; backupSha256: string | null; pendingCredentials:PendingCredential[] };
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
  return Buffer.from(JSON.stringify(["Firefly-1.3-migration", slot, schema.application, schema.schema_version, schema.source, schema.backup, schema.backupSha256, schema.pendingCredentials]));
}
function destinationSchema(target: string, protection: DataMigrationInput["protection"]): Receipt | undefined {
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
      || typeof schema.proof !== "string"||!validPending(schema.pendingCredentials)) return fail("DESTINATION_CONFLICT");
    const proof = Buffer.from(schema.proof, "base64");
    if (proof.length === 0 || proof.toString("base64") !== schema.proof) return fail("DESTINATION_CONFLICT");
    const known = schema as Receipt;
    const expected = receiptPayload(target, known);
    const actual = protection.unseal(proof);
    if (!Buffer.isBuffer(actual) || actual.length !== expected.length || !timingSafeEqual(actual, expected)) return fail("DESTINATION_CONFLICT");
    if (schema.source === null && schema.backup === null && schema.backupSha256 === null&&schema.pendingCredentials.length===0) return known;
    if (schema.source !== FIREFLY_DATA_DIRECTORY || typeof schema.backup !== "string" || !backupName.test(schema.backup)
      || typeof schema.backupSha256 !== "string" || !/^[0-9a-f]{64}$/.test(schema.backupSha256)) return fail("DESTINATION_CONFLICT");
    // The authenticated publication receipt, not a removable cold backup, owns a normal live profile.
    // Explicit recovery separately checks the complete archive digest before reading it.
    return known;
  } catch { return fail("DESTINATION_CONFLICT"); }
}
// Known business data rather than a blind copy of the Chromium profile.
// Unknown paths remain intact in the old directory. Channel media cache may
// contain historical message content; unlike the browser cache, keep it.
const businessTrees = new Set(["firefly-chats","firefly-tasks","firefly-runs","session-events","transcripts","skills","external-skills","prompts","plugins","plugin-data","stickers","ui-fonts","rag-data"]);
const businessLeaves = new Set(["app-settings.json","model-settings.json","tts-settings.json","user-profile.json","avatar.png","sticker-settings.json","sticker-manifest.json","sidebar-layout.json","chat-window-state.json","worldbook-state.json","memory.json","entity-graph.json","chat-social-atoms.json","relationship-log.json","expenses.json","timeout-settings.json","token-usage.json","host-credential-vault.json","Local State","skills-enabled.json","plugin-state.json","mcp-servers.json","channels-settings.json","scheduled-tasks.json","scheduled-tasks-history.jsonl"]);
function businessPath(relative: string): boolean {
  const [root,child]=relative.split(path.sep);
  if(businessTrees.has(root))return true;
  if(root==="memory")return child===undefined||child==="data";
  if(root==="channels")return child===undefined||["history","cache","log.jsonl"].includes(child);
  return child===undefined&&businessLeaves.has(root);
}
/** Explicit recovery has a separate full-byte gate; never use absent or damaged backup. */
export function verifiedMigrationBackup(input:Pick<DataMigrationInput,"appData"|"protection">):string {
  const root=fs.realpathSync.native(input.appData);
  const schema=destinationSchema(path.join(root,targetName),input.protection);
  if(!schema?.backup||!schema.backupSha256)return fail("BACKUP_UNAVAILABLE");
  const file=path.join(root,schema.backup);
  try{
    const stat=present(file);
    if(!stat)return fail("BACKUP_UNAVAILABLE");
    checkPlain(file,stat);
    if(!stat.isFile()||stat.nlink!==1||stat.size<=archiveMagic.length||fileSha256(file)!==schema.backupSha256)return fail("BACKUP_INVALID");
    return file;
  }catch(error){
    if((error as Error).message==="FIREFLY_MIGRATION_BACKUP_UNAVAILABLE")throw error;
    return fail("BACKUP_INVALID");
  }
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
      const file = path.join(directory, leaf);
      if(!businessPath(path.relative(source,file)))continue;
      const stats=fs.lstatSync(file);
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
// Only these small authority-bearing configuration documents are transformed;
// long-term records and SQLite databases retain their original content bytes.
function plainRecord(value: unknown): value is Record<string,unknown> {
  return value!==null&&typeof value==="object"&&!Array.isArray(value);
}
function document(value:unknown):Record<string,unknown>{
  if(!plainRecord(value))return fail("SOURCE_INCOMPATIBLE");
  return value;
}
function selectedJson(source:string,entry:Entry,contents:Map<string,string>):unknown {
  if(entry.directory||entry.size>32*1024*1024)return fail("SOURCE_INCOMPATIBLE");
  const chunks:Buffer[]=[];
  if(readEntry(source,entry,chunk=>chunks.push(Buffer.from(chunk)))!==contents.get(entry.relative))return fail("SOURCE_CHANGED");
  try{return JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{return fail("SOURCE_INCOMPATIBLE");}
}
const credentials=new Set(["apiKey","amapKey","searchBochaKey","searchTavilyKey","searchMinimaxKey","searchAnySearchKey","emailSmtpUser","emailSmtpPass","asrMosslandKey","ttsMosslandKey","asrAliyunAppKey","asrAliyunAccessKeyId","asrAliyunAccessKeySecret","sharedSecret"]);
function preserveProtected(value:unknown,keyAvailable:boolean):unknown {
  if(Array.isArray(value))return value.map(item=>preserveProtected(item,keyAvailable));
  if(!plainRecord(value))return value;
  return Object.fromEntries(Object.entries(value).map(([name,item])=>[
    name,credentials.has(name)?(keyAvailable&&plainRecord(item)&&item.$safeStorage===1&&typeof item.ciphertext==="string"?item:""):preserveProtected(item,keyAvailable)
  ]));
}
function withoutPriorEffectApprovals(value:unknown):void {
  if(!Array.isArray(value))return;
  for(const effect of value)if(plainRecord(effect))delete effect.repeatAuthorization;
}
function sanitizeBusiness(relative:string,value:unknown,keyAvailable:boolean,source:string,target:string):unknown {
  if(relative==="app-settings.json"||relative==="model-settings.json"||relative==="tts-settings.json"){
    const next=document(preserveProtected(value,keyAvailable));
    if(relative==="app-settings.json"){delete next.desktopControlGrant;next.computerUseEnabled=false;}
    return next;
  }
  if(relative==="scheduled-tasks.json"){
    const next=document(value);
    if(!Array.isArray(next.tasks))return fail("SOURCE_INCOMPATIBLE");
    for(const row of next.tasks){const task=document(row);task.enabled=false;task.pluginUserEnabled=false;delete task.approvalFingerprint;delete task.executionGeneration;}
    return next;
  }
  if(relative==="plugin-state.json"){
    const next=document(value),plugins=document(next.plugins);
    delete next.pendingCleanups;
    for(const [id,raw] of Object.entries(plugins)){
      const row=document(raw);
      if(typeof row.version!=="string"||!row.version||id.includes("/")||id.includes("\\")||id==="."||id===".."||row.version.includes("/")||row.version.includes("\\")||row.version==="."||row.version==="..")return fail("SOURCE_INCOMPATIBLE");
      const oldDefault=path.join(source,"plugins",id,row.version);
      // Outside-install folders are retained only in the old profile, never rebound to an arbitrary location.
      if(row.installDir!==undefined&&(typeof row.installDir!=="string"||!samePath(path.resolve(row.installDir),oldDefault))){delete plugins[id];continue;}
      row.installDir=path.join(target,"plugins",id,row.version);
      row.enabled=false;row.grantedPermissions=[];row.confirmations={};row.reapprovalRequired=true;delete row.approvedStart;
    }
    return next;
  }
  if(relative==="mcp-servers.json"){
    if(!Array.isArray(value))return fail("SOURCE_INCOMPATIBLE");
    return value.flatMap(raw=>{
      const row=document(raw);
      // Preserve readable endpoint settings without initiating any connection or retaining OAuth authority.
      if(row.quarantined||row.env!==undefined||row.args!==undefined&&(!Array.isArray(row.args)||row.args.some(arg=>typeof arg!=="string"||/^(?:--?|\/)(?:api[-_]?key|access[-_]?token|token|secret|authorization|password|cookie)(?:$|[=:])/i.test(arg))))return [];
      if(typeof row.url==="string"){try{const url=new URL(row.url);if(url.username||url.password||url.search||url.hash)return [];}catch{return [];}}
      if(Object.keys(row).some(key=>/^(?:headers|authorization|access[-_]?token|api[-_]?key|token|password|cookie|secret)$/i.test(key)))return [];
      row.enabled=false;delete row.oauthVaultRef;delete row.pendingOAuth;if(!keyAvailable)delete row.vaultRef;
      return [row];
    });
  }
  if(relative==="channels-settings.json"){
    const next=document(preserveProtected(value,keyAvailable));
    for(const channel of ["qq","qqbot","wechat","feishu"]){
      if(!plainRecord(next[channel]))continue;
      const row=document(next[channel]);
      row.enabled=false;row.allowAnyPrivate=false;delete row.pairingPending;
      for(const name of ["appSecret","accessToken"])if(typeof row[name]!=="string"||!keyAvailable||!(row[name] as string).startsWith("enc:"))row[name]="";
    }
    next.inboundPort=0;
    return next;
  }
  const next=document(value);
  if(next.status==="running")next.status="interrupted";
  withoutPriorEffectApprovals(next.uncertainEffects);
  if(plainRecord(next.state))withoutPriorEffectApprovals(next.state.uncertainEffects);
  if(Array.isArray(next.toolCalls))for(const call of next.toolCalls)if(plainRecord(call))delete call.confirmedEffectId;
  return next;
}
function transformedFile(relative:string):boolean {
  return ["app-settings.json","model-settings.json","tts-settings.json","plugin-state.json","mcp-servers.json","channels-settings.json","scheduled-tasks.json"].includes(relative)||
    /^(?:firefly-tasks|firefly-runs)[\\/]sessions[\\/][^\\/]+\.json$/.test(relative);
}
function materialize(source:string,staged:string,target:string,entries:Entry[],contents:Map<string,string>,verifyCredentialKey:DataMigrationInput["verifyCredentialKey"],verifyLegacyMarketSkillIds:DataMigrationInput["verifyLegacyMarketSkillIds"]):PendingCredential[] {
  // The full source and backup have already been verified and published. Only
  // complete, source-owned market installations can be omitted from the new slot.
  let marketIds: ReadonlySet<string>;
  try { marketIds = new Set(verifyLegacyMarketSkillIds?.(source) ?? []); }
  catch { return fail("SOURCE_INCOMPATIBLE"); }
  if(!verifyLegacyMarketSkillIds&&fs.readdirSync(source).some(name=>["skills","external-skills"].includes(name.toLowerCase())&&name!==name.toLowerCase()))fail("SOURCE_INCOMPATIBLE");
  function marketEntry(entry: Entry): boolean {
    const [root, id, child] = entry.relative.split(path.sep);
    if (root === "skills" && id && marketIds.has(id)) return true;
    if (root === "external-skills" && id && !child && !entry.directory) {
      const marketId = id.endsWith(".json.bak") ? id.slice(0, -9) : id.endsWith(".json") ? id.slice(0, -5) : "";
      if (marketIds.has(marketId)) return true;
    }
    // No classifier, a partial/unknown group, or an unrecognized market marker
    // must not be published as an ordinary custom Skill or unusable market state.
    if ((root === "external-skills" && (id || !entry.directory)) ||
        (root === "skills" && id && (id.toLowerCase().startsWith("external-") || child?.toLowerCase() === ".external-skill-owner.json"))) return fail("SOURCE_INCOMPATIBLE");
    return false;
  }
  const pending:PendingCredential[]=[];
  let chromeKey:string|undefined;
  const local=entries.find(entry=>entry.relative==="Local State");
  if(local){
    const state=document(selectedJson(source,local,contents));
    const sealed=plainRecord(state.os_crypt)?state.os_crypt.encrypted_key:undefined;
    if(typeof sealed==="string"&&sealed.length<=65536){
      const bytes=Buffer.from(sealed,"base64");
      if(bytes.toString("base64")===sealed&&bytes.subarray(0,5).toString("ascii")==="DPAPI"&&verifyCredentialKey?.(bytes.subarray(5))===true)chromeKey=sealed;
    }
  }
  // A protected SMH database cannot be recovered from a missing Chromium key.
  // Stop rather than presenting a fresh empty memory as a migrated profile.
  if(verifyCredentialKey&&!chromeKey&&entries.some(entry=>entry.relative===path.join("memory","data","memory-key.protected")))fail("LEGACY_MEMORY_KEY_UNAVAILABLE");
  for(const entry of entries){
    if(marketEntry(entry)){
      if(!entry.directory&&readEntry(source,entry,()=>{})!==contents.get(entry.relative))fail("SOURCE_CHANGED");
      continue;
    }
    const to=path.join(staged,entry.relative);
    if(entry.directory){fs.mkdirSync(to,{mode:0o700});continue;}
    if(entry.relative==="Local State"){
      if(chromeKey)fs.writeFileSync(to,JSON.stringify({os_crypt:{encrypted_key:chromeKey}}),{flag:"wx",mode:0o600,flush:true});
      continue;
    }
    if(entry.relative==="host-credential-vault.json"&&verifyCredentialKey&&!chromeKey)continue;
    if(transformedFile(entry.relative)){
      const value=sanitizeBusiness(entry.relative,selectedJson(source,entry,contents),chromeKey!==undefined,source,target);
      const bytes=Buffer.from(JSON.stringify(value));
      fs.writeFileSync(to,bytes,{flag:"wx",mode:0o600,flush:true});
      if(isCredentialDocument(entry.relative))pending.push({file:entry.relative,sha256:createHash("sha256").update(bytes).digest("hex")});
      continue;
    }
    const out=fs.openSync(to,"wx",0o600);
    try{
      const digest=readEntry(source,entry,chunk=>writeAll(out,chunk));
      if(digest!==contents.get(entry.relative))fail("SOURCE_CHANGED");
      fs.fsyncSync(out);
    }finally{fs.closeSync(out);}
  }
  return pending;
}
function encodeSchema(target:string,schema:Schema,protection:DataMigrationInput["protection"]):Buffer {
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
  return record;
}
function persistSchema(staged:string,target:string,schema:Schema,protection:DataMigrationInput["protection"]):void{
  const record=encodeSchema(target,schema,protection);
  const fd = fs.openSync(path.join(staged, schemaFile), "wx", 0o600);
  try { writeAll(fd, record); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
const reviewLimit=32*1024*1024;
const reviewHash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
function readReviewFile(root:string,name:string,limit:number):Buffer|undefined {
  const file=path.join(root,name),stat=present(file);
  if(!stat)return undefined;
  checkPlain(file,stat);
  if(!stat.isFile()||stat.size>limit)return undefined;
  const chunks:Buffer[]=[];
  readEntry(root,{relative:name,directory:false,size:stat.size,identity:fingerprint(stat)},chunk=>chunks.push(Buffer.from(chunk)));
  return Buffer.concat(chunks);
}
/** Only replace a known file whose published bytes still match. No other profile or blanket backup. */
function replaceReviewedFile(root:string,name:string,expected:Buffer,bytes:Buffer,checkRoot:()=>void):void {
  const file=path.join(root,name),temporary=file+"."+randomUUID()+".tmp";
  checkRoot();
  if(!readReviewFile(root,name,reviewLimit)?.equals(expected))fail("SOURCE_CHANGED");
  const fd=fs.openSync(temporary,"wx",0o600);
  const identity=(stat:Stats)=>stat.isFile()&&stat.nlink===1&&stat.ino?[stat.dev,stat.ino].join(":"):undefined;
  let owned:string|undefined;
  try{
    try{owned=identity(fs.fstatSync(fd));if(!owned)fail("PATH_NOT_OWNED");writeAll(fd,bytes);fs.fsyncSync(fd);}
    finally{fs.closeSync(fd);}
    checkRoot();
    if(identity(fs.lstatSync(temporary))!==owned||!readReviewFile(root,name,reviewLimit)?.equals(expected))fail("SOURCE_CHANGED");
    fs.renameSync(temporary,file);
  }finally{
    try{checkRoot();const now=present(temporary);if(now&&owned&&identity(now)===owned)fs.unlinkSync(temporary);}catch{/* do not clean an unproved identity */}
  }
}
/** Main-only, after the actual new profile owns its Global handle and safeStorage is ready.
 * A signed list refers only to initial migrated file bytes, not later user edits.
 * Interrupted review retries untouched files; successfully rewritten files no longer match. */
export function finalizeMigratedCredentialReview(input:Pick<DataMigrationInput,"appData"|"protection">&{
  review(file:MigratedCredentialDocument,value:unknown):{value:unknown;invalid:number};
}):{reviewed:number;cleared:number;skipped:number}{
  const root=path.join(fs.realpathSync.native(input.appData),targetName);
  const receipt=destinationSchema(root,input.protection);
  if(!receipt)return fail("DESTINATION_CONFLICT");
  let reviewed=0,cleared=0,skipped=0;
  if(!receipt.pendingCredentials.length)return {reviewed,cleared,skipped};
  const initial=fs.lstatSync(root);
  const checkRoot=()=>{const stat=fs.lstatSync(root);checkPlain(root,stat);if(!stat.isDirectory()||stat.dev!==initial.dev||stat.ino!==initial.ino)fail("SOURCE_CHANGED");};
  const originalReceipt=readReviewFile(root,schemaFile,4096);
  if(!originalReceipt||JSON.stringify(JSON.parse(originalReceipt.toString("utf8")))!==JSON.stringify(receipt))return fail("SOURCE_CHANGED");
  for(const item of receipt.pendingCredentials){
    checkRoot();
    const original=readReviewFile(root,item.file,reviewLimit);
    if(!original||reviewHash(original)!==item.sha256){skipped++;continue;}
    const result=input.review(item.file,JSON.parse(original.toString("utf8")));
    if(!Number.isSafeInteger(result.invalid)||result.invalid<0)fail("SOURCE_INCOMPATIBLE");
    reviewed++;
    if(result.invalid){
      const updated=Buffer.from(JSON.stringify(result.value));
      if(updated.length>reviewLimit)fail("SOURCE_INCOMPATIBLE");
      replaceReviewedFile(root,item.file,original,updated,checkRoot);
      cleared+=result.invalid;
    }
  }
  const {proof:_,...schema}=receipt;
  replaceReviewedFile(root,schemaFile,originalReceipt,encodeSchema(root,{...schema,pendingCredentials:[]},input.protection),checkRoot);
  return {reviewed,cleared,skipped};
}
function removeOwnedStage(appData: string, work: string): void {
  if (!samePath(path.dirname(work), appData) || !path.basename(work).startsWith(stem + "stage-")) fail("CLEANUP_UNSAFE");
  if (!samePath(fs.realpathSync.native(work), work)) fail("CLEANUP_UNSAFE");
  // Owned temporary directory only; no source/destination or other backup is ever removed.
  fs.rmSync(work, { recursive: true, force: false });
}

/** Synchronous filesystem transaction; the 1.3 pre-ready bootstrap proves cold access. */
export function migrateFireflyDataDirectorySync(input: DataMigrationInput): DataMigrationResult {
  if (!usesV13DataDirectory(input.appVersion)) return { status: "legacy-version" };
  if (!path.isAbsolute(input.appData)) return fail("ROOT_INVALID");
  const appData = fs.realpathSync.native(input.appData);
  if (!samePath(appData, path.resolve(input.appData)) || !fs.statSync(appData).isDirectory()) return fail("ROOT_INVALID");
  const target = path.join(appData, targetName);
  if (destinationSchema(target, input.protection)) return { status: "current", target };
  // Node's POSIX rename can replace an empty directory. Do not call it without a native no-replace guarantee.
  if (input.platform !== "win32" || process.platform !== "win32") return fail("PLATFORM_UNVERIFIED");
  const source = path.join(appData, FIREFLY_DATA_DIRECTORY);
  input.claimMigration(); // OS handle is reclaimed at actual process exit; old wx markers are never deleted or trusted.
  let work: string | undefined;
  try {
    if (destinationSchema(target, input.protection)) return { status: "current", target };
    let entries: Entry[] | undefined;
    if (present(source)) {
      input.assertQuiescent("backup");
      entries = inventory(source);
    }
    work = fs.mkdtempSync(path.join(appData, stem + "stage-"));
    const staged = path.join(work, "data");
    let backup: string | undefined;
    let backupSha256: string | null = null;
    let pendingCredentials:PendingCredential[]=[];
    if (entries) {
      const temporary = path.join(work, "backup.tmp");
      const proof = writeBackup(temporary, source, entries, input.protection);
      backupSha256 = verifyBackup(temporary, proof.digest, input.protection);
      backup = path.join(appData, stem + "cold-" + randomUUID() + ".ffbackup");
      fs.linkSync(temporary, backup); // Atomic exclusive backup publication. Never overwrite an existing file.
      fs.unlinkSync(temporary);
      fs.mkdirSync(staged, { mode: 0o700 });
      pendingCredentials=materialize(source, staged, target, entries, proof.files, input.verifyCredentialKey, input.verifyLegacyMarketSkillIds);
      input.assertQuiescent("publish");
      if (JSON.stringify(inventory(source)) !== JSON.stringify(entries)) fail("SOURCE_CHANGED");
    } else {
      if (present(source)) fail("SOURCE_CHANGED");
      fs.mkdirSync(staged, { mode: 0o700 });
    }
    if (!entries) fs.writeFileSync(path.join(staged, "app-settings.json"), JSON.stringify({ publicWebQueryEnabled: true }), { flag: "wx", mode: 0o600 });
    persistSchema(staged, target, { application: "Firefly", schema_version: schemaVersion, source: backup ? FIREFLY_DATA_DIRECTORY : null,
      backup: backup ? path.basename(backup) : null, backupSha256,pendingCredentials }, input.protection);
    if (present(target)) fail("DESTINATION_CONFLICT");
    // Win32 rename cannot replace an existing directory; target and stage are on the same volume.
    publishColdDirectory(staged, target);
    return backup ? { status: "migrated", target, backup } : { status: "fresh", target };
  } finally {
    if (work !== undefined) removeOwnedStage(appData, work);
  }
}

export async function migrateFireflyDataDirectory(input:DataMigrationInput):Promise<DataMigrationResult>{return migrateFireflyDataDirectorySync(input);}
