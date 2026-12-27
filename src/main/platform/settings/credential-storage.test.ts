import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ available: true, backend: vi.fn(), encrypt: vi.fn(), decrypt: vi.fn(), warn: vi.fn() }));
vi.mock("electron", () => ({ safeStorage: {
  isEncryptionAvailable: () => state.available,
  getSelectedStorageBackend: state.backend,
  encryptString: state.encrypt,
  decryptString: state.decrypt,
} }));
vi.mock("../../base/logging/logger", () => ({ logger: { warn: state.warn }, LogTag: { Runtime: "runtime" } }));
import { decodeCredentials, maskCredentials, migrateCredentials, MODEL_CREDENTIAL_FIELDS, writeCredentials } from "./credential-storage";
import { LOCAL_ENDPOINT_NO_AUTH } from "../../../shared/custom-endpoint-state";

let directory: string;
let file: string;
const fields = new Set(["apiKey"]);
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-credentials-"));
  file = path.join(directory, "settings.json");
  state.available = true;
  state.backend.mockReset().mockReturnValue("gnome_libsecret");
  state.encrypt.mockReset().mockImplementation((text: string) => Buffer.from(`encrypted:${text}`));
  state.decrypt.mockReset().mockImplementation((bytes: Buffer) => {
    if (!bytes.toString().startsWith("encrypted:")) throw new Error("decrypt failed");
    return bytes.toString().slice(10);
  });
  state.warn.mockClear();
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });

it("encrypts every copy of a secret, preserves metadata and round trips", () => {
  const plain = { apiKey: "top", perProvider: { test: { apiKey: "provider" } }, modelProfiles: [{ apiKey: "profile" }], other: 42 };
  writeCredentials(file, plain, fields);
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(disk.apiKey).toMatchObject({ $safeStorage: 1, ciphertext: expect.any(String) });
  expect(disk.perProvider.test.apiKey).not.toBe("provider");
  expect(disk.modelProfiles[0].apiKey).not.toBe("profile");
  expect(decodeCredentials(disk, fields)).toEqual(plain);
  expect(fs.readdirSync(directory)).toEqual(["settings.json"]);
});

it("migrates legacy JSON without normalizing away unknown settings", () => {
  const original = JSON.stringify({ apiKey: "legacy", retired: { keep: true } });
  fs.writeFileSync(file, original);
  migrateCredentials(file, original, JSON.parse(original), fields);
  expect(decodeCredentials(JSON.parse(fs.readFileSync(file, "utf8")), fields)).toEqual(JSON.parse(original));
  expect(JSON.parse(fs.readFileSync(file, "utf8")).apiKey).not.toBe("legacy");
});

it("refuses new plaintext when system encryption is unavailable and retries migration without replacing legacy bytes", () => {
  state.available = false;
  expect(() => writeCredentials(file, { apiKey: "fixture-replacement" }, fields)).toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
  expect(fs.existsSync(file)).toBe(false);
  const original = '{"apiKey":"fixture-legacy"}';
  fs.writeFileSync(file, original);
  migrateCredentials(file, original, JSON.parse(original), fields);
  expect(fs.readFileSync(file,"utf8")).toBe(original);
  expect(state.warn).toHaveBeenCalledWith("runtime", expect.stringContaining("CREDENTIAL_STORAGE_MIGRATION_PENDING"));
  state.available = true;
  migrateCredentials(file, original, JSON.parse(original), fields);
  expect(JSON.parse(fs.readFileSync(file, "utf8")).apiKey).not.toBe("fixture-legacy");
});

it.each(["unavailable", "decrypt", "encrypt", "write", "rename"])("preserves an existing encrypted file on %s failure", (failure) => {
  writeCredentials(file, { apiKey: "original" }, fields);
  const original = fs.readFileSync(file, "utf8");
  if (failure === "unavailable") state.available = false;
  if (failure === "decrypt") state.decrypt.mockImplementation(() => { throw new Error("private error"); });
  if (failure === "encrypt") state.encrypt.mockImplementation(() => { throw new Error("private error"); });
  if (failure === "write") vi.spyOn(fs, "writeFileSync").mockImplementation(() => { throw new Error("write failed"); });
  if (failure === "rename") vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("rename failed"); });
  expect(() => writeCredentials(file, { apiKey: "replacement" }, fields)).toThrow();
  expect(fs.readFileSync(file, "utf8")).toBe(original);
  expect(fs.readdirSync(directory)).toEqual(["settings.json"]);
  expect(JSON.stringify(state.warn.mock.calls)).not.toContain("private error");
});

