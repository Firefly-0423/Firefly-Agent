import * as crypto from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { AtomicJsonStore } from "./atomic-json-store";
import { hasRetiredProjectPreset, matchesRetiredPreset } from "./retired-skill-presets";

interface ContentManifest { prompts: Record<string, string>; skills: Record<string, string> }
export interface StagedContentMigrationInput {
  isPackaged: boolean; manifestFile: string; allowStagedMigration?: boolean;
  installRoot: string; promptDirectories: string[]; userSkillDirectories: string[];
  /** null means the old choices could not be read; preserve instead of assuming defaults. */
  explicitlyEnabledSkills?: ReadonlySet<string> | null;
}

// Startup can retry an interrupted installer handoff. Never stop startup for this cache.
export function migrateStagedExternalContent(input: StagedContentMigrationInput): void {
  if (input.isPackaged) {
    try {
      const handoff = path.join(input.installRoot, "..", ".Firefly.content-preserve");
      if (input.allowStagedMigration !== false && statIfPresent(handoff)) recoverHandoff(handoff, input);
      const snapshot: ContentManifest = {
        prompts: collectHashes(promptRoot(input)),
        skills: collectHashes(path.join(input.installRoot, "skills")),
      };
      new AtomicJsonStore<ContentManifest>(input.manifestFile, acceptsManifest).write(snapshot);
    } catch { /* Preserve startup availability; a subsequent launch can retry. */ }
  }
}

function promptRoot(input: StagedContentMigrationInput): string {
  const installed = path.join(input.installRoot, "prompts");
  return input.promptDirectories.find((candidate) => candidate === installed) ?? installed;
}
function previousSnapshot(input: StagedContentMigrationInput): ContentManifest | null {
  try {
    if (!fs.existsSync(input.manifestFile)) return null;
    const data = JSON.parse(fs.readFileSync(input.manifestFile, "utf8")) as Partial<ContentManifest>;
    if (!data || typeof data !== "object") return null;
    return {
      prompts: data.prompts && typeof data.prompts === "object" ? data.prompts : {},
      skills: data.skills && typeof data.skills === "object" ? data.skills : {},
    };
  } catch { return null; }
}

function recoverHandoff(handoff: string, input: StagedContentMigrationInput): void {
  if (!isLinkFree(handoff)) throw new Error("CONTENT_HANDOFF_UNSAFE");
  const before = fs.lstatSync(handoff, { bigint: true });
  if (!before.isDirectory()) throw new Error("CONTENT_HANDOFF_UNSAFE");
  const recorded = previousSnapshot(input);
  recoverPrompts(path.join(handoff, "prompts"), input.promptDirectories[0], recorded?.prompts, promptRoot(input));
  recoverSkillTrees(path.join(handoff, "skills"), input.userSkillDirectories[0], input.explicitlyEnabledSkills ?? null);

  const archive = path.join(path.dirname(handoff), ".Firefly.content-recovery-" + crypto.randomUUID());
  const verified = fs.lstatSync(handoff, { bigint: true });
  if (!verified.isDirectory() || verified.dev !== before.dev || verified.ino !== before.ino || statIfPresent(archive)) {
    throw new Error("CONTENT_HANDOFF_CHANGED");
  }
  // Same parent and volume: move the original tree intact. The archive is outside all live scan roots.
  fs.renameSync(handoff, archive);
  const archived = fs.lstatSync(archive, { bigint: true });
  if (archived.dev !== before.dev || archived.ino !== before.ino || statIfPresent(handoff)) throw new Error("CONTENT_ARCHIVE_UNVERIFIED");
}

function isPristine(relative: string, hash: string, recorded: Record<string, string> | undefined, installed: string): boolean {
  if (recorded) return recorded[relative] === hash;
  const current = path.join(installed, relative);
  return fs.existsSync(current) && digestFile(current) === hash;
}

function recoverPrompts(sourceRoot: string, destinationRoot: string, recorded: Record<string, string> | undefined, installedRoot: string): void {
  if (!destinationRoot || !fs.existsSync(sourceRoot)) return;
  if (!isLinkFree(sourceRoot) || !isLinkFree(destinationRoot)) throw new Error("CONTENT_HANDOFF_UNSAFE");
  for (const relative of enumerateFiles(sourceRoot)) {
    const source = path.join(sourceRoot, relative);
    const destination = path.join(destinationRoot, relative);
    if (statIfPresent(destination) || !isLinkFree(source) || !isLinkFree(destination)
      || isPristine(relative, digestFile(source), recorded, installedRoot)) continue;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  }
}

