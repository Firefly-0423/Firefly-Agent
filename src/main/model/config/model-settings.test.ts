import { beforeEach, describe, expect, it, vi } from "vitest";
import { modelChoiceRows } from "./model-catalog";
import type { ModelSettings } from "./model-settings";

const io = vi.hoisted(() => ({ stat: vi.fn(), read: vi.fn(), write: vi.fn(), mkdir: vi.fn(), rename: vi.fn(), unlink: vi.fn() }));
vi.mock("node:fs", () => ({ default: { statSync: io.stat, readFileSync: io.read, writeFileSync: io.write, mkdirSync: io.mkdir, renameSync: io.rename, unlinkSync: io.unlink } }));
// 使用隔离的系统加密替身；检查规范化数据时读取解密视图。
vi.mock("electron", () => ({ safeStorage: {
  isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "gnome_libsecret",
  encryptString: (value: string) => Buffer.from(JSON.stringify([value])),
  decryptString: (value: Buffer) => JSON.parse(value.toString())[0],
},  }));
import { decodeCredentials, MODEL_CREDENTIAL_FIELDS } from "../../platform/settings/credential-storage";
vi.mock("../../base/storage/settings-store", () => ({ getSettingsPath: () => "E:/synthetic/model-settings.json" }));
vi.mock("../../base/logging/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn() }, LogTag: { Runtime: "runtime" } }));

let m: typeof import("./model-settings");
const profile = { id: "p1", provider: "Custom", baseUrl: "https://model.example/v1", model: "fixture", apiKey: "fake-key", explicitTransport: "openai" as const };
const source = { kind: "production" as const, applicationName: "Firefly", appData: "E:/synthetic", userData: "E:/synthetic/Firefly", sessionData: "E:/synthetic/Firefly", logs: "E:/synthetic/logs" };
const choices = (s: ModelSettings) => modelChoiceRows(s.modelProfiles ?? []).map(({ profile }) => profile);
function disk(input: unknown) { io.stat.mockReturnValue({ size: 100 }); io.read.mockReturnValue(JSON.stringify(input)); }
function saved() { return decodeCredentials(JSON.parse(String(io.write.mock.calls.at(-1)?.[1])), MODEL_CREDENTIAL_FIELDS) as ModelSettings; }
beforeEach(async () => {
  vi.resetModules(); Object.values(io).forEach(mock => mock.mockReset());
  io.stat.mockImplementation(() => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); });
  io.read.mockImplementation(() => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); });
  m = await import("./model-settings");
});

describe("model settings normalization", () => {
  it("loads old settings with retired shadow keys and ignores those keys", () => {
    const legacy = { schemaVersion: 2, modelProfiles: [profile], defaultModelProfileId: "p1",
      shadowEnabled: true, shadowDailyLimit: 50, shadow: { enabled: true, dailyCap: 50 } };
    disk(legacy);
    const loaded = m.loadModelSettings();
    expect(loaded).toEqual(m.normalizeModelSettings({ schemaVersion: 2, modelProfiles: [profile], defaultModelProfileId: "p1" }));
    expect(io.read).toHaveBeenCalled();
    expect(saved().modelProfiles?.[0].apiKey).toBe("fake-key");
  });
  it.each([undefined, null, {}])("supplies product defaults for %j", input => {
    expect(m.normalizeModelSettings(input)).toMatchObject({ mode: "auto", schemaVersion: 2, provider: "MiniMax（稀宇科技）",
      baseUrl: "https://api.minimaxi.com/anthropic", model: "MiniMax-M3", apiKey: "", explicitTransport: "anthropic",
      stickerEnabled: false, stickerSize: "standard", stickerSimilarityThreshold: 0.55, chatRequestTimeoutSec: 300,
      rerankerMode: "standard", embeddingModel: "bgem3", modelProfiles: [], contextWindowTokens: 1_000_000, contextWindowVersion: 2 });
  });
  it("trims the provider/profile and gives per-provider values priority over top-level mirrors", () => {
    const input = { provider: " Custom ", baseUrl: "ignored", model: "ignored", apiKey: "ignored", mode: "manual" as const,
      perProvider: { " ": profile, " Custom ": { ...profile, baseUrl: " https://new.example ", model: " new ", apiKey: " key ", displayName: " Nick " } } };
    const result = m.normalizeModelSettings(input);
    expect(result).toMatchObject({ provider: "Custom", mode: "manual", baseUrl: "https://new.example", model: "new", apiKey: "key", displayName: "Nick" });
    expect(Object.keys(result.perProvider)).toEqual(["Custom"]);
    expect(input.perProvider[" Custom "].model).toBe(" new ");
  });
  it("sanitizes malformed optional fields and invalid saved profiles", () => {
    const result = m.normalizeModelSettings({ provider: " ", mode: "bad", stickerEnabled: "true", stickerSize: "huge",
      rerankerMode: "other", embeddingModel: "other", perProvider: "bad", modelProfiles: [null, {}, { id: 1, provider: "Custom" }, profile] } as unknown as Partial<ModelSettings>);
    expect(result).toMatchObject({ provider: "MiniMax（稀宇科技）", mode: "auto", stickerEnabled: false, stickerSize: "standard", rerankerMode: "standard", embeddingModel: "bgem3", defaultModelProfileId: "p1" });
    expect(choices(result)).toHaveLength(1);
  });
  it.each([[0, 30], [30, 30], [30.6, 31], [1801, 1800], [NaN, 300], [Infinity, 300], ["90", 300]])(
    "normalizes chat timeout %s to %s", (raw, expected) => expect(m.normalizeModelSettings({ chatRequestTimeoutSec: raw } as Partial<ModelSettings>).chatRequestTimeoutSec).toBe(expected),
  );
  it.each([[0, 0.3], [0.3, 0.3], [0.7, 0.7], [1, 0.9], ["0.6", 0.55]])(
    "clamps sticker threshold %s to %s", (raw, expected) => expect(m.normalizeModelSettings({ stickerSimilarityThreshold: raw } as Partial<ModelSettings>).stickerSimilarityThreshold).toBe(expected),
  );
  it.each([[0, undefined], [-1, undefined], [Infinity, undefined], ["128", undefined], [128.6, 129]])(
    "normalizes embedding dimensions %s", (raw, expected) => expect(m.normalizeModelSettings({ embeddingDimensions: raw } as Partial<ModelSettings>).embeddingDimensions).toBe(expected),
  );
  it.each(["small", "large"] as const)("keeps sticker size %s and explicit global options", stickerSize => {
    expect(m.normalizeModelSettings({ stickerSize, stickerEnabled: true, rerankerMode: "none", thinkingOverride: -1, disableMaxToken: true }))
      .toMatchObject({ stickerSize, stickerEnabled: true, rerankerMode: "none", thinkingOverride: -1, disableMaxToken: true });
  });
  it("resolves explicit/default/fallback profiles and returns settings for a missing ID", () => {
    const settings = m.normalizeModelSettings({ modelProfiles: [profile, { ...profile, id: "p2", model: "other", contextWindowTokens: 8192 }], defaultModelProfileId: "p2" });
    expect(choices(settings).map(p => p.id)).toEqual(["p1", "p2"]);
    expect(m.getDefaultModelProfile(settings)?.id).toBe("p2");
    expect(m.resolveModelSettingsProfile(settings)).toMatchObject({ model: "other", contextWindowTokens: 8192 });
    expect(m.resolveModelSettingsProfile(settings, "p1")).toMatchObject({ model: "fixture", contextWindowTokens: 1_000_000 });
    expect(m.resolveModelSettingsProfile(settings, "missing")).toBe(settings);
    settings.defaultModelProfileId = "deleted";
    expect(m.getDefaultModelProfile(settings)?.id).toBe("p1");
    const empty = m.normalizeModelSettings({});
    expect(m.getDefaultModelProfile(empty)).toBeUndefined();
    expect(m.resolveModelSettingsProfile(empty)).toBe(empty);
  });
});

describe("settings persistence and model profiles", () => {
  it("persists opaque destination generations and retires them across same-profile credential changes and restores", async () => {
    disk({schemaVersion:2,modelProfiles:[profile],defaultModelProfileId:"p1"});
    expect(m.getSavedModelDestinationGeneration("p1")).toBeUndefined();
    const a=m.ensureSavedModelDestinationGeneration("p1")!;
    expect(a).toMatch(/^[a-f0-9-]{36}$/);
    const savedFile=()=>JSON.parse(String(io.write.mock.calls.at(-1)?.[1]));
    let packed=savedFile();expect(JSON.stringify(packed.projectLessonDestinationGenerations)).not.toContain(profile.apiKey);
    m.saveModelSettings({stickerEnabled:true});expect(m.getSavedModelDestinationGeneration("p1")).toBe(a);
    m.saveModelSettings({modelProfiles:[{...profile,apiKey:"fixture-other-account"}]});
    const b=m.getSavedModelDestinationGeneration("p1")!;expect(b).toBeTruthy();expect(b).not.toBe(a);
    packed=savedFile();vi.resetModules();m=await import("./model-settings");disk(packed);
    expect(m.getSavedModelDestinationGeneration("p1")).toBe(b);
    m.saveModelSettings({modelProfiles:[profile]});const returned=m.getSavedModelDestinationGeneration("p1");
    expect(returned).toBeTruthy();expect(returned).not.toBe(a);expect(returned).not.toBe(b);
  });
  it("retains a permanent revoked lease after editing/restoring or deleting/restoring one saved model", () => {
    const other = { ...profile, id: "other", model: "other" };
    disk({ schemaVersion: 2, modelProfiles: [profile, other], defaultModelProfileId: "p1" });
    const first = m.acquireSavedModelProfileLease("p1")!;
    const unchanged = m.acquireSavedModelProfileLease("other")!;
    m.saveModelSettings({ modelProfiles: [{ ...profile, contextWindowTokens: 65_536 }, other] });
    m.saveModelSettings({ modelProfiles: [profile, other] });
    expect(first.signal.aborted).toBe(true);
    expect(unchanged.signal.aborted).toBe(false);
    const renewed = m.acquireSavedModelProfileLease("p1")!;
    expect(renewed.signal.aborted).toBe(false);
    m.saveModelSettings({ modelProfiles: [other] });
    expect(m.acquireSavedModelProfileLease("p1")).toBeUndefined();
    m.saveModelSettings({ modelProfiles: [profile, other] });
    expect(renewed.signal.aborted).toBe(true);
    expect(unchanged.signal.aborted).toBe(false);
    unchanged.release();
  });

  it("does not invalidate a saved-profile lease for a rejected write or an unrelated setting", () => {
    disk({ schemaVersion: 2, modelProfiles: [profile], defaultModelProfileId: "p1" });
    const bound = m.acquireSavedModelProfileLease("p1")!;
    m.saveModelSettings({ stickerEnabled: true });
    expect(bound.signal.aborted).toBe(false);
    io.rename.mockImplementationOnce(() => { throw Error("disk full"); });
    expect(() => m.saveModelSettings({ modelProfiles: [{ ...profile, model: "unsaved" }] })).toThrow("disk full");
    expect(bound.signal.aborted).toBe(false);
    bound.release();
  });

  it("clears explicit Google caching on the saved unsupported model, not on other legacy profiles", () => {
    const gemini = { ...profile, baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      explicitTransport: "google-genai" as const, model: "models/gemini-2.5-flash", googleContextCaching: true };
    const legacy = { ...gemini, id: "legacy", model: "gemini-4-flash" };
    disk({ ...gemini, schemaVersion: 2, modelProfiles: [gemini, legacy], defaultModelProfileId: gemini.id });
    expect(m.loadModelSettings().modelProfiles?.[1].googleContextCaching).toBe(true);
    expect(m.saveModelSettings({ stickerEnabled: true }).modelProfiles?.[1].googleContextCaching).toBe(true);
    expect(m.saveModelProfile(gemini).settings.modelProfiles?.[0].googleContextCaching).toBe(true);
    const changed = m.saveModelProfile({ ...gemini, model: "gemini-4-flash-preview" }).settings;
    expect(changed.modelProfiles?.[0].googleContextCaching).toBeUndefined();
    expect(changed.perProvider[gemini.provider].googleContextCaching).toBeUndefined();
    expect(m.loadModelSettings().googleContextCaching).toBeUndefined();
    expect(saved().modelProfiles?.[1].googleContextCaching).toBe(true);
  });

  it("disables explicit cache on a directly saved unsupported active model", () => {
    const ready = { ...profile, baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      explicitTransport: "google-genai" as const, model: "gemini-3.1-pro-preview", googleContextCaching: true };
    expect(m.saveModelSettings(ready).googleContextCaching).toBe(true);
    expect(m.saveModelSettings({ model: "gemini-3.1-flash-image-preview" }).googleContextCaching).toBeUndefined();
    expect(m.loadModelSettings().googleContextCaching).toBeUndefined();
    expect(saved().perProvider[ready.provider].googleContextCaching).toBeUndefined();
  });

  it("saves native Ollama alongside an identical legacy endpoint and clears only the native options", () => {
    const compat={ id:"retained-local", provider:"自定义端点（本地）", baseUrl:"http://127.0.0.1:11434", model:"local:latest", apiKey:"", explicitTransport:"openai" as const };
    disk({schemaVersion:2, contextWindowVersion:2, modelProfiles:[compat], defaultModelProfileId:compat.id});
    const native={...compat,id:"native-local",explicitTransport:"ollama-native" as const,ollamaNative:{numCtx:4096,keepAliveSeconds:0}};
    expect(m.saveModelProfile(native).added).toBe(true);
    expect(saved().modelProfiles?.map(({id,explicitTransport,ollamaNative})=>({id,explicitTransport,ollamaNative}))).toEqual([
      {id:"retained-local",explicitTransport:"openai",ollamaNative:undefined},
      {id:"native-local",explicitTransport:"ollama-native",ollamaNative:{numCtx:4096,keepAliveSeconds:0}},
    ]);
    expect(m.resolveModelSettingsProfile(m.loadModelSettings(),native.id).ollamaNative).toEqual(native.ollamaNative);
    expect(m.setDefaultModelProfile(native.id).ollamaNative).toEqual(native.ollamaNative);
    expect(m.saveModelProfile({...native,ollamaNative:{}}).settings.ollamaNative).toBeUndefined();
    expect(saved().modelProfiles?.[0].explicitTransport).toBe("openai");
  });
  it.each([
    [{baseUrl:"http://private.example.invalid:11434"}, "OLLAMA_NATIVE_INVALID_ENDPOINT"],
    [{apiKey:"compatibility-key"}, "OLLAMA_NATIVE_REQUIRES_LOCAL_NO_AUTH"],
    [{provider:"OpenRouter"}, "OLLAMA_NATIVE_REQUIRES_LOCAL_NO_AUTH"],
    [{ollamaNative:{keepAliveSeconds:-1}}, "OLLAMA_NATIVE_INVALID_OPTIONS"],
    [{ollamaNative:{numCtx:1_000_001}}, "OLLAMA_NATIVE_INVALID_OPTIONS"],
  ])("rejects invalid native settings before writing (%j)", (patch,code) => {
    expect(()=>m.saveModelProfile({provider:"自定义端点（本地）",baseUrl:"http://127.0.0.1:11434",model:"fixture",apiKey:"",
      explicitTransport:"ollama-native",...patch})).toThrow(code as string);
    expect(io.write).not.toHaveBeenCalled();
  });
  it("loads missing settings once, uses cache, and does not write defaults", () => {
    const settings = m.loadModelSettings();
    expect(m.loadModelSettings()).toBe(settings);
    expect(settings.model).toBe("MiniMax-M3");
    expect(io.stat).toHaveBeenCalledTimes(1); expect(io.read).not.toHaveBeenCalled(); expect(io.write).not.toHaveBeenCalled();
    expect(m.listSavedModelProfiles()).toEqual([]);
    expect(() => m.assertModelSettingsReadable()).not.toThrow();
  });
  it.each(["{", "null", "[]", '{"schemaVersion":1,"modelProfiles":[]}', '{"schemaVersion":2}',
    '{"schemaVersion":2,"modelProfiles":[{}]}', '{"schemaVersion":2,"modelProfiles":[],"perProvider":[]}',
    '{"schemaVersion":2,"modelProfiles":[],"perProvider":{"x":null}}'])("preserves unreadable data and refuses writes: %s", raw => {
    io.stat.mockReturnValue({ size: 100 }); io.read.mockReturnValue(raw);
    expect(m.loadModelSettings().model).toBe("MiniMax-M3");
    const message = "MODEL_SETTINGS_READ_FAILED: 模型配置读取失败，原文件已保留";
    expect(() => m.assertModelSettingsReadable()).toThrow(new Error(message));
    expect(() => m.saveModelSettings({ model: "changed" })).toThrow(new Error(message));
    expect(() => m.saveModelProfile(profile)).toThrow(new Error(message));
    expect(m.getCachedSavedModelProfile("p1")).toBeUndefined();
    expect(m.listCachedSavedModelProfileIds()).toEqual([]);
    expect(io.write).not.toHaveBeenCalled();
  });
  it("refuses writes after non-ENOENT stat failures", () => {
    io.stat.mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
    expect(() => m.assertModelSettingsReadable()).toThrow(/^MODEL_SETTINGS_READ_FAILED: 模型配置读取失败，原文件已保留$/);
    expect(io.read).not.toHaveBeenCalled(); expect(io.write).not.toHaveBeenCalled();
  });
  it("merges provider profiles, writes consistent mirrors, and updates the loaded cache", () => {
    disk({ schemaVersion: 2, modelProfiles: [], provider: "Custom", perProvider: { Custom: profile } });
    const cached = m.loadModelSettings();
    const result = m.saveModelSettings({ model: " updated ", perProvider: { Other: { ...profile, model: "other" } } });
    expect(result).toMatchObject({ provider: "Custom", model: "updated", apiKey: "fake-key" });
    expect(result.perProvider.Other.model).toBe("other");
    const {projectLessonDestinationGenerations:privateMetadata,...publicSettings}=saved() as ModelSettings & {projectLessonDestinationGenerations?:Record<string,string>};
    expect(publicSettings).toEqual(JSON.parse(JSON.stringify(result)));
    expect(Object.values(privateMetadata??{}).every(value=>/^[a-f0-9-]{36}$/.test(value))).toBe(true);
    expect(cached.model).toBe("updated"); expect(m.loadModelSettings()).toBe(cached);
    // 内容先写入同目录的暂存文件，再原子改名到目标路径。
    expect(String(io.write.mock.calls.at(-1)?.[0])).toMatch(/^E:\/synthetic\/model-settings\.json\..+\.tmp$/);
    expect(io.rename.mock.calls.at(-1)?.[1]).toBe("E:/synthetic/model-settings.json");
  });
  it("does not update the cached settings when persistence throws", () => {
    disk({ schemaVersion: 2, modelProfiles: [], provider: "Custom", model: "old" });
    const cached = m.loadModelSettings(); io.write.mockImplementation(() => { throw new Error("disk full"); });
    expect(() => m.saveModelSettings({ model: "new" })).toThrow(/^disk full$/);
    expect(cached.model).toBe("old");
  });
  it("preserves, replaces and explicitly clears input modality declarations", () => {
    disk({ schemaVersion: 2, modelProfiles: [], provider: "Custom", perProvider: { Custom: { ...profile, inputModalities: ["text", "image"], inputModalitiesSource: "vendor-api" } } });
    expect(m.saveModelSettings({ stickerEnabled: true })).toMatchObject({ inputModalities: ["text", "image"], inputModalitiesSource: "vendor-api", multimodal: true });
    expect(m.saveModelSettings({ inputModalities: ["text"], inputModalitiesSource: "user" })).toMatchObject({ inputModalities: ["text"], inputModalitiesSource: "user", multimodal: false });
    expect(m.saveModelSettings({ inputModalities: undefined })).toMatchObject({ inputModalities: undefined, inputModalitiesSource: undefined, multimodal: false });
  });
  it("folds reasoning with per-provider precedence and preserves it on unrelated saves", () => {
    disk({ schemaVersion: 2, modelProfiles: [], provider: "Custom", perProvider: { Custom: { ...profile, reasoning: { mode: "on", effort: "high" } } } });
    expect(m.saveModelSettings({ stickerEnabled: true }).reasoning).toEqual({ mode: "on", effort: "high" });
    expect(m.saveModelSettings({ reasoning: { mode: "off" } }).reasoning).toEqual({ mode: "off" });
    expect(m.saveModelSettings({ reasoning: { mode: "off" }, perProvider: { Custom: { ...profile, reasoning: { mode: "on", effort: "low" } } } }).reasoning).toEqual({ mode: "on", effort: "low" });
  });
  it.each(["openai", "anthropic", "responses"] as const)("saves explicit transport %s", explicitTransport => {
    m.loadModelSettings();
    expect(m.saveModelSettings({ provider: "Custom", explicitTransport }).explicitTransport).toBe(explicitTransport);
  });
  it("adds the first profile as default, deduplicates credentials and generates IDs", () => {
    const first = m.saveModelProfile(profile);
    expect(first.added).toBe(true);
    expect(first.settings.defaultModelProfileId).toBe("p1");
    expect(m.resolveModelSettingsProfile(first.settings).model).toBe("fixture");
    const writes = io.write.mock.calls.length;
    expect(m.saveModelProfile({ ...profile, id: "duplicate" }).added).toBe(false);
    expect(io.write).toHaveBeenCalledTimes(writes);
    const { id: _id, ...withoutId } = profile;
    const second = m.saveModelProfile({ ...withoutId, model: "second" });
    expect(choices(second.settings).at(-1)?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.settings.defaultModelProfileId).toBe("p1");
  });
  it("retains native Responses opt-in only for an eligible profile and allows disabling it", () => {
    const eligible = { ...profile, provider: "ChatGPT（OpenAI）", baseUrl: "https://api.openai.com/v1", model: "gpt-5.2", explicitTransport: "responses" as const };
    expect(m.saveModelProfile(eligible).settings.modelProfiles?.[0].responsesNativeCompaction).toBeUndefined();
    disk(saved());
    expect(m.saveModelProfile({...eligible, responsesNativeCompaction:true}).settings.modelProfiles?.[0].responsesNativeCompaction).toBe(true);
    disk(saved());
    expect(m.loadModelSettings().modelProfiles?.[0].responsesNativeCompaction).toBe(true);
    expect(m.saveModelProfile({...eligible, responsesNativeCompaction:false}).settings.modelProfiles?.[0].responsesNativeCompaction).toBeUndefined();
    expect(m.saveModelProfile({...eligible, baseUrl:"https://third-party.invalid/v1", responsesNativeCompaction:true}).settings.modelProfiles?.[0].responsesNativeCompaction).toBeUndefined();
  });
  it("persists role links per primary; older clients keep links and clear is explicit", () => {
    m.saveModelProfile(profile);
    m.saveModelProfile({ ...profile, id: "p2", model: "small" });
    expect(m.saveModelProfile({ ...profile, summarizerProfileId: "p2" }).settings.modelProfiles?.[0])
      .toMatchObject({ summarizerProfileId: "p2" });
    expect(m.saveModelProfile({ ...profile, model: "renamed" }).settings.modelProfiles?.[0])
      .toMatchObject({ summarizerProfileId: "p2" });
    expect(() => m.saveModelProfile({ ...profile, summarizerProfileId: "missing" })).toThrow("INVALID_SECONDARY_MODEL_BINDING");
    const cleared = m.saveModelProfile({ ...profile, summarizerProfileId: "" }).settings.modelProfiles?.[0];
    expect(cleared?.summarizerProfileId).toBeUndefined();
    expect(cleared).not.toHaveProperty("classifierProfileId");
  });
  it("updates existing IDs and accepts a previously deleted ID as a new profile", () => {
    m.saveModelProfile(profile);
    const updated = m.saveModelProfile({ ...profile, model: "replacement" });
    expect(updated.added).toBe(true); expect(choices(updated.settings)).toHaveLength(1);
    expect(updated.settings.modelProfiles?.[0].model).toBe("replacement");
    expect(choices(m.saveModelProfile({ ...profile, id: "deleted", model: "new" }).settings).map(p => p.id)).toEqual(["p1", "deleted"]);
  });
  it("changes the default and rejects a missing profile with the exact error", () => {
    m.saveModelProfile(profile); m.saveModelProfile({ ...profile, id: "p2", model: "second" });
    expect(m.setDefaultModelProfile("p2")).toMatchObject({ defaultModelProfileId: "p2", model: "second" });
    expect(() => m.setDefaultModelProfile("missing")).toThrow(/^模型不存在$/);
  });
  it("returns detached narrow cached profiles without IO or fallback", () => {
    expect(m.getCachedSavedModelProfile("p1")).toBeUndefined(); expect(m.listCachedSavedModelProfileIds()).toEqual([]);
    disk({ schemaVersion: 2, modelProfiles: [profile] }); m.loadModelSettings();
    const reads = io.read.mock.calls.length;
    const cached = m.getCachedSavedModelProfile("p1")!; cached.apiKey = "changed";
    expect(m.getCachedSavedModelProfile("p1")).toEqual(profile);
    expect(m.getCachedSavedModelProfile("missing")).toBeUndefined();
    const ids = m.listCachedSavedModelProfileIds(); ids.push("other");
    expect(m.listCachedSavedModelProfileIds()).toEqual(["p1"]); expect(io.read).toHaveBeenCalledTimes(reads);
  });
});

