import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hostCredentialProtection } from "../security/host-credential-vault";
import { logger, LogTag } from "../../base/logging/logger";
import type { MigratedCredentialDocument } from "../../base/identity/data-migration";
import { LOCAL_ENDPOINT_NO_AUTH } from "../../../shared/custom-endpoint-state";

export const MODEL_CREDENTIAL_FIELDS = new Set(["apiKey"]);
export const TTS_CREDENTIAL_FIELDS = new Set(["apiKey"]);
export const GENERAL_CREDENTIAL_FIELDS = new Set([
  "amapKey", "searchBochaKey", "searchTavilyKey", "searchMinimaxKey", "searchAnySearchKey",
  "emailSmtpUser", "emailSmtpPass", "asrMosslandKey", "ttsMosslandKey",
  "asrAliyunAppKey", "asrAliyunAccessKeyId", "asrAliyunAccessKeySecret",
]);

export function encryptionAvailable(): boolean { return hostCredentialProtection.isEncryptionAvailable(); }

function mapCredentials(value: unknown, fields: ReadonlySet<string>, map: (secret: unknown) => unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => mapCredentials(item, fields, map));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, fields.has(key) ? map(item) : mapCredentials(item, fields, map),
  ]));
}

/** Decode before normalization: an unavailable/corrupt encrypted value must never become an empty secret. */
export function decodeCredentials<T>(value: T, fields: ReadonlySet<string>): T {
  return mapCredentials(value, fields, (secret) => {
    if (!secret || typeof secret !== "object") return secret;
    return hostCredentialProtection.unseal(secret);
  }) as T;
}

/** Only the already-authenticated, initial 1.3 migration document may call this.
 * Keep successful ciphertext unchanged; use the existing host protection to
 * classify a single unreadable value without returning/logging its plaintext.
 * Ordinary decode/write still reject damaged documents. */
export function reviewMigratedCredentialDocument(file:MigratedCredentialDocument,value:unknown):{value:unknown;invalid:number} {
  if(!encryptionAvailable())throw Error("CREDENTIAL_STORAGE_UNAVAILABLE");
  const fields=file==="model-settings.json"?MODEL_CREDENTIAL_FIELDS:file==="tts-settings.json"?TTS_CREDENTIAL_FIELDS:
    file==="app-settings.json"?GENERAL_CREDENTIAL_FIELDS:new Set(["sharedSecret"]);
  let invalid=0;
  let result=mapCredentials(value,fields,secret=>{
    if(!secret||typeof secret!=="object")return secret;
    try{hostCredentialProtection.unseal(secret);return secret;}catch{invalid++;return "";}
  });
  if(file==="channels-settings.json"){
    result=mapCredentials(result,new Set(["appSecret","accessToken"]),secret=>{
      if(typeof secret!=="string"||!secret.startsWith("enc:"))return secret;
      try{hostCredentialProtection.decryptString(Buffer.from(secret.slice(4),"base64"));return secret;}catch{invalid++;return "";}
    });
  }
  if(invalid){
    // A system-wide protection failure is not evidence that individual old keys
    // are corrupt. Require a fresh synthetic roundtrip before clearing any field.
    try{
      const marker=randomUUID();
      if(hostCredentialProtection.unseal(hostCredentialProtection.seal(marker))!==marker)throw Error("roundtrip");
    }catch{throw Error("CREDENTIAL_STORAGE_UNAVAILABLE");}
  }
  return {value:result,invalid};
}
function needsProtection(secret: unknown, fields: ReadonlySet<string>): secret is string {
  return typeof secret === "string" && secret !== "" && !(fields === MODEL_CREDENTIAL_FIELDS && secret === LOCAL_ENDPOINT_NO_AUTH);
}

function encodeCredentials(value: unknown, fields: ReadonlySet<string>): unknown {
  return mapCredentials(value, fields, secret => needsProtection(secret, fields) ? hostCredentialProtection.seal(secret) : secret);
}

function atomicWrite(file: string, value: unknown): void {
  const contents = JSON.stringify(value, null, 2);
  const staging = `${file}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(staging, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(staging, file);
  } finally {
    try { fs.unlinkSync(staging); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn(LogTag.Runtime, "CREDENTIAL_STORAGE_TEMP_CLEANUP_FAILED");
      }
    }
  }
}

/** Never downgrade or overwrite a file whose existing credentials cannot be decrypted. */
export function writeCredentials(file: string, value: unknown, fields: ReadonlySet<string>, _options: { requireEncryption?: boolean } = {}): void {
  try { decodeCredentials(JSON.parse(fs.readFileSync(file, "utf8")), fields); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  atomicWrite(file, encodeCredentials(value, fields));
}

/** Best-effort migration preserves the original bytes on failure and keeps unknown legacy fields. */
export function migrateCredentials(file: string, original: string, decoded: unknown, fields: ReadonlySet<string>): void {
  let hasPlaintext = false;
  mapCredentials(JSON.parse(original), fields, (secret) => {
    if (needsProtection(secret, fields)) hasPlaintext = true;
    return secret;
  });
  if (!hasPlaintext) return;
  if (!encryptionAvailable()) {
    logger.warn(LogTag.Runtime, "CREDENTIAL_STORAGE_MIGRATION_PENDING: system protection unavailable; legacy file unchanged");
    return;
  }
  try {
    const encrypted = encodeCredentials(decoded, fields);
    // An async reader (WeChat) must not migrate an obsolete snapshot over a newer login.
    if (fs.readFileSync(file, "utf8") === original) atomicWrite(file, encrypted);
  } catch {
    logger.warn(LogTag.Runtime, "CREDENTIAL_STORAGE_MIGRATION_FAILED: original credentials retained; migration will retry on next load");
  }
}

/** Main-only legacy document owner. A failed migration does not rewrite unreadable data. */
export async function readCredentialDocument<T>(file: string, fields: ReadonlySet<string>): Promise<T> {
  const original = await fs.promises.readFile(file, "utf8");
  const decoded = decodeCredentials(JSON.parse(original), fields) as T;
  migrateCredentials(file, original, decoded, fields);
  return decoded;
}

/** Keep the renderer's existing field types and configured/not-configured checks. */
export function maskCredentials<T>(value: T, fields: ReadonlySet<string>): T {
  return mapCredentials(value, fields, (secret) => needsProtection(secret, fields) ? "********"
    : fields === MODEL_CREDENTIAL_FIELDS && secret === LOCAL_ENDPOINT_NO_AUTH ? "" : secret) as T;
}
