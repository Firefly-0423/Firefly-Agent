import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStorageContext, type StorageContext } from "../../base/storage/storage-context";
import { buildSkillCatalog, initSkills, listSkillsForUi, readExplicitlyEnabledSkills, rescanSkills, shippedSkillIds, skillRegistry } from "./index";
import { synchronizeManagedSkillDirectories } from "./testing/legacy-preset-sync.test-support";
import { migrateStagedExternalContent } from "../../base/storage/external-content-migration";
import { importPluginPackage } from "../../../plugins/v2/package/importer";
import { packPackage } from "../../../plugins/v2/package/pack";
import { createPluginStateStore } from "../../../plugins/v2/state/plugin-state-store";

const ports = vi.hoisted(() => ({ builtin: "", packaged: "" }));
vi.mock("electron", () => ({ app: { getPath: () => "", isPackaged: true } }));
vi.mock("../../base/storage/external-content-paths", async importOriginal => ({
  ...await importOriginal<typeof import("../../base/storage/external-content-paths")>(),
  getExternalContentPaths: () => ({ builtinSkillDirectory: ports.builtin, userSkillDirectories: [] }),
}));

const fixturesRoot = path.resolve(__dirname, "../../../..");
const release = path.join(fixturesRoot, "vendor", "firefly-skills");
const manifest = JSON.parse(fs.readFileSync(path.join(release, "skills-manifest.json"), "utf8")) as { skills: string[]; files: Record<string, string> };
let root: string, storage: StorageContext, userSkills: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "firefly-retired-presets-")));
  storage = createStorageContext({ kind: "test", applicationName: "Firefly-test", appData: root, userData: root,
    sessionData: path.join(root, "session"), logs: path.join(root, "logs"), isolationRoot: root });
  ports.builtin = path.join(root, "installation", "skills");
  ports.packaged = path.join(release, "skills");
  userSkills = path.join(storage.dataRoot, "skills");
});
afterEach(() => {
  for (const skill of skillRegistry.getAll()) skillRegistry.unregister(skill.id);
  fs.rmSync(root, { recursive: true, force: true });
});

function stockBuiltin(id: string) {
  fs.cpSync(path.join(fixturesRoot, "skills", id), path.join(ports.builtin, id), { recursive: true });
}
function installOldVendor() {
  synchronizeManagedSkillDirectories({ sourceDirectory: ports.packaged, userSkillsDir: userSkills, expectedIds: manifest.skills, expectedFileHashes: manifest.files });
}
function catalogIds() { return listSkillsForUi().map(skill => skill.id).sort(); }
function writeUserSkill(id: string) {
  const directory = path.join(userSkills, id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "SKILL.md"), "---\nname: " + id + "\ndescription: User-created instruction\n---\nPersonal instructions\n");
}

it("does not install old presets into a fresh profile or expose stale install defaults to the UI and model", async () => {
  stockBuiltin("diagram");
  await initSkills(storage);
  expect(catalogIds()).toEqual([]);
  for (const mode of ["work", "code"] as const)
    expect(buildSkillCatalog(skillRegistry.getEnabledForMode(mode))).toBe("");
  expect(fs.existsSync(path.join(userSkills, ".firefly-managed-skills.json"))).toBe(false);
  expect(fs.existsSync(path.join(userSkills, "pdf"))).toBe(false);
  expect(fs.existsSync(path.join(ports.builtin, "diagram", "SKILL.md"))).toBe(true);
});

it("suppresses proven unchanged managed copies but preserves actual local content and explicit enables", async () => {
  installOldVendor();
  stockBuiltin("diagram");
  stockBuiltin("plugin-development");
  fs.appendFileSync(path.join(userSkills, "docx", "SKILL.md"), "\nMy document rules\n");
  fs.appendFileSync(path.join(ports.builtin, "diagram", "SKILL.md"), "\nMy diagram rules\n");
  writeUserSkill("my-local-skill");
  const statePath = path.join(userSkills, ".firefly-managed-skills.json");
  const records = JSON.parse(fs.readFileSync(statePath, "utf8"));
  delete records["as-api-and-interface-design"]; // identical bytes without proof of app ownership
  fs.writeFileSync(statePath, JSON.stringify(records));
  const preferencesPath = path.join(storage.configRoot, "skills-enabled.json");
  fs.writeFileSync(preferencesPath, JSON.stringify({ pdf: true, "sp-writing-plans": false }));
  const settingsBefore = fs.readFileSync(preferencesPath);
  const stateBefore = fs.readFileSync(statePath);
  const overrides = { xlsx: { work: true }, "plugin-development": { code: true } };
  await initSkills(storage, undefined, () => overrides);
  expect(catalogIds()).toEqual(["as-api-and-interface-design", "diagram", "docx", "my-local-skill", "pdf", "plugin-development", "xlsx"]);
  const model = buildSkillCatalog(skillRegistry.getEnabledForMode("work", overrides));
  for (const id of ["my-local-skill", "docx", "xlsx"]) expect(model).toContain("- " + id + ":");
  expect(model).not.toContain("sp-brainstorming");
  expect([...shippedSkillIds()].sort()).toEqual(["diagram", "docx", "pdf", "plugin-development", "xlsx"]);
  expect(rescanSkills()).toBe(7);
  expect(fs.readFileSync(preferencesPath)).toEqual(settingsBefore);
  expect(fs.readFileSync(statePath)).toEqual(stateBefore);
  expect(fs.existsSync(path.join(userSkills, "sp-brainstorming", "SKILL.md"))).toBe(true);
});