describe("diagnostic source guards", () => {
  it("prepares once, reads the supplied source path, and refuses all writes", () => {
    disk({ schemaVersion: 2, modelProfiles: [profile] });
    expect(m.prepareReadOnlyDiagnosticModelCache(source)).toBe(true);
    expect(io.read.mock.calls[0][0].replaceAll("\\", "/")).toBe("E:/synthetic/Firefly/model-settings.json");
    expect(m.getCachedSavedModelProfile("p1")).toEqual(profile);
    expect(() => m.prepareReadOnlyDiagnosticModelCache(source)).toThrow(/^DIAGNOSTIC_SOURCE_REFUSED$/);
    expect(() => m.saveModelSettings({})).toThrow(/^DIAGNOSTIC_READ_ONLY$/);
    expect(io.write).not.toHaveBeenCalled();
  });
  it("reports failed preparation and keeps the source read-only", () => {
    io.stat.mockReturnValue({ size: 1 }); io.read.mockReturnValue("invalid");
    expect(m.prepareReadOnlyDiagnosticModelCache(source)).toBe(false);
    expect(() => m.assertModelSettingsReadable()).toThrow(/^DIAGNOSTIC_READ_ONLY$/);
  });
  it.each([{ ...source, kind: "smoke" }, { ...source, isolationRoot: "E:/synthetic" }])("rejects isolated/nonproduction sources", invalid => {
    expect(() => m.prepareReadOnlyDiagnosticModelCache(invalid as typeof source)).toThrow(/^DIAGNOSTIC_SOURCE_REFUSED$/);
    expect(io.read).not.toHaveBeenCalled();
  });
  it("rejects preparation after the normal cache is loaded", () => {
    m.loadModelSettings();
    expect(() => m.prepareReadOnlyDiagnosticModelCache(source)).toThrow(/^DIAGNOSTIC_SOURCE_REFUSED$/);
  });
});

