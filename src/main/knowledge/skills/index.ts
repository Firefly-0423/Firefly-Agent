// Skill startup and Main-only API. All profile-owned locations use the injected StorageContext.
import * as path from "path";
import { scanSkills, isExternalSkillId, externalSkillPlaceholder } from "./skill-scanner";
import { skillRegistry } from "./skill-registry";
import { registerSkillTools } from "./skill-tools";
import type { SkillEntry, SkillModeOverrides } from "./types";
import { logger, LogTag } from "../../base/logging/logger";
import { getExternalContentPaths, resolveSkillScanSources } from "../../base/storage/external-content-paths";
import { isLegacyManagedInventory, matchesRetiredPreset } from "../../base/storage/retired-skill-presets";
import { readLegacyManagedSkillState } from "./directory-install";
import { getStorageContext, type StorageContext } from "../../base/storage/storage-context";
import { AtomicJsonStore } from "../../base/storage/atomic-json-store";
import { ExternalSkillStateStore, assertExternalIdentity, verifyExternalInstallation } from "./external-state";
import { scanExternalSkills } from "./external-scan";
import type { ExternalHostSession, ExternalSkillRecord } from "./external-types";

interface SkillsContext {
  storage: StorageContext;
  state: ExternalSkillStateStore;
  expected: Map<string, string>;
  readModeOverrides: () => SkillModeOverrides;
  /** Retained legacy local presets still excluded from duplicate market installation. */
  retainedPresets: ReadonlySet<string>;
}
let context: SkillsContext | undefined;

// Before injection this was app.getPath("userData")/skills-enabled.json. StorageContext.configRoot
// is exactly profile.userData, and Main preflight applies that profile to Electron: no migration.
function enabledStore(storage: StorageContext): AtomicJsonStore<Record<string, boolean>> {
  return new AtomicJsonStore(path.join(storage.configRoot, "skills-enabled.json"), value => !!value && typeof value === "object"
    && !Array.isArray(value) && Object.values(value).every(entry => typeof entry === "boolean"));
}
function combineExplicitEnables(saved: Readonly<Record<string, boolean>>, readOverrides: () => SkillModeOverrides): ReadonlySet<string> | null {
  try {
    const ids = Object.entries(saved).filter(([, enabled]) => enabled).map(([id]) => id);
    for (const [id, modes] of Object.entries(readOverrides())) {
      if (modes.work === true || modes.code === true) ids.push(id);
    }
    return new Set(ids);
  } catch { return null; } // Uncertain preferences may not hide a preset.
}

export function readExplicitlyEnabledSkills(storage: StorageContext, readOverrides: () => SkillModeOverrides): ReadonlySet<string> | null {
  try { return combineExplicitEnables(enabledStore(storage).read({}), readOverrides); }
  catch { return null; }
}

function currentContext(): SkillsContext {
  if (!context) throw new Error("SKILL_STORAGE_NOT_INITIALIZED");
  return context;
}
function recordFingerprint(record: ExternalSkillRecord): string { return JSON.stringify({ ...record, enabled: false }); }

/** Recheck the current actual Main guard, complete provenance and every installed content digest. */
function verifiedExternalRecord(current: SkillsContext, skill: SkillEntry, requireEnabled: boolean): ExternalSkillRecord {
  current.state.assertWritable(current.storage);
  const record = current.state.read(skill.id);
  if (skill.external?.status !== "ready" || !record || record.status !== "committed"
    || current.expected.get(skill.id) !== recordFingerprint(record) || (requireEnabled && (!skill.enabled || !record.enabled))) throw new Error("SKILL_EXTERNAL_UNAVAILABLE");
  const directory = path.join(current.storage.dataRoot, "skills", skill.id, "content");
  if (skill.dirPath !== directory || skill.bodyPath !== path.join(directory, "SKILL.md")) throw new Error("SKILL_EXTERNAL_UNAVAILABLE");
  const proofs = verifyExternalInstallation(current.storage, record);
  for (const proof of proofs) assertExternalIdentity(proof, current.storage.dataRoot);
  // Detect a changed provenance record during verification, too.
  const after = current.state.read(skill.id);
  if (!after || JSON.stringify(after) !== JSON.stringify(record)) throw new Error("SKILL_EXTERNAL_UNAVAILABLE");
  return record;
}

