import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  directory: "",
  available: true,
  encrypt: vi.fn(),
  decrypt: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getPath: () => state.directory },
  safeStorage: {
    isEncryptionAvailable: () => state.available, getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: state.encrypt,
    decryptString: state.decrypt,
  },
}));

vi.mock("../../base/logging/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  LogTag: { Runtime: "runtime" },
}));

describe("tts-settings", () => {
  beforeEach(() => {
    vi.resetModules();
    state.directory = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tts-settings-"));
    state.available = true;
    state.encrypt.mockReset().mockImplementation((text: string) => Buffer.from(`encrypted:${text}`));
    state.decrypt.mockReset().mockImplementation((bytes: Buffer) => {
      if (!bytes.toString().startsWith("encrypted:")) throw new Error("cannot decrypt");
      return bytes.toString().slice(10);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(state.directory, { recursive: true, force: true });
  });

  async function loadFacade() {
    vi.resetModules();
    return import("./settings-facade");
  }

  it("returns safe defaults with master toggle off and Chat manual", async () => {
    const facade = await loadFacade();
    expect(facade.getTtsSettingsSnapshot()).toEqual({
      enabled: false,
      engine: "mossland",
      granularity: "sentence",
      modes: { chat: "manual", work: "off", code: "off" },
      mossland: {
        voiceId: "",
        model: "moss-tts-1.5-flash",
        format: "mp3",
        hasKey: false,
        maskedKey: "",
      },
      minimax: {
        voiceId: "",
        model: "speech-2.8-turbo",
        format: "mp3",
        region: "cn",
        hasKey: false,
        maskedKey: "",
      },
    });
  });

  it("persists TTS settings, encrypts API key on disk, and returns masked snapshot on reload", async () => {
    const first = await loadFacade();
    first.saveTtsSettings({
      enabled: true,
      modes: { chat: "manual", work: "manual", code: "off" },
      mossland: {
        apiKey: "sk-tts-secret-999",
        voiceId: "voice-abc",
        model: "moss-tts-1.5-flash",
        format: "wav",
      },
    });

    const diskPath = path.join(state.directory, "tts-settings.json");
    const rawDisk = fs.readFileSync(diskPath, "utf8");
    expect(rawDisk).not.toContain("sk-tts-secret-999");
    const parsed = JSON.parse(rawDisk) as { mossland: { apiKey: unknown } };
    expect(parsed.mossland.apiKey).toMatchObject({ $safeStorage: 1 });

    const reloaded = await loadFacade();
    expect(reloaded.loadTtsSettings().mossland.apiKey).toBe("sk-tts-secret-999");
    expect(reloaded.getTtsSettingsSnapshot()).toEqual({
      enabled: true,
      engine: "mossland",
      granularity: "sentence",
      modes: { chat: "manual", work: "manual", code: "off" },
      mossland: {
        voiceId: "voice-abc",
        model: "moss-tts-1.5-flash",
        format: "wav",
        hasKey: true,
        maskedKey: "********",
      },
      minimax: {
        voiceId: "",
        model: "speech-2.8-turbo",
        format: "mp3",
        region: "cn",
        hasKey: false,
        maskedKey: "",
      },
    });
  });

  it("preserves existing API key when omitted and clears it only on clearKey", async () => {
    const facade = await loadFacade();
    facade.saveTtsSettings({ mossland: { apiKey: "sk-keep-me", voiceId: "v1" } });
    facade.saveTtsSettings({ mossland: { voiceId: "v2" } });
    expect(facade.loadTtsSettings().mossland).toMatchObject({ apiKey: "sk-keep-me", voiceId: "v2" });

    facade.saveTtsSettings({ mossland: { clearKey: true } });
    expect(facade.getTtsSettingsSnapshot().mossland).toMatchObject({
      hasKey: false,
      maskedKey: "",
      voiceId: "v2",
    });
  });

  it("preserves existing disk file and cache when credential encryption fails", async () => {
    const facade = await loadFacade();
    facade.saveTtsSettings({ mossland: { apiKey: "sk-original", voiceId: "v1" } });
    const diskPath = path.join(state.directory, "tts-settings.json");
    const originalBytes = fs.readFileSync(diskPath, "utf8");

    state.encrypt.mockImplementation(() => {
      throw new Error("encrypt failed");
    });

    expect(() => facade.saveTtsSettings({ mossland: { apiKey: "sk-new" } })).toThrow("CREDENTIAL_STORAGE_ENCRYPT_FAILED");
    expect(fs.readFileSync(diskPath, "utf8")).toBe(originalBytes);
    expect(facade.loadTtsSettings().mossland.apiKey).toBe("sk-original");
  });

  it("does not overwrite ASR asrMosslandKey when saving or clearing TTS key", async () => {
    const facade = await loadFacade();
    facade.saveGeneralSettings({ asrEngine: "mossland", asrMosslandKey: "sk-asr-only" });
    facade.saveTtsSettings({ mossland: { apiKey: "sk-tts-only", clearKey: false } });
    facade.saveTtsSettings({ mossland: { clearKey: true } });

    const reloaded = await loadFacade();
    expect(reloaded.loadGeneralSettings().asrMosslandKey).toBe("sk-asr-only");
    expect(reloaded.loadTtsSettings().mossland.apiKey).toBe("");
  });

  it("preserves both Mossland and MiniMax configs and encrypted keys independently when switching engines", async () => {
    const facade = await loadFacade();
    facade.saveTtsSettings({
      engine: "mossland",
      mossland: { apiKey: "sk-moss-1", voiceId: "moss-v1", model: "moss-tts-1.5-flash", format: "wav" },
    });
    facade.saveTtsSettings({
      engine: "minimax",
      minimax: { apiKey: "sk-mini-2", voiceId: "mini-v2", model: "speech-2.8-hd", format: "mp3" },
    });
    facade.saveTtsSettings({ engine: "mossland" });

    const reloaded = await loadFacade();
    const rawDisk = fs.readFileSync(path.join(state.directory, "tts-settings.json"), "utf8");
    expect(rawDisk).not.toContain("sk-moss-1");
    expect(rawDisk).not.toContain("sk-mini-2");

    expect(reloaded.loadTtsSettings()).toMatchObject({
      engine: "mossland",
      mossland: { apiKey: "sk-moss-1", voiceId: "moss-v1", model: "moss-tts-1.5-flash", format: "wav" },
      minimax: { apiKey: "sk-mini-2", voiceId: "mini-v2", model: "speech-2.8-hd", format: "mp3" },
    });

    reloaded.saveTtsSettings({ minimax: { clearKey: true } });
    expect(reloaded.getTtsSettingsSnapshot()).toMatchObject({
      mossland: { hasKey: true, maskedKey: "********", voiceId: "moss-v1" },
      minimax: { hasKey: false, maskedKey: "", voiceId: "mini-v2", model: "speech-2.8-hd" },
    });
  });

  it("defaults missing or unknown minimax region to cn and preserves key, voiceId, and model when switching region", async () => {
    const diskPath = path.join(state.directory, "tts-settings.json");
    fs.writeFileSync(
      diskPath,
      JSON.stringify({
        enabled: true,
        engine: "minimax",
        minimax: { voiceId: "legacy-v", model: "speech-2.8-hd", format: "mp3" },
      }),
    );

    const legacyLoaded = await loadFacade();
    expect(legacyLoaded.loadTtsSettings().minimax.region).toBe("cn");
    expect(legacyLoaded.getTtsSettingsSnapshot().minimax.region).toBe("cn");

    expect(
      legacyLoaded.normalizeTtsSettings({ minimax: { region: "invalid-zone" } }).minimax.region,
    ).toBe("cn");

    legacyLoaded.saveTtsSettings({
      minimax: { apiKey: "sk-mini-region", voiceId: "mini-voice-keep", model: "speech-2.8-hd", region: "cn" },
    });
    legacyLoaded.saveTtsSettings({
      minimax: { region: "global" },
    });

    const reloaded = await loadFacade();
    expect(reloaded.loadTtsSettings().minimax).toEqual({
      apiKey: "sk-mini-region",
      voiceId: "mini-voice-keep",
      model: "speech-2.8-hd",
      format: "mp3",
      region: "global",
    });
    expect(reloaded.getTtsSettingsSnapshot().minimax).toEqual({
      voiceId: "mini-voice-keep",
      model: "speech-2.8-hd",
      format: "mp3",
      region: "global",
      hasKey: true,
      maskedKey: "********",
    });
  });
});
