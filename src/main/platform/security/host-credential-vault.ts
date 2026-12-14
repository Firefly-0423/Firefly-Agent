import { randomUUID } from "node:crypto";
import * as electron from "electron";
import { AtomicJsonStore } from "../../base/storage/atomic-json-store";
import { getStorageContext } from "../../base/storage/storage-context";

export interface HostCredentialProtection {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

const secureLinuxBackends = new Set(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"]);
const refPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

type StoredCredential = { $safeStorage: 1; ciphertext: string };
type VaultDocument = { version: 1; values: Record<string, StoredCredential> };

function record(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input);
}

function isStoredCredential(value: unknown): value is StoredCredential {
  return record(value) && value.$safeStorage === 1 && typeof value.ciphertext === "string"
    && value.ciphertext.length > 0 && base64Pattern.test(value.ciphertext);
}

function validVault(value: unknown): boolean {
  return record(value) && value.version === 1 && record(value.values) && Object.entries(value.values)
    .every(([key, entry]) => refPattern.test(key) && isStoredCredential(entry));
}

/** Main-only system protection and owner-bound references. No environment export or SDK/IPC access. */
export class HostCredentialVault implements HostCredentialProtection {
  constructor(
    private readonly protection: HostCredentialProtection,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly file?: string,
  ) {}

  isEncryptionAvailable(): boolean {
    try {
      if (!this.protection.isEncryptionAvailable()) return false;
      if (this.platform !== "linux") return true;
      const backend = this.protection.getSelectedStorageBackend?.();
      return typeof backend === "string" && secureLinuxBackends.has(backend);
    } catch { return false; }
  }

  encryptString(value: string): Buffer {
    if (!this.isEncryptionAvailable()) throw Error("CREDENTIAL_STORAGE_UNAVAILABLE");
    try { return this.protection.encryptString(value); }
    catch { throw Error("CREDENTIAL_STORAGE_ENCRYPT_FAILED"); }
  }

  decryptString(value: Buffer): string {
    if (!this.isEncryptionAvailable()) throw Error("CREDENTIAL_STORAGE_UNREADABLE");
    try { return this.protection.decryptString(value); }
    catch { throw Error("CREDENTIAL_STORAGE_UNREADABLE"); }
  }

  seal(value: string): StoredCredential {
    return { $safeStorage: 1, ciphertext: this.encryptString(value).toString("base64") };
  }

  unseal(value: unknown): string {
    if (!isStoredCredential(value)) throw Error("CREDENTIAL_STORAGE_UNREADABLE");
    return this.decryptString(Buffer.from(value.ciphertext, "base64"));
  }

  private store() {
    if (!this.file) throw Error("HOST_VAULT_UNAVAILABLE");
    return new AtomicJsonStore<VaultDocument>(this.file, validVault);
  }

  put(owner: string, data: unknown): string {
    const encrypted = this.seal(JSON.stringify({ owner, data }));
    const store = this.store(), current = store.read({ version: 1, values: {} });
    const ref = randomUUID();
    store.write({ version: 1, values: { ...current.values, [ref]: encrypted } }, { backup: "next" });
    return ref;
  }

  get(owner: string, ref: string): unknown {
    if (!refPattern.test(ref)) throw Error("HOST_VAULT_REFERENCE_DENIED");
    const current = this.store().read({ version: 1, values: {} });
    const encrypted = current.values[ref];
    if (!encrypted) throw Error("HOST_VAULT_REFERENCE_DENIED");
    let value: unknown;
    try { value = JSON.parse(this.unseal(encrypted)); }
    catch { throw Error("CREDENTIAL_STORAGE_UNREADABLE"); }
    if (!record(value) || value.owner !== owner || !Object.hasOwn(value, "data")) throw Error("HOST_VAULT_REFERENCE_DENIED");
    return value.data;
  }

  remove(owner: string, ref: string): void {
    this.get(owner, ref);
    const store = this.store(), current = store.read({ version: 1, values: {} });
    delete current.values[ref];
    store.write(current, { backup: "next" });
  }
}

const defaultProtection: HostCredentialProtection = {
  isEncryptionAvailable: () => electron.safeStorage?.isEncryptionAvailable() === true,
  getSelectedStorageBackend: () => electron.safeStorage.getSelectedStorageBackend?.() ?? "",
  encryptString: value => electron.safeStorage.encryptString(value),
  decryptString: value => electron.safeStorage.decryptString(value),
};
export const hostCredentialProtection = new HostCredentialVault(defaultProtection);
export function getHostCredentialVault(): HostCredentialVault {
  return new HostCredentialVault(defaultProtection, process.platform, getStorageContext().files.credentialVault);
}
