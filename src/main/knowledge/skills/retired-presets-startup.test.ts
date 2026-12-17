import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStorageContext, type StorageContext } from "../../base/storage/storage-context";
import { buildSkillCatalog, initSkills, listSkillsForUi, rescanSkills, shippedSkillIds, skillRegistry } from "./index";
import { synchronizeManagedSkillDirectories } from "./testing/legacy-preset-sync.test-support";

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