
/** Historical installer implementation, used only to produce and verify pre-upgrade test fixtures. */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assertSkillPath } from "../skill-path-safety";
import { assertDirectory, assertName, hash, inventory, readLegacyManagedStateFile as readState, validateManagedSourceDirectory, type FileHashes } from "../directory-install";

type ManagedState = Record<string, FileHashes>;
const stateName = ".firefly-managed-skills.json";
export interface DirectoryInstallOptions {
  sourceDirectory: string;
  userSkillsDir: string;
  expectedIds: readonly string[];
  expectedFileHashes?: Readonly<Record<string, string>>;
}

export interface DirectoryInstallResult {
  installed: string[];
  updated: string[];
  preserved: string[];
}

function sameFiles(left: FileHashes, right: FileHashes): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => left[key] === right[key]);
}

function matchesShippedFiles(installed: FileHashes, shipped: FileHashes): boolean {
  return Object.entries(shipped).every(([relative, digest]) => installed[relative] === digest)
    && Object.keys(installed).every(relative => relative in shipped || relative.endsWith(".pre-firefly.bak"));
}

function exists(location: string): boolean {
  try { fs.lstatSync(location); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function writeState(file: string, state: ManagedState): void {
  assertSkillPath(file);
  const temporary = `${file}.update-${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx" });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function copyTree(source: string, destination: string): void {
  assertDirectory(source);
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    assertName(entry.name);
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    const info = fs.lstatSync(from);
    if (info.isSymbolicLink()) throw new Error("SKILL_DIRECTORY_LINK");
    if (info.isDirectory()) copyTree(from, to);
    else if (info.isFile()) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    else throw new Error("SKILL_DIRECTORY_NOT_FILE");
  }
}

/** Copy into a newly reserved directory; existing roots (including empty ones) are never adopted. */
export function copyManagedSkillTreeExclusive(source: string, destination: string): void {
  assertDirectory(source);
  // Complete source validation happens before creating the destination.
  inventory(source);
  assertSkillPath(destination);
  fs.mkdirSync(destination);
  copyTree(source, destination);
}

function replaceTree(target: string, stage: string, backup: string | null): void {
  if (backup) fs.renameSync(target, backup);
  try { fs.renameSync(stage, target); }
  catch (error) {
    if (backup) fs.renameSync(backup, target);
    throw error;
  }
}

/** Synchronize only recognized managed directories. Unknown or user-edited files are never overwritten. */
export function synchronizeManagedSkillDirectories(options: DirectoryInstallOptions): DirectoryInstallResult {
  const { sourceDirectory, userSkillsDir, expectedIds } = options;
  const shipped = validateManagedSourceDirectory(sourceDirectory, expectedIds, options.expectedFileHashes);

  assertSkillPath(userSkillsDir);
  fs.mkdirSync(userSkillsDir, { recursive: true });
  const statePath = path.join(userSkillsDir, stateName);
  let state = readState(statePath);
  const result: DirectoryInstallResult = { installed: [], updated: [], preserved: [] };
  const stagingRoot = path.join(path.dirname(userSkillsDir), "skills-managed-staging");
  const backupRoot = path.join(path.dirname(userSkillsDir), "skills-managed-backups");
  assertSkillPath(stagingRoot);
  assertSkillPath(backupRoot);
  for (const id of expectedIds) {
    const source = path.join(sourceDirectory, id);
    const target = path.join(userSkillsDir, id);
    const sourceFiles = shipped.get(id)!;
    if (exists(target)) {
      assertDirectory(target);
      const actual = inventory(target);
      if (!state[id]) {
        result.preserved.push(id);
        continue;
      }
      if (!sameFiles(actual, state[id])) {
        result.preserved.push(id);
        continue;
      }
      if (matchesShippedFiles(actual, sourceFiles)) continue;
    }
    fs.mkdirSync(stagingRoot, { recursive: true });
    fs.mkdirSync(backupRoot, { recursive: true });
    const stage = path.join(stagingRoot, `${id}-${randomUUID()}`);
    const backup = exists(target) ? path.join(backupRoot, `${id}-${randomUUID()}`) : null;
    try {
      if (backup) {
        copyTree(target, stage);
        for (const relative of Object.keys(state[id])) {
          if (relative.endsWith(".pre-firefly.bak")) continue;
          const installed = path.join(stage, ...relative.split("/"));
          if (!fs.existsSync(installed)) continue;
          const previous = fs.readFileSync(installed);
          const next = sourceFiles[relative];
          if (next !== hash(previous)) {
            const prior = `${installed}.pre-firefly.bak`;
            if (!fs.existsSync(prior)) fs.copyFileSync(installed, prior, fs.constants.COPYFILE_EXCL);
            fs.rmSync(installed);
          }
        }
        copyMissingSourceFiles(source, stage);
      } else copyTree(source, stage);
      const staged = inventory(stage);
      if (Object.entries(sourceFiles).some(([relative, digest]) => staged[relative] !== digest)) {
        throw new Error("SKILL_DIRECTORY_SOURCE_CHANGED");
      }
      const nextState = { ...state, [id]: staged };
      replaceTree(target, stage, backup);
      try { writeState(statePath, nextState); }
      catch (error) {
        if (backup) {
          const failed = path.join(stagingRoot, `${id}-failed-${randomUUID()}`);
          fs.renameSync(target, failed);
          fs.renameSync(backup, target);
          fs.rmSync(failed, { recursive: true, force: true });
        } else fs.rmSync(target, { recursive: true, force: true });
        throw error;
      }
      state = nextState;
      (backup ? result.updated : result.installed).push(id);
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  }
  return result;
}

function copyMissingSourceFiles(source: string, stage: string): void {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(stage, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      copyMissingSourceFiles(from, to);
    } else if (entry.isFile()) {
      if (!fs.existsSync(to)) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    } else throw new Error("SKILL_DIRECTORY_LINK");
  }
}
