import { beforeEach, afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const sandbox = vi.hoisted(() => ({ directory: "" }));
vi.mock("electron", () => ({
  app: { getPath: () => sandbox.directory, getName: () => "Contract fallback host", isReady: () => true },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(() => { throw new Error("keychain unexpectedly called"); }),
    decryptString: vi.fn(() => { throw new Error("keychain unexpectedly called"); }),
  },
}));
import { loadChannelsSettings, saveChannelsSettings } from "./settings-store";
import { safeStorage } from "electron";

const file = () => join(sandbox.directory, "channels-settings.json");
const readDisk = () => fs.readFileSync(file(), "utf8");
beforeEach(() => { sandbox.directory = fs.mkdtempSync(join(tmpdir(), "fallback-channel-settings-")); vi.clearAllMocks(); });
afterEach(() => { fs.rmSync(sandbox.directory, { recursive: true, force: true }); });

it("starts with an existing isolated directory and no settings document", () => {
  expect(fs.existsSync(sandbox.directory)).toEqual(true);
  expect(fs.existsSync(file())).toEqual(false);
});

it("never writes a new weakly protected channel credential", () => {
  expect(() => saveChannelsSettings({ feishu: { appSecret: "test-fixture" } })).toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
  expect(fs.existsSync(file())).toBe(false);
  expect(safeStorage.encryptString).not.toHaveBeenCalled();
});

it("keeps an existing legacy shared credential readable but cannot overwrite its file without safeStorage", () => {
  const legacy = '{"sharedSecret":"legacy-fixture","inboundPort":8080}';
  fs.writeFileSync(file(), legacy);
  expect(loadChannelsSettings().sharedSecret).toBe("legacy-fixture");
  expect(() => saveChannelsSettings({ rateLimitPerUser: 27 })).toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
  expect(readDisk()).toBe(legacy);
});

it("refuses to overwrite an encrypted credential that this environment cannot decrypt", () => {
  const raw = '{"feishu":{"appSecret":"enc:fixture-unreadable"}}';
  fs.writeFileSync(file(), raw);
  expect(() => saveChannelsSettings({ rateLimitPerUser: 27 })).toThrow("CHANNELS_SETTINGS_READ_FAILED");
  expect(readDisk()).toEqual(raw);
});

it("does not create a new shared credential if OS encryption is unavailable", () => {
  expect(() => saveChannelsSettings({ sharedSecret: "test-fixture" })).toThrow("CREDENTIAL_STORAGE_UNAVAILABLE");
  expect(fs.existsSync(file())).toBe(false);
});
