import * as crypto from "node:crypto";
import * as fs from "node:fs";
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
      if (input.allowStagedMigration !== false && fs.existsSync(handoff) && !recoverHandoff(handoff, input)) return;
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
function recoverHandoff(handoff: string, input: StagedContentMigrationInput): boolean {
  const recorded = previousSnapshot(input);
  const installedPrompts = promptRoot(input);
  const installedSkills = path.join(input.installRoot, "skills");
  recoverTree(path.join(handoff, "prompts"), input.promptDirectories[0], recorded?.prompts, installedPrompts);
  const complete = recoverTree(path.join(handoff, "skills"), input.userSkillDirectories[0], recorded?.skills, installedSkills, input.explicitlyEnabledSkills);
  if (complete) fs.rmSync(handoff, { recursive: true, force: true });
  return complete;
}
function isPristine(relative: string, hash: string, recorded: Record<string, string> | undefined, installed: string): boolean {
  if (recorded) return recorded[relative] === hash;
  const current = path.join(installed, relative);
  return fs.existsSync(current) && digestFile(current) === hash;
}
function recoverTree(
  sourceRoot: string, destinationRoot: string, recorded: Record<string, string> | undefined, installedRoot: string,
  explicitlyEnabledSkills?: ReadonlySet<string> | null,
): boolean {
  if (!destinationRoot || !fs.existsSync(sourceRoot)) return true;
  if (explicitlyEnabledSkills !== undefined && (!isLinkFree(sourceRoot) || !isLinkFree(destinationRoot))) return false;
  const retiredActions = new Map<string, "drop-stock" | "preserve">();
  let complete = true;
  if (explicitlyEnabledSkills !== undefined) {
    for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
      if (!hasRetiredProjectPreset(entry.name)) continue;
      if (!entry.isDirectory()) { complete = false; continue; }
      const stock = explicitlyEnabledSkills && !explicitlyEnabledSkills.has(entry.name)
        && matchesRetiredPreset(path.join(sourceRoot, entry.name), entry.name, "project");
      retiredActions.set(entry.name, stock ? "drop-stock" : "preserve");
      // If copying would miss a non-regular entry, leave the handoff for recovery rather than removing it.
      if (!stock && !onlyRegularContent(path.join(sourceRoot, entry.name))) complete = false;
    }
  }
  for (const relative of enumerateFiles(sourceRoot)) {
    const source = path.join(sourceRoot, relative);
    const destination = path.join(destinationRoot, relative);
    const action = retiredActions.get(relative.split("/")[0]);
    if (action === "drop-stock") continue;
    if (action === "preserve" && (!isLinkFree(source) || !isLinkFree(destination))) { complete = false; continue; }
    if (fs.existsSync(destination)) {
      if (action === "preserve" && digestFile(destination) !== digestFile(source)) complete = false;
      continue; // Never overwrite the user's existing version.
    }
    if (action !== "preserve" && isPristine(relative, digestFile(source), recorded, installedRoot)) continue;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  }
  return complete;
}

function isLinkFree(location: string): boolean {
  const absolute = path.resolve(location);
  let current = path.parse(absolute).root;
  for (const part of path.relative(current, absolute).split(path.sep)) {
    current = path.join(current, part);
    try { if (fs.lstatSync(current).isSymbolicLink()) return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  }
  return true;
}

function onlyRegularContent(root: string): boolean {
  return fs.readdirSync(root, { withFileTypes: true }).every(entry =>
    entry.isFile() || (entry.isDirectory() && onlyRegularContent(path.join(root, entry.name))));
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
function digestFile(location: string): string {
  const digest = crypto.createHash("sha1");
  return digest.update(fs.readFileSync(location)).digest("hex");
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
