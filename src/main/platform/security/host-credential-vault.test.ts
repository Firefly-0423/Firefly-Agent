import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostCredentialVault, type HostCredentialProtection } from "./host-credential-vault";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-vault-fixture-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function protection(): HostCredentialProtection {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: text => Buffer.from([...text].reverse().join("")),
    decryptString: bytes => [...bytes.toString()].reverse().join(""),
  };
}
describe("HostCredentialVault", () => {
  it("writes and restarts with a reference bound to its exact owner, never storing a fixture value in clear", () => {
    const file = path.join(dir, "vault.json");
    const host = new HostCredentialVault(protection(), "linux", file);
    const ref = host.put("mcp:remote#synthetic", { configuredToken: "synthetic-only-text" });
    expect(fs.readFileSync(file, "utf8")).not.toContain("synthetic-only-text");
    const restarted = new HostCredentialVault(protection(), "linux", file);
    expect(restarted.get("mcp:remote#synthetic", ref)).toEqual({ configuredToken: "synthetic-only-text" });
    expect(() => restarted.get("mcp:remote#different", ref)).toThrow("HOST_VAULT_REFERENCE_DENIED");
  });
  it("cannot change the file when the system only offers plaintext or sealing throws", () => {
    const file = path.join(dir, "vault.json");
    const host = new HostCredentialVault(protection(), "linux", file);
    const ref = host.put("mcp:one", { value: "fixture-one" });
    const before = fs.readFileSync(file);
    const plain = new HostCredentialVault({ ...protection(), getSelectedStorageBackend: () => "basic_text" }, "linux", file);
    expect(() => plain.put("mcp:two", { value: "fixture-two" })).toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
    const failed = new HostCredentialVault({ ...protection(), encryptString: vi.fn(() => { throw Error("fixture failure"); }) }, "linux", file);
    expect(() => failed.put("mcp:two", { value: "fixture-two" })).toThrow("CREDENTIAL_STORAGE_ENCRYPT_FAILED");
    expect(fs.readFileSync(file)).toEqual(before);
    expect(host.get("mcp:one", ref)).toEqual({value: "fixture-one"});
  });
});
