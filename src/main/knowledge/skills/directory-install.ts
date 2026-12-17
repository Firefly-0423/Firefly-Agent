import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertSkillPath } from "./skill-path-safety";

export type FileHashes = Record<string, string>;
type ManagedState = Record<string, FileHashes>;

export function validateManagedSourceDirectory(sourceDirectory: string, expectedIds: readonly string[],
  expectedFileHashes?: Readonly<Record<string, string>>): Map<string, FileHashes> {
  assertDirectory(sourceDirectory);
  const expected = new Set(expectedIds);
  if (expected.size !== expectedIds.length || [...expected].some(id => { try { assertName(id); return false; } catch { return true; } })) {
    throw new Error("SKILL_DIRECTORY_IDS_INVALID");
  }
  const entries = fs.readdirSync(sourceDirectory, { withFileTypes: true });
  if (entries.length !== expected.size || entries.some(entry => !expected.has(entry.name) || !entry.isDirectory())) {
    throw new Error("SKILL_DIRECTORY_IDS_MISMATCH");
  }
  const shipped = new Map<string, FileHashes>();
  for (const id of expectedIds) {
    const files = inventory(path.join(sourceDirectory, id));
    if (!files["SKILL.md"]) throw new Error("SKILL_DIRECTORY_BODY_MISSING");
    shipped.set(id, files);
  }
  if (expectedFileHashes) {
    const actual = [...shipped].flatMap(([id, files]) => Object.entries(files).map(([relative, digest]) => [`${id}/${relative}`, digest] as const));
    if (actual.length !== Object.keys(expectedFileHashes).length
      || actual.some(([relative, digest]) => expectedFileHashes[relative] !== digest)) {
      throw new Error("SKILL_DIRECTORY_HASH_MISMATCH");
    }
  }
  return shipped;
}

const stateName = ".firefly-managed-skills.json";

export function hash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function assertName(name: string): void {
  if (!name || name === "." || name === ".." || /[\\/:*?"<>|\x00-\x1f]/.test(name)
    || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new Error("SKILL_DIRECTORY_PATH_INVALID");
  }
}

export function assertDirectory(directory: string): void {
  assertSkillPath(directory);
  const info = fs.lstatSync(directory);
  if (info.isSymbolicLink()) throw new Error("SKILL_DIRECTORY_LINK");
  if (!info.isDirectory()) throw new Error("SKILL_DIRECTORY_NOT_DIRECTORY");
}

export function inventory(directory: string): FileHashes {
  assertDirectory(directory);
  const files: FileHashes = {};
  const seen = new Set<string>();
  function visit(current: string, prefix: string): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      assertName(entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const key = relative.toLowerCase();
      if (seen.has(key)) throw new Error("SKILL_DIRECTORY_DUPLICATE_PATH");
      seen.add(key);
      const file = path.join(current, entry.name);
      const info = fs.lstatSync(file);
      if (info.isSymbolicLink()) throw new Error("SKILL_DIRECTORY_LINK");
      if (info.isDirectory()) visit(file, relative);
      else if (info.isFile()) files[relative] = hash(fs.readFileSync(file));
      else throw new Error("SKILL_DIRECTORY_NOT_FILE");
    }
  }
  visit(directory, "");
  return files;
}

export function readLegacyManagedStateFile(file: string): ManagedState {
  assertSkillPath(file);
  if (!fs.existsSync(file)) return {};
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("SKILL_DIRECTORY_STATE_INVALID");
  const state: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!state || typeof state !== "object" || Array.isArray(state)
    || Object.entries(state).some(([id, files]) => {
      try { assertName(id); } catch { return true; }
      return !files || typeof files !== "object" || Array.isArray(files)
        || Object.entries(files).some(([relative, digest]) => {
          try { relative.split("/").forEach(assertName); } catch { return true; }
          return typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest);
        });
    })) throw new Error("SKILL_DIRECTORY_STATE_INVALID");
  return state as ManagedState;
}

export function readLegacyManagedSkillState(userSkillDirectory: string): ManagedState {
  return readLegacyManagedStateFile(path.join(userSkillDirectory, stateName));
}
