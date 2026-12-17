import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import fingerprints from "./retired-skill-presets.json";

type RecordedTrees = Readonly<Record<string, readonly string[]>>;
const vendor: RecordedTrees = fingerprints.vendor;
const project: RecordedTrees = fingerprints.project;
const MAX_FILES = 200;
const MAX_BYTES = 8 * 1024 * 1024;

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function treeHash(files: [string, unknown][]): string {
  return sha256(JSON.stringify(files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

export function hasRetiredProjectPreset(id: string): boolean {
  return Object.hasOwn(project, id);
}

export function isLegacyManagedInventory(id: string, files: Readonly<Record<string, string>> | undefined): boolean {
  return !!files && Object.hasOwn(vendor, id) && vendor[id].includes(treeHash(Object.entries(files)));
}

/** No identity proof on read errors, unexpected nodes, links or a changed file set. Never changes the directory. */
export function matchesRetiredPreset(root: string, id: string, kind: "managed" | "project"): boolean {
  const pins = kind === "managed" ? vendor : project;
  if (!Object.hasOwn(pins, id)) return false;
  try {
    const absolute = path.resolve(root);
    let current = path.parse(absolute).root;
    for (const part of path.relative(current, absolute).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if (!fs.lstatSync(current).isDirectory()) return false;
    }
    const files: [string, string][] = [];
    let remaining = MAX_BYTES;
    let directories = 0;
    function walk(directory: string, inTree: string): boolean {
      if (++directories > MAX_FILES) return false;
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      if (!entries.length) return false;
      for (const entry of entries) {
        const relative = inTree + entry.name;
        const file = path.join(directory, entry.name);
        const stat = fs.lstatSync(file);
        if (stat.isDirectory()) {
          if (!walk(file, relative + "/")) return false;
        } else {
          if (!stat.isFile() || files.length >= MAX_FILES || stat.size > remaining) return false;
          const fd = fs.openSync(file, "r");
          try {
            const openStat = fs.fstatSync(fd);
            if (!openStat.isFile() || openStat.dev !== stat.dev || openStat.ino !== stat.ino || openStat.size !== stat.size) return false;
            const buffer = Buffer.alloc(stat.size + 1);
            if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== stat.size) return false;
            files.push([relative, sha256(buffer.subarray(0, stat.size))]);
            remaining -= stat.size;
          } finally { fs.closeSync(fd); }
        }
      }
      return true;
    }
    return walk(absolute, "") && pins[id].includes(treeHash(files));
  } catch { return false; }
}