describe("public config and connection facade", () => {
  it("maps provider short names, handles custom names and never exposes credentials", () => {
    for (const [provider, shortName] of [["DeepSeek（深度求索）", "DeepSeek"], ["ChatGPT（OpenAI）", "ChatGPT"], ["Custom", "Custom"]]) {
      const view = m.getPublicModelConfig(m.normalizeModelSettings({ provider, ...{ model: "fixture", apiKey: "secret" } }));
      expect(view).toMatchObject({ provider, shortName, connected: false });
      expect(view).not.toHaveProperty("apiKey"); expect(view).not.toHaveProperty("baseUrl");
    }
  });
  it("tests a saved profile with normalized config and publishes connection state", async () => {
    disk({ schemaVersion: 2, modelProfiles: [profile], defaultModelProfileId: "p1" });
    const states: string[] = [];
    const unsubscribe = m.onModelConnectionChanged(snapshot => { states.push(snapshot.profiles[0]?.state ?? "empty"); });
    expect(m.getModelConnectionSnapshot()).toMatchObject({ defaultProfileId: "p1", profiles: [{ profileId: "p1", state: "unverified", configured: true }] });
    const driver = vi.fn<Parameters<typeof m.testModelConnection>[1]>(async () => ({ ok: true, latency: 12 }));
    expect(await m.testModelConnection({ ...profile, baseUrl: ` ${profile.baseUrl} ` }, driver)).toEqual({ ok: true, latency: 12 });
    expect(driver.mock.calls[0][0]).toEqual({ provider: profile.provider, baseUrl: profile.baseUrl, model: profile.model, apiKey: profile.apiKey, explicitTransport: "openai" });
    expect(states).toEqual(["unverified", "checking", "connected"]);
    expect(m.getPublicModelConfig().connected).toBe(true);
    unsubscribe();
    await m.testModelConnection(profile, async () => ({ ok: false, latency: 1, error: "private detail" }));
    expect(states).toEqual(["unverified", "checking", "connected"]);
    expect(m.getPublicModelConfig().connected).toBe(false);
  });
  it("rejects invalid connection configs before invoking the driver", () => {
    const driver = vi.fn();
    expect(() => m.testModelConnection({}, driver)).toThrow(/^MODEL_CONNECTION_INVALID_CONFIG$/);
    expect(driver).not.toHaveBeenCalled();
  });
});