function recoverSkillTrees(sourceRoot: string, destinationRoot: string, optedIn: ReadonlySet<string> | null): void {
  if (!destinationRoot || !statIfPresent(sourceRoot)) return;
  if (!isLinkFree(sourceRoot) || !isLinkFree(destinationRoot)) throw new Error("CONTENT_HANDOFF_UNSAFE");
  const stagedSkills = fs.readdirSync(sourceRoot, { withFileTypes: true });
  for (const entry of stagedSkills) {
    const id = entry.name;
    // Imported marketplace Skills are managed by a separate, authenticated installation path.
    if (!entry.isDirectory() || /^external-/i.test(id)) continue;
    const source = path.join(sourceRoot, id);
    const destination = path.join(destinationRoot, id);
    // An existing path is a whole-tree decision: never mix files between releases or local Skill installs.
    if (statIfPresent(destination)) continue;
    if (optedIn && !optedIn.has(id) && hasRetiredProjectPreset(id) && matchesRetiredPreset(source, id, "project")) continue;
    const original = skillTreeFingerprint(source);
    if (original === undefined) continue; // Non-regular content remains in the independent original archive.
    fs.mkdirSync(destinationRoot, { recursive: true });
    const reservation = fs.mkdtempSync(path.join(path.dirname(destinationRoot), ".firefly-skill-recovery-"));
    const pending = path.join(reservation, "content");
    try {
      fs.cpSync(source, pending, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
      if (skillTreeFingerprint(pending) !== original || skillTreeFingerprint(source) !== original)
        throw new Error("CONTENT_SKILL_COPY_UNVERIFIED");
      if (!isLinkFree(destinationRoot)) throw new Error("CONTENT_HANDOFF_UNSAFE");
      if (!statIfPresent(destination)) fs.renameSync(pending, destination);
    } finally {
      // Only this invocation's unique, scratch reservation is removed; never the original handoff.
      fs.rmSync(reservation, { recursive: true, force: true });
    }
  }
}

function skillTreeFingerprint(root: string): string | undefined {
  if (!isLinkFree(root)) return undefined;
  const records: [string, string][] = [];
  const buffer = Buffer.alloc(64 * 1024);
  function walk(dir: string, prefix: string): boolean {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const current = path.join(dir, entry.name), relative = prefix + entry.name;
      const stat = fs.lstatSync(current);
      if (stat.isDirectory()) {
        records.push([relative + "/", ""]);
        if (!walk(current, relative + "/")) return false;
      } else if (stat.isFile()) {
        records.push([relative, digestFile(current, "sha256", buffer)]);
      } else return false;
    }
    return true;
  }
  return walk(root, "") ? JSON.stringify(records.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : undefined;
}

function statIfPresent(location: string): fs.Stats | undefined {
  try { return fs.lstatSync(location); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

function isLinkFree(location: string): boolean {
  const absolute = path.resolve(location);
  let current = path.parse(absolute).root;
  for (const part of path.relative(current, absolute).split(path.sep)) {
    current = path.join(current, part);
    if (statIfPresent(current)?.isSymbolicLink()) return false;
  }
  return true;
}

// A breadth-first walk preserves both hash insertion order and the original copy order.
function enumerateFiles(root: string): string[] {
  const directories = [root];
  const relatives: string[] = [];
  while (directories.length !== 0) {
    const directory = directories.shift()!;
    const children = fs.readdirSync(directory, { withFileTypes: true });
    for (const child of children) {
      const absolute = path.join(directory, child.name);
      if (child.isDirectory()) directories.push(absolute);
      else if (child.isFile()) relatives.push(path.relative(root, absolute).split(path.sep).join("/"));
    }
  }
  return relatives;
}
function collectHashes(root: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  if (fs.existsSync(root)) {
    for (const relative of enumerateFiles(root)) snapshot[relative] = digestFile(path.join(root, relative));
  }
  return snapshot;
}
function digestFile(location: string, algorithm = "sha1", buffer = Buffer.alloc(64 * 1024)): string {
  const digest = crypto.createHash(algorithm);
  const fd = fs.openSync(location, "r");
  try {
    let bytes: number;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0) digest.update(buffer.subarray(0, bytes));
    return digest.digest("hex");
  } finally { fs.closeSync(fd); }
}
function acceptsManifest(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
  const snapshot = candidate as Partial<ContentManifest>;
  return [snapshot.prompts, snapshot.skills].every((tree) => {
    if (tree === undefined) return true;
    return !!tree && typeof tree === "object" && !Array.isArray(tree)
      && Object.values(tree).every((hash) => typeof hash === "string");
  });
}