it("does not take ownership or hide content if legacy provenance cannot be read", async () => {
  fs.mkdirSync(userSkills, { recursive: true });
  fs.cpSync(path.join(ports.packaged, "pdf"), path.join(userSkills, "pdf"), { recursive: true });
  fs.writeFileSync(path.join(userSkills, ".firefly-managed-skills.json"), "malformed");
  await initSkills(storage);
  expect(catalogIds()).toEqual(["pdf"]);
  expect(shippedSkillIds().has("pdf")).toBe(false);
  expect(fs.readFileSync(path.join(userSkills, ".firefly-managed-skills.json"), "utf8")).toBe("malformed");
});

it("keeps the imported package and the real Work/Code skill request clean across two synthetic upgrades", async () => {
  const installRoot = path.dirname(ports.builtin);
  const staging = path.join(root, ".Firefly.content-preserve");
  const installedSkill = path.join(userSkills, "diagram", "SKILL.md");
  const current = "---\nname: diagram\ndescription: My edited local diagram instructions\n---\nMY_DIAGRAM_RULE\n";
  fs.mkdirSync(path.dirname(installedSkill), { recursive: true });
  fs.writeFileSync(installedSkill, current);
  fs.writeFileSync(path.join(storage.configRoot, "skills-enabled.json"), JSON.stringify({ diagram: true }));
  const userOptions = () => ({});
  const migrate = () => migrateStagedExternalContent({
    isPackaged: true, manifestFile: storage.files.contentManifest, installRoot,
    promptDirectories: [path.join(storage.dataRoot, "prompts")], userSkillDirectories: [userSkills],
    explicitlyEnabledSkills: readExplicitlyEnabledSkills(storage, userOptions),
  });

  const packagePath = path.join(root, "separate-text-stats.ffplugin");
  expect(await packPackage(path.join(fixturesRoot, "examples", "text-stats"), packagePath, { hostVersion: "1.2.2" })).toMatchObject({ ok: true });
  const imported = await importPluginPackage(packagePath, { pluginsRoot: path.join(storage.dataRoot, "plugins"), hostVersion: "1.2.2" });
  if (!imported.ok) throw new Error(JSON.stringify(imported.errors));
  const { manifest: pluginManifest, installDir, contentSha256, sourceKind } = imported;
  await imported.commit();
  createPluginStateStore({ stateFile: storage.files.pluginState }).install({
    manifest: pluginManifest, installDir, contentSha256, sourceKind, origin: "local", enabled: false,
  });
  const pluginState = fs.readFileSync(storage.files.pluginState);
  const pluginCode = fs.readFileSync(path.join(installDir, pluginManifest.main));

  const guard = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request in extension-upgrade fixture"));
  try {
    const { buildAgentRunOptions } = await import("../../agent/runtime/build-options");
    const { resolveRunCapabilities } = await import("../../agent/runtime/run-capabilities");
    const toolRegistry = { getEnabled: () => [], getEnabledToolsForMode: () => [] };
    for (const revision of ["one", "two"]) {
      stockBuiltin("plugin-development"); // byte-exact discontinued preset
      stockBuiltin("diagram");              // same ID as the separately edited profile Skill
      fs.writeFileSync(path.join(ports.builtin, "diagram", revision + ".md"), "installation-only " + revision);
      migrate();                            // old installed trees recorded into a startup snapshot
      fs.mkdirSync(staging);
      fs.renameSync(ports.builtin, path.join(staging, "skills"));
      migrate();
      await initSkills(storage);
      expect(catalogIds()).toEqual(["diagram"]);
      expect(fs.readFileSync(installedSkill, "utf8")).toBe(current);
      expect(fs.existsSync(path.join(path.dirname(installedSkill), revision + ".md"))).toBe(false);
      expect(fs.existsSync(staging)).toBe(false);
      expect(fs.readdirSync(root).filter(name => name.startsWith(".Firefly.content-recovery-"))).toHaveLength(revision === "one" ? 1 : 2);
      expect(fs.readFileSync(storage.files.pluginState)).toEqual(pluginState);
      expect(fs.readFileSync(path.join(installDir, pluginManifest.main))).toEqual(pluginCode);
      expect(createPluginStateStore({ stateFile: storage.files.pluginState }).get(pluginManifest.id))
        .toMatchObject({ sourceKind: "local-package", enabled: false, contentSha256 });

      for (const mode of ["work", "code"] as const) {
        const { options } = await buildAgentRunOptions({
          sessionId: "extension-upgrade-" + mode + "-" + revision, mode, executionMode: mode,
          messages: [{ role: "user", content: "Inspect my local extension inventory." }],
        }, {
          loadModelSettings: () => ({ provider: "Local fixture", baseUrl: "https://private-fixture.invalid/v1", model: "fixture", apiKey: "fixture", contextWindowTokens: 4096 }),
          loadGeneralSettings: userOptions, loadUserProfile: () => ({}), toolRegistry, skillRegistry,
          resolveRunCapabilities: input => resolveRunCapabilities({ ...input, toolRegistry, skillRegistry }),
          buildSkillCatalog: entries => buildSkillCatalog(entries as ReturnType<typeof skillRegistry.getEnabled>),
          buildAutoInjectedSkillContext: () => "", buildEnvironmentContext: () => "", resolveSlashActivation: () => "",
          buildToneInjection: () => "", buildAlwaysOnContext: async () => "", buildRelationshipContext: async () => "",
          buildToolSystemPrompt: () => "", buildSoulSystemBasePrompt: () => "",
          normalizeChatMessages: messages => messages as never, chatRequestTimeoutMs: 1000,
        });
        expect(options.availableSkills?.map(skill => skill.id)).toEqual(["diagram"]);
        expect(options.toolSystemContent).toContain("- diagram: My edited local diagram instructions");
        expect(options.toolSystemContent).not.toContain("plugin-development");
      }
    }
    expect(guard).not.toHaveBeenCalled();
  } finally { guard.mockRestore(); }
});