it("preserves a saved profile soft target when an older settings form omits the field",()=>{
 const original={...profile,targetCompactWindowTokens:320_000};
 disk({...profile,schemaVersion:2,modelProfiles:[original], defaultModelProfileId:profile.id,targetCompactWindowTokens:480_000});
 expect(m.saveModelProfile({...profile,model:"renamed"}).settings.modelProfiles?.[0].targetCompactWindowTokens).toBe(320_000);
 expect(saved().targetCompactWindowTokens).toBe(480_000);
});

it("switches the default profile without replacing the independent global soft target",()=>{
 const a={...profile,targetCompactWindowTokens:320_000},b={...profile,id:"p2",model:"other",targetCompactWindowTokens:300_000};
 disk({...profile,schemaVersion:2,modelProfiles:[a,b],defaultModelProfileId:"p1",targetCompactWindowTokens:480_000});
 const switched=m.setDefaultModelProfile("p2");
 expect(switched.targetCompactWindowTokens).toBe(480_000);
 expect(m.resolveModelSettingsProfile(switched)).toMatchObject({profileTargetCompactTokens:300_000,targetCompactWindowTokens:480_000});
 expect(saved().targetCompactWindowTokens).toBe(480_000);
});

it("does not carry the priced default into an unpriced profile", () => {
  const settings = m.normalizeModelSettings({ modelProfiles: [profile] });
  const priced = { ...settings, meterRates: { input: 1, output: 2 } };
  expect(m.resolveModelSettingsProfile(priced, "p1").meterRates).toBeUndefined();
});