it.each(["encrypt", "rename"])("keeps legacy data usable after migration %s failure", (failure) => {
  const original = '{"apiKey":"legacy"}';
  fs.writeFileSync(file, original);
  if (failure === "encrypt") state.encrypt.mockImplementation(() => { throw new Error("private error"); });
  else vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("rename failed"); });
  expect(() => migrateCredentials(file, original, JSON.parse(original), fields)).not.toThrow();
  expect(fs.readFileSync(file, "utf8")).toBe(original);
  expect(fs.readdirSync(directory)).toEqual(["settings.json"]);
  expect(state.warn).toHaveBeenCalled();
});

it("refuses malformed encrypted values and never replaces a concurrently updated legacy file", () => {
  expect(() => decodeCredentials({ apiKey: { $safeStorage: 9, ciphertext: "bad" } }, fields)).toThrow();
  expect(() => decodeCredentials({ apiKey: { $safeStorage: 1, ciphertext: "%%%" } }, fields)).toThrow();
  const old = '{"apiKey":"old"}', current = '{"apiKey":"current"}';
  fs.writeFileSync(file, current);
  migrateCredentials(file, old, JSON.parse(old), fields);
  expect(fs.readFileSync(file, "utf8")).toBe(current);
});

it("never creates or replaces a credential document in strict mode when encryption is unavailable", () => {
  state.available = false;
  expect(() => writeCredentials(file, { apiKey: "fixture" }, fields, { requireEncryption: true })).toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
  expect(fs.existsSync(file)).toBe(false);
  const original = '{"apiKey":"legacy","public":true}';
  fs.writeFileSync(file, original);
  expect(() => writeCredentials(file, { apiKey: "replacement" }, fields, { requireEncryption: true })).toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
  expect(fs.readFileSync(file, "utf8")).toBe(original);
  expect(fs.readdirSync(directory)).toEqual(["settings.json"]);
});

it.skipIf(process.platform !== "linux").each(["basic_text", "unknown", undefined])(
  "refuses new Linux credentials without a recognized keyring (%s)",
  (backend) => {
    state.backend.mockReturnValue(backend);
    expect(() => writeCredentials(file, { apiKey: "fixture" }, fields, { requireEncryption: true }))
      .toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
    expect(fs.existsSync(file)).toBe(false);
  },
);

it.skipIf(process.platform !== "linux")("fails closed when Linux keyring detection throws", () => {
  state.backend.mockImplementation(() => { throw new Error("unavailable"); });
  expect(() => writeCredentials(file, { apiKey: "fixture" }, fields, { requireEncryption: true }))
    .toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
  expect(fs.existsSync(file)).toBe(false);
});

it("preserves the non-credential marker for a no-auth local model", () => {
  state.available = false;
  const localModel = { apiKey: LOCAL_ENDPOINT_NO_AUTH };
  writeCredentials(file, localModel, MODEL_CREDENTIAL_FIELDS, { requireEncryption: true });
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(localModel);
  expect(maskCredentials(localModel, MODEL_CREDENTIAL_FIELDS)).toEqual({ apiKey: "" });
  expect(state.encrypt).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "linux")("keeps original mixed credentials if the keyring becomes unavailable during migration", () => {
  const encrypted = { $safeStorage: 1, ciphertext: Buffer.from("encrypted:existing").toString("base64") };
  const original = JSON.stringify({ apiKey: "legacy", saved: { apiKey: encrypted } });
  fs.writeFileSync(file, original);
  state.backend.mockReturnValueOnce("gnome_libsecret").mockReturnValueOnce("unknown");
  migrateCredentials(file, original, { apiKey: "legacy", saved: { apiKey: "existing" } }, fields);
  expect(fs.readFileSync(file, "utf8")).toBe(original);
  expect(fs.readdirSync(directory)).toEqual(["settings.json"]);
});

it("the migration-only validator retains valid ciphertext and clears a single unreadable old field; ordinary decoding remains strict",async()=>{
 const {reviewMigratedCredentialDocument}=await import("./credential-storage");
 const good={$safeStorage:1,ciphertext:Buffer.from("encrypted:known").toString("base64")};
 const bad={$safeStorage:1,ciphertext:Buffer.from("invalid").toString("base64")};
 const document={schemaVersion:2,modelProfiles:[{id:"valid",provider:"openai",apiKey:good},{id:"invalid",provider:"openai",apiKey:bad}]};
 const result=reviewMigratedCredentialDocument("model-settings.json",document);
 expect(result.invalid).toBe(1);
 expect(result.value).toEqual({...document,modelProfiles:[document.modelProfiles[0],{...document.modelProfiles[1],apiKey:""}]});
 expect(document.modelProfiles[1]?.apiKey).toEqual(bad);
 expect(()=>decodeCredentials(document,MODEL_CREDENTIAL_FIELDS)).toThrow("CREDENTIAL_STORAGE_UNREADABLE");
 state.available=false;
 expect(()=>reviewMigratedCredentialDocument("model-settings.json",document)).toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
});
