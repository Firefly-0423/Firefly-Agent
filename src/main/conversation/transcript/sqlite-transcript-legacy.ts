import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {legacySourceDigest} from "./sqlite-transcript-fixture";
import {plain} from "./sqlite-transcript-restore";

const leaves = ["transcript.jsonl", "snapshot.json"] as const;
type Leaf = typeof leaves[number];
type Fingerprint = {identity: string; sha256: string};
export type ArchiveManifest = {directory: string; files: Record<Leaf, Fingerprint | null>};
export const cleanupConflict = "TRANSCRIPT_LEGACY_CLEANUP_CONFLICT";
export const cleanupPending = "TRANSCRIPT_LEGACY_CLEANUP_PENDING";
export const isArchiveDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isIdentity = (value: unknown): value is string => typeof value === "string" && /^\d+:\d+:\d+$/.test(value);

// No case folding, reparse traversal or alternate streams. Normal archive
// names come from readdir and the generated session id, never an external path.
export function validArchiveId(id: string) {
  return id.length > 0 && !/[\\/:<>|?*"\x00-\x1f\x7f]/u.test(id) && !/[. ]$/.test(id)
    && (process.platform !== "win32" || !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(id));
}
function identity(stat: fs.BigIntStats) {
  if (stat.dev < 0n || stat.ino < 1n || stat.birthtimeNs < 1n) throw Error("TRANSCRIPT_PATH_NOT_OWNED");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
function directoryId(dir: string) {
  if (!plain(dir,true)) return undefined;
  return identity(fs.lstatSync(dir,{bigint:true}));
}
function source(file: string) {
  if (!plain(file,false)) return undefined;
  const before=fs.lstatSync(file,{bigint:true}), fd=fs.openSync(file,"r");
  try {
    const bytes=fs.readFileSync(fd), after=fs.fstatSync(fd,{bigint:true});
    const stable = (stat: fs.BigIntStats) => stat.isFile() && stat.nlink===1n && identity(stat)===identity(before)
      && stat.size===before.size && stat.ctimeNs===before.ctimeNs && stat.mtimeNs===before.mtimeNs;
    if (after.size!==BigInt(bytes.length) || !stable(after) || !stable(fs.lstatSync(file,{bigint:true})))
      throw Error("TRANSCRIPT_LEGACY_CHANGED");
    return {bytes, id:{identity:identity(after), sha256:createHash("sha256").update(bytes).digest("hex")}};
  } finally { fs.closeSync(fd); }
}
function archiveDir(root: string, session: string) {
  if (!validArchiveId(session)) throw Error("TRANSCRIPT_PATH_NOT_OWNED");
  return path.join(root,session);
}
export function archiveExists(root: string, session: string) {
  try {
    if (!plain(root,true)) return false;
    fs.lstatSync(archiveDir(root,session));
    return true;
  } catch(error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw Error(cleanupConflict);
  }
}
export function readLegacyArchive(root: string, session: string) {
  const dir=archiveDir(root,session), directory=directoryId(dir);
  if (!directory) return undefined;
  const log=source(path.join(dir,leaves[0])), checkpoint=source(path.join(dir,leaves[1]));
  if (directoryId(dir)!==directory) throw Error("TRANSCRIPT_LEGACY_CHANGED");
  if (!log && !checkpoint) return undefined;
  const jsonl=log?.bytes ?? Buffer.alloc(0), snapshot=checkpoint?.bytes;
  const manifest: ArchiveManifest = {directory, files:{"transcript.jsonl":log?.id ?? null,"snapshot.json":checkpoint?.id ?? null}};
  return {jsonl,snapshot,manifest,version:legacySourceDigest(jsonl,snapshot)};
}
export function checkedManifest(text: unknown): ArchiveManifest {
  const invalid = () => Error("TRANSCRIPT_LEDGER_INVALID");
  if (typeof text !== "string") throw invalid();
  const value = JSON.parse(text) as ArchiveManifest;
  if (!value || !isIdentity(value.directory) || !value.files || Object.keys(value.files).length !== leaves.length
      || !leaves.every(leaf=>{
        if (!Object.hasOwn(value.files,leaf)) return false;
        const fp=value.files[leaf];
        return fp === null || (!!fp && isIdentity(fp.identity) && isArchiveDigest(fp.sha256));
      }) || leaves.every(leaf=>!value.files[leaf])) throw invalid();
  return value;
}

/**
 * Cleanup is separately retryable from the committed SQL deletion. Missing
 * verified leaves are fine after an interrupted unlink. Unknown/replaced files
 * are never followed, removed, or used as input to a second import.
 */
export function finishLegacyDelete(root: string, session: string, expected: ArchiveManifest, assertPrimary: () => void) {
  const dir = archiveDir(root,session);
  const conflict = () => Error(cleanupConflict);
  assertPrimary();
  try {
    if (!plain(root,true)) return;
    const observed = directoryId(dir);
    if (!observed) return;
    if (observed !== expected.directory) throw conflict();
    const remaining = fs.readdirSync(dir);
    // Check the whole recognized set before unlinking the first leaf.
    for (const name of remaining) {
      if (!(leaves as readonly string[]).includes(name)
          || !isDeepStrictEqual(source(path.join(dir,name))?.id,expected.files[name as Leaf])) throw conflict();
    }
    for (const leaf of leaves) {
      if (!remaining.includes(leaf)) continue;
      assertPrimary();
      if (directoryId(dir)!==expected.directory
          || !isDeepStrictEqual(source(path.join(dir,leaf))?.id,expected.files[leaf])) throw conflict();
      fs.unlinkSync(path.join(dir,leaf));
    }
    assertPrimary();
    if (directoryId(dir)!==expected.directory) throw conflict();
    fs.rmdirSync(dir); // Never recursive; preserves unknown content even if it appeared mid-cleanup.
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = (error as Error).message;
    if (message === "TRANSCRIPT_PRIMARY_REQUIRED" || message === "TRANSCRIPT_LEGACY_OWNERSHIP_REQUIRED") throw error;
    if ([cleanupConflict,"TRANSCRIPT_LEGACY_CHANGED","TRANSCRIPT_PATH_NOT_OWNED"].includes(message) || code === "ENOTEMPTY")
      throw conflict();
    throw Error(cleanupPending);
  }
}