it("同一连接切换型号，摘要独立选用另一型号，写盘只有一个档案", async () => {
  const connection = { ...profile, model: "flash", availableModels: ["flash", "pro", "pro"] };
  const settings = m.saveModelSettings({ modelProfiles: [connection], defaultModelProfileId: "p1" });
  expect(choices(settings).map(p => p.model)).toEqual(["flash", "pro"]);
  const pro = settings.modelProfiles![1];
  expect(m.resolveModelSettingsProfile(settings, pro.id)).toMatchObject({ model: "pro", apiKey: profile.apiKey, baseUrl: profile.baseUrl });
  expect(settings.defaultModelProfileId).toBe("p1");
  const bound = m.saveModelProfile({ ...connection, summarizerProfileId: pro.id, apiKey: "rotated" }).settings;
  expect(bound.modelProfiles?.[1]).toMatchObject({ id: pro.id, apiKey: "rotated", model: "pro" });
  expect(bound.modelProfiles?.[0].summarizerProfileId).toBe(pro.id);
  expect(saved().modelProfiles).toHaveLength(1);
  expect(choices(m.normalizeModelSettings(saved())).map(p => p.id)).toEqual(["p1", pro.id]);
  expect(m.saveModelSettings({ modelProfiles: [pro] }).modelProfiles).toEqual([]);
});