function scanAndRegister(current: SkillsContext): number {
  const userSkillsDir = path.join(current.storage.dataRoot, "skills");
  const paths = { ...getExternalContentPaths(), userSkillDirectories: [userSkillsDir] };
  const saved = enabledStore(current.storage).read({});
  const explicitlyEnabled = combineExplicitEnables(saved, current.readModeOverrides);
  let managed: ReturnType<typeof readLegacyManagedSkillState> = {};
  try { managed = readLegacyManagedSkillState(userSkillsDir); } catch { /* Unknown origin: preserve the local entry. */ }
  const map = new Map<string, SkillEntry>(), retainedPresets = new Set<string>();
  for (const source of resolveSkillScanSources(paths)) for (const skill of scanSkills(source.directory, source.source)) {
    const builtin = source.source === "builtin";
    const previouslyManaged = !builtin && Object.hasOwn(managed, skill.id) && isLegacyManagedInventory(skill.id, managed[skill.id]);
    if (explicitlyEnabled && !explicitlyEnabled.has(skill.id) && (builtin || previouslyManaged)
      && matchesRetiredPreset(skill.dirPath, skill.id, builtin ? "project" : "managed")) continue;
    if (builtin || previouslyManaged) retainedPresets.add(skill.id);
    map.set(skill.id, skill);
  }
  current.retainedPresets = retainedPresets;
  for (const skill of scanExternalSkills(current.storage, current.state)) map.set(skill.id, skill);
  for (const skill of map.values()) {
    if (isExternalSkillId(skill.id)) {
      const record = current.state.read(skill.id);
      if (skill.external?.status === "ready" && record?.status === "committed") {
        const fingerprint = recordFingerprint(record), previous = current.expected.get(skill.id);
        if (previous !== undefined && previous !== fingerprint) map.set(skill.id, externalSkillPlaceholder(skill.id, path.join(current.storage.dataRoot, "skills", skill.id)));
        else current.expected.set(skill.id, fingerprint);
      }
    } else if (Object.hasOwn(saved, skill.id)) skill.enabled = saved[skill.id];
  }
  for (const id of skillRegistry.getAll().map(skill => skill.id)) if (!map.has(id)) skillRegistry.unregister(id);
  skillRegistry.setExternalAccessGate(skill => {
    try { verifiedExternalRecord(current, skill, true); return true; } catch { return false; }
  });
  for (const skill of map.values()) skillRegistry.register(skill);
  logger.info(LogTag.Skills, `loaded ${map.size} skills:`, Array.from(map.keys()).join(", ") || "(none)");
  return map.size;
}

/** Main must pass the same host object used by all external stores/services. No-host is read-only. */
export async function initSkills(
  storage: StorageContext = getStorageContext(),
  host?: ExternalHostSession,
  readModeOverrides: () => SkillModeOverrides = () => ({}),
  hostVersion?: string,
): Promise<void> {
  // Reset before reading the new profile, including a failed initialization.
  skillRegistry.setHostVersion(hostVersion);
  skillRegistry.setExternalAccessGate(() => false);
  for (const skill of skillRegistry.getAll()) skillRegistry.unregister(skill.id);
  context = { storage, state: new ExternalSkillStateStore(storage, host), expected: new Map(), readModeOverrides, retainedPresets: new Set() };
  scanAndRegister(context);
  registerSkillTools();
}

/** Persist first. Registry state never advertises a write which failed. */
export function setSkillEnabled(id: string, enabled: boolean): void {
  const current = currentContext(), skill = skillRegistry.getById(id);
  if (typeof id !== "string" || typeof enabled !== "boolean" || !skill) throw new Error("SKILL_ENABLE_ARGUMENT_INVALID");
  if (isExternalSkillId(id)) {
    const record = verifiedExternalRecord(current, skill, false);
    current.state.setEnabledOwned(id, record.transactionId, enabled);
  } else {
    const store = enabledStore(current.storage), saved = store.read({});
    store.write({ ...saved, [id]: enabled });
  }
  skillRegistry.setEnabled(id, enabled);
}

/** UI metadata is deliberately separate from runtime instruction authorization. */
export function listSkillsForUi() {
  return skillRegistry.getAll().filter(skill => !skill.hiddenFromUi).map(skill => ({
    id: skill.id, name: skill.name, description: skill.description, tools: skill.tools ?? [], enabled: skill.enabled,
    source: skill.source, version: skill.version, references: skill.references, external: skill.external,
  }));
}
export function rescanSkills(): number { return scanAndRegister(currentContext()); }
/** Legacy copies that are still visible and should not be offered twice. No new presets ship. */
export function shippedSkillIds(): ReadonlySet<string> {
  return new Set(context?.retainedPresets);
}
export { skillRegistry } from "./skill-registry";
export { buildAutoInjectedSkillContext, buildAutoInjectedSoulContext, buildSkillCatalog } from "./skill-catalog";
export { parseSlashCommand } from "./skill-commands";