it("旧 DeepSeek 连接直接提供 Flash 和 Pro，失效型号不回落到默认模型", async () => {
  const savedFlash = { ...profile, provider: "DeepSeek（深度求索）", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" };
  const catalog = m.normalizeModelSettings({ modelProfiles: [savedFlash], defaultModelProfileId: profile.id });
  expect(choices(catalog).map(p => p.model)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
  const id = catalog.modelProfiles![1].id;
  expect(m.resolveModelSettingsProfile(catalog, id).model).toBe("deepseek-v4-pro");
  expect(() => m.resolveModelSettingsProfile({ ...catalog, modelProfiles: [] }, id)).toThrow("MODEL_PROFILE_NOT_FOUND");
  expect(io.write).not.toHaveBeenCalled();
});

it.each([
  ["ChatGPT（OpenAI）", "https://api.openai.com/v1", "gpt-6.2-sol", "gpt-6.2-astra"],
  ["Claude（Anthropic）", "https://api.anthropic.com/v1", "claude-opus-5-5", "claude-sonnet-5-5"],
  ["GLM（智谱）", "https://open.bigmodel.cn/api/paas/v4/", "glm-5.3", "glm-5.2"],
])("旧连接 %s 从共享预设展开型号，保持原默认模型", (provider, baseUrl, model, other) => {
  const original = { ...profile, provider, baseUrl, model };
  const settings = m.normalizeModelSettings({ modelProfiles: [original], defaultModelProfileId: original.id });
  const choice = settings.modelProfiles!.find(item => item.model === other)!;
  expect(m.resolveModelSettingsProfile(settings, choice.id)).toMatchObject({ provider, baseUrl, model: other, apiKey: profile.apiKey });
  expect(m.resolveModelSettingsProfile(settings).model).toBe(model);
  const relay = m.normalizeModelSettings({ modelProfiles: [{ ...original, baseUrl: "https://relay.invalid" }] });
  expect(choices(relay).map(item => item.model)).toEqual([model]);
});

it.each([
  ["自定义端点（本地）", "http://localhost:11434", "ollama-native"],
  ["自定义端点（云端）", "https://relay.invalid/v1", "openai"],
  ["OpenRouter", "https://openrouter.ai/api/v1", "openai"],
  ["Gemini（Google 原生）", "https://generativelanguage.googleapis.com/v1beta", "google-genai"],
] as const)("中转和本地等连接 %s 的型号使用同一端点与协议", (provider, baseUrl, explicitTransport) => {
  const original = { ...profile, provider, baseUrl, explicitTransport, availableModels: ["fixture", "second"] };
  const settings = m.normalizeModelSettings({ modelProfiles: [original] });
  expect(choices(settings).map(item => item.model)).toEqual(["fixture", "second"]);
  expect(m.resolveModelSettingsProfile(settings, settings.modelProfiles![1].id)).toMatchObject({
    provider, baseUrl, explicitTransport, apiKey: profile.apiKey, model: "second",
  });
});

it("同一中转连接下摘要请求实际使用独立型号与原授权，主模型不变", async () => {
  const { createSecondaryModelTasks } = await import("../providers/secondary-model-tasks");
  const connection = { ...profile, availableModels: ["fixture", "small"] };
  const catalog = m.normalizeModelSettings({ modelProfiles: [connection], defaultModelProfileId: profile.id });
  const summaryId = catalog.modelProfiles![1].id;
  const settings = m.normalizeModelSettings({ ...catalog, modelProfiles: [{ ...connection, summarizerProfileId: summaryId }] });
  const request = vi.fn(async (input: Request | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    expect(new URL(req.url).origin).toBe("https://model.example");
    expect(req.headers.get("authorization")).toBe("Bearer fake-key");
    const body = await req.json();
    expect(body.model).toBe("small");
    expect(body.tools).toBeUndefined();
    return Response.json({ choices: [{ message: { content: "summary" }, finish_reason: "stop" }] });
  });
  vi.stubGlobal("fetch", request);
  try {
    const primary = m.resolveModelSettingsProfile(settings, profile.id);
    const tasks = createSecondaryModelTasks(primary, () => settings);
    expect(await tasks.summarize([{ role: "user", content: "example" }])).toBe("summary");
    expect(request).toHaveBeenCalledTimes(1);
    expect(primary.model).toBe("fixture");
  } finally { vi.unstubAllGlobals(); }
});

it("旧档案移除分类绑定，保留独立摘要和原模型", () => {
  const old = { ...profile, classifierProfileId: "old", summarizerProfileId: "small" };
  const loaded = m.normalizeModelSettings({ modelProfiles: [old, { ...profile, id: "small", model: "small" }] });
  expect(loaded.modelProfiles?.[0]).toMatchObject({ model: profile.model, summarizerProfileId: "small" });
  expect(JSON.stringify(loaded)).not.toContain("classifierProfileId");
});

it("本地连接为额外型号单独保存窗口，不复用主型号容量或保留已删除的型号", () => {
  const connection = { ...profile, provider:"自定义端点（本地）", baseUrl:"http://127.0.0.1:19876/v1", model:"flash",
    availableModels:["flash","pro","tiny"], contextWindowTokens:8192,
    modelWindows:{pro:16384, tiny:-1, removed:4096, flash:2048} };
  const result = m.saveModelSettings({ modelProfiles:[connection] });
  expect(choices(result).map(item => [item.model,item.contextWindowTokens])).toEqual([
    ["flash",8192],["pro",16384],["tiny",undefined],
  ]);
  expect(saved().modelProfiles[0].modelWindows).toEqual({pro:16384});
  expect(m.normalizeModelSettings(saved()).modelProfiles?.[1].contextWindowTokens).toBe(16384);
});

it("附加型号调整思考强度后重读仍生效，主型号不变，取消勾选后清理偏好", () => {
  const base = { ...profile, model: "flash", availableModels: ["flash", "pro"], reasoning: { mode: "off" as const } };
  const initial = m.saveModelSettings({ modelProfiles: [base], defaultModelProfileId: base.id });
  const pro = initial.modelProfiles![1];
  expect(() => m.saveModelProfile({ ...pro, reasoning: { mode: "on", effort: "high" } })).toThrow("MODEL_VARIANT_READ_ONLY");
  m.saveVariantReasoning(pro.id, { mode: "on", effort: "high" });
  expect(saved().modelProfiles).toHaveLength(1);
  const restored = m.normalizeModelSettings(saved());
  expect(m.resolveModelSettingsProfile(restored, pro.id).reasoning).toEqual({ mode: "on", effort: "high" });
  expect(m.resolveModelSettingsProfile(restored, base.id).reasoning).toEqual({ mode: "off" });
  m.saveModelProfile({ ...base, displayName: "edited" });
  expect(m.normalizeModelSettings(saved()).modelProfiles![1].reasoning).toEqual({ mode: "on", effort: "high" });
  m.saveModelProfile({ ...base, availableModels: ["flash"] });
  expect(saved().modelProfiles![0].modelReasoning).toBeUndefined();
  expect(choices(m.normalizeModelSettings(saved())).map(p => p.model)).toEqual(["flash"]);
});

it("同连接主型号互换后保留各自偏好，子代理拿到同一份解析结果，移除后拒绝旧路由", async () => {
  const { resolveSpecialistModelProfile } = await import("./agent-model-routing");
  const base = { ...profile, model: "flash", availableModels: ["flash", "pro"], reasoning: { mode: "off" as const } };
  const first = m.saveModelSettings({ modelProfiles: [base], defaultModelProfileId: base.id });
  const id = first.modelProfiles![1].id;
  m.saveVariantReasoning(id, { mode: "on", effort: "max" });
  const promoted = m.saveModelProfile({ ...base, model: "pro" }).settings;
  expect(choices(promoted).map(p => [p.model,p.reasoning])).toEqual([["pro",{mode:"on",effort:"max"}],["flash",{mode:"off"}]]);
  const restored = m.saveModelProfile(base).settings;
  const routes = { ...restored, specialistModelProfiles: { research: id } };
  expect(resolveSpecialistModelProfile(routes,"research","any")).toMatchObject({id,model:"pro",reasoning:{mode:"on",effort:"max"}});
  const removed = m.saveModelProfile({...base, availableModels:["flash"]}).settings;
  expect(() => resolveSpecialistModelProfile({...routes,modelProfiles:removed.modelProfiles},"research","any")).toThrow("AGENT_MODEL_PROFILE_NOT_FOUND");
  expect(() => m.resolveModelSettingsProfile(removed,id)).toThrow("MODEL_PROFILE_NOT_FOUND");
  const removedDefault = {...removed, defaultModelProfileId:id};
  expect(m.getDefaultModelProfile(removedDefault)).toBeUndefined();
  expect(() => m.resolveModelSettingsProfile(removedDefault)).toThrow("MODEL_PROFILE_NOT_FOUND");
});


it("each visible model has one fixed choice while an unpinned legacy connection follows its default", async () => {
  const { getAgentRoutingView, resolveAgentModelProfile } = await import("./agent-model-routing");
  const base = { ...profile, model: "flash", availableModels: ["flash","pro"] };
  const initial = m.saveModelSettings({ modelProfiles:[base], defaultModelProfileId:base.id });
  const ids = (s: ModelSettings) => Object.fromEntries(modelChoiceRows(s.modelProfiles!).map(({profile:p,bindingId}) => [p.model,bindingId]));
  const before = ids(initial);
  expect(before.flash).not.toBe(base.id);
  const granted = m.ensureSavedModelDestinationGeneration(before.pro);
  const rootGrant = m.ensureSavedModelDestinationGeneration(base.id);
  m.saveModelSettings({agentModelProfiles:{legacy:base.id,pinned:before.flash}});
  m.saveModelProfile({...base,model:"pro"});
  const after = m.normalizeModelSettings(saved());
  expect(ids(after)).toEqual(before);
  expect(getAgentRoutingView(after).profiles.map(p=>p.id)).toEqual([before.pro,before.flash]);
  expect(resolveAgentModelProfile(after,"legacy").model).toBe("pro");
  expect(resolveAgentModelProfile(after,"pinned").model).toBe("flash");
  expect(m.getSavedModelDestinationGeneration(before.pro)).toBe(granted);
  expect(m.getSavedModelDestinationGeneration(base.id)).not.toBe(rootGrant);
});

it.each(["chat", "companion", "summary"] as const)("keeps an explicitly selected model on its own connection when promoted: %s", async consumer => {
  const { resolveSpecialistModelProfile } = await import("./agent-model-routing");
  const { resolveSecondaryModel } = await import("./secondary-model-routing");
  const flash = { ...profile, model: "flash", availableModels: ["flash", "pro"], reasoning: { mode: "off" as const } };
  const other = { ...flash, id: "other", apiKey: "different-fake-key" };
  const setup = m.saveModelSettings({ modelProfiles: [other, flash], defaultModelProfileId: flash.id });
  const bound = setup.modelProfiles!.find(p => p.connectionId === flash.id && p.model === "pro")!.id;
  m.saveVariantReasoning(bound, { mode: "on", effort: "high" });
  m.saveModelSettings({ specialistModelProfiles: { research: bound } });
  m.saveModelProfile({ ...flash, model: "pro", summarizerProfileId: bound });
  const persisted = saved();
  expect(persisted.modelProfiles?.map(p => p.id)).toEqual([other.id, flash.id]);
  const promoted = m.normalizeModelSettings(persisted);
  const selected = consumer === "chat" ? m.resolveModelSettingsProfile(promoted, bound)
    : consumer === "companion" ? resolveSpecialistModelProfile(promoted, "research", "reasoning")
    : resolveSecondaryModel(promoted);
  expect(selected).toMatchObject({ model: "pro", apiKey: flash.apiKey, reasoning: { mode: "on", effort: "high" } });
  m.saveVariantReasoning(bound, { mode: "on", effort: "low" });
  expect(m.resolveModelSettingsProfile(m.normalizeModelSettings(saved()), bound).reasoning).toEqual({ mode: "on", effort: "low" });
  const demoted = m.saveModelProfile(flash).settings;
  expect(m.resolveModelSettingsProfile(demoted, bound)).toMatchObject({model:"pro",reasoning:{mode:"on",effort:"low"}});
  expect(m.resolveModelSettingsProfile(demoted).model).toBe("flash");
  expect(m.resolveModelSettingsProfile(demoted, flash.id).model).toBe("flash");
  expect(resolveSpecialistModelProfile(demoted, "unbound", "reasoning").model).toBe("flash");
});

it.each([false,true])("同一连接的 Pro 摘要请求使用已保存的思考强度（Pro 成为默认：%s）", async promoted => {
  const { createSecondaryModelTasks } = await import("../providers/secondary-model-tasks");
  const connection = { ...profile, provider:"DeepSeek（深度求索）", model:"deepseek-flash", reasoning:{mode:"off" as const},
    availableModels:["deepseek-flash","deepseek-v4-pro"] };
  const settings = m.saveModelSettings({modelProfiles:[connection],defaultModelProfileId:profile.id});
  const pro = settings.modelProfiles![1];
  m.saveVariantReasoning(pro.id,{mode:"on",effort:"max"});
  m.saveModelProfile({...connection,model:promoted ? pro.model : connection.model,summarizerProfileId:pro.id});
  const catalog = m.normalizeModelSettings(saved());
  const request = vi.fn(async (url: string | Request, init?: RequestInit) => {
    const req = url instanceof Request ? url : new Request(url,init);
    const body = await req.json();
    expect(body).toMatchObject({model:"deepseek-v4-pro",thinking:{type:"enabled"},reasoning_effort:"max"});
    return Response.json({choices:[{message:{role:"assistant",content:"ok"},finish_reason:"stop"}]});
  });
  vi.stubGlobal("fetch",request);
  try {
    const tasks = createSecondaryModelTasks(m.resolveModelSettingsProfile(catalog,profile.id),()=>catalog);
    expect(await tasks.summarize([{role:"user",content:"fixture"}])).toBe("ok");
    expect(request).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});

it("connection snapshots retain a removed fixed default without implying another model is active", () => {
  const base = { ...profile, model: "flash", availableModels: ["flash", "pro"] };
  const initial = m.saveModelSettings({ modelProfiles: [base], defaultModelProfileId: base.id });
  const pro = initial.modelProfiles!.find(item => item.connectionId === base.id && item.model === "pro")!;
  m.setDefaultModelProfile(pro.id);
  expect(m.getModelConnectionSnapshot().defaultProfileId).toBe(pro.id);
  m.saveModelProfile({ ...base, availableModels: ["flash"] });
  expect(m.loadModelSettings().defaultModelProfileId).toBe(pro.id);
  expect(m.getDefaultModelProfile()).toBeUndefined();
  expect(m.getModelConnectionSnapshot()).toMatchObject({
    defaultProfileId: pro.id,
    profiles: [{ profileId: base.id }],
  });
  m.setDefaultModelProfile(base.id);
  expect(m.getModelConnectionSnapshot().defaultProfileId).toBe(base.id);
});
