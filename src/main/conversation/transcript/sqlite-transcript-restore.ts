import fs from "node:fs";
import path from "node:path";
import {createHash, randomUUID} from "node:crypto";
import {AtomicJsonStore} from "../../base/storage/atomic-json-store";
import {fileSha256, publishColdDirectory} from "../../base/storage/cold-files";

export type RestoreStep = "before-backup" | "after-backup" | "after-publish" | "after-open";
export interface ColdTranscriptOptions {
  /** Live ownership, never a stored setting or an IPC claim. */
  assertPrimary: () => boolean;
  legacyDataRoot: string;
  /** Test-only interruption seam. Production does not supply one. */
  onRestoreStep?: (step: RestoreStep) => void;
}
export type Generation = {lineage: string; epoch: string; deletionFence: string};
type Intent = Generation & {id: string; digest: string; backup?: string};
export const dbLeaf = "events.sqlite";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;

function validIntent(value: unknown): value is Intent {
  const item = value as Intent;
  return !!item && typeof item === "object" && [item.lineage,item.epoch,item.deletionFence,item.id].every(id => typeof id === "string" && uuid.test(id))
    && typeof item.digest === "string" && digest.test(item.digest)
    && (item.backup === undefined || typeof item.backup === "string" && digest.test(item.backup));
}

export function plain(file: string, dir: boolean): boolean {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (stat.isSymbolicLink() || (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
      || path.relative(file,fs.realpathSync.native(file)) !== "") throw Error("TRANSCRIPT_PATH_NOT_OWNED");
  return true;
}

export function requirePrimary(dataRoot: string, options: ColdTranscriptOptions) {
  if (options.assertPrimary() !== true) throw Error("TRANSCRIPT_PRIMARY_REQUIRED");
  // There is not yet a production cross-directory mutex. A new directory lock does
  // not cover an older writer: never speculate about the old directory being idle.
  if (!path.isAbsolute(dataRoot) || !path.isAbsolute(options.legacyDataRoot)
      || path.relative(dataRoot, options.legacyDataRoot) !== "") throw Error("TRANSCRIPT_LEGACY_OWNERSHIP_REQUIRED");
}

/**
 * A directory is the unit of replacement; a rollback journal never changes owners.
 * Neither a stage nor an armed backup is accepted as an active generation by name alone.
 * The manifest unlink is the commit record. Until then, restart prefers the old DB.
 */
export function coldTranscriptRestore(
  base: string, assertPrimary: () => void, validateClosed: (file: string) => Generation,
  onStep?: (step: RestoreStep) => void,
) {
  const active = path.join(base,"active"), pending = path.join(base,"pending.json");
  const manifest = new AtomicJsonStore<Intent | null>(pending,validIntent);
  const stage = (id: string) => path.join(base,"stage-" + id);
  const previous = (id: string) => path.join(base,"previous-" + id);
  const live = path.join(active,dbLeaf);
  const invalid = () => Error("TRANSCRIPT_RESTORE_INVALID");
  function inspect(dir: string, hash: string) {
    const file = path.join(dir,dbLeaf);
    if (!plain(dir,true) || !plain(file,false) || fs.readdirSync(dir).some(name => name !== dbLeaf)
        || fileSha256(file) !== hash) throw invalid();
    return validateClosed(file);
  }
  const sameHistory = (left: Generation, right: Generation) =>
    left.lineage === right.lineage && left.deletionFence === right.deletionFence;
  function verifyOld(dir: string, item: Intent) {
    const old = inspect(dir,item.backup!);
    if (!sameHistory(old,item) || old.epoch !== item.epoch) throw invalid();
  }
  function discard(dir: string) {
    if (!plain(dir,true)) return;
    const file = path.join(dir,dbLeaf);
    if (plain(file,false)) fs.unlinkSync(file);
    fs.rmdirSync(dir); // never remove unknown files recursively
  }
  function prepare(bytes: Uint8Array, from: Generation) {
    assertPrimary();
    if (plain(pending,false)) throw Error("TRANSCRIPT_RESTORE_PENDING");
    const id = randomUUID(), dir = stage(id);
    const item = {lineage:from.lineage,epoch:from.epoch,deletionFence:from.deletionFence,id,digest:createHash("sha256").update(bytes).digest("hex")};
    fs.mkdirSync(dir,{mode:0o700});
    try {
      fs.writeFileSync(path.join(dir,dbLeaf),bytes,{flag:"wx",mode:0o600,flush:true});
      if (!sameHistory(inspect(dir,item.digest),from)) throw invalid();
      assertPrimary();
      manifest.write(item);
    } catch (error) {
      discard(dir);
      throw new Error("TRANSCRIPT_RESTORE_INVALID",{cause:error});
    }
  }
  function disarm() {
    assertPrimary();
    const bak = pending + ".bak";
    if (plain(bak,false)) fs.unlinkSync(bak);
    fs.unlinkSync(pending);
  }
  function recover(item: Intent) {
    assertPrimary();
    const prior = previous(item.id);
    if (plain(prior,true)) {
      verifyOld(prior,item);
      if (plain(active,true)) {
        // Crash after publication: the candidate may have a hot journal. Quarantine
        // it intact, never interpret it as the old generation or discard a sidecar.
        publishColdDirectory(active,stage(item.id));
      }
      publishColdDirectory(prior,active);
    }
    verifyOld(active,item);
    disarm();
  }

  function activate<T extends {close():void}>(open: (restoring: boolean) => T): T {
    assertPrimary();
    if (!plain(pending,false)) return open(false);
    const intent = manifest.read(null);
    if (!intent) throw invalid();
    if (intent.backup) {
      recover(intent);
      return open(false);
    }
    let armed: Intent | undefined, candidate: T | undefined;
    try {
      if (!sameHistory(inspect(stage(intent.id),intent.digest),intent)) throw invalid();
      if (!plain(active,true) || !plain(live,false)) throw invalid();
      const item = {...intent,backup:fileSha256(live)};
      verifyOld(active,item);
      assertPrimary();
      manifest.write(item);
      armed = item;
      onStep?.("before-backup");
      assertPrimary();
      publishColdDirectory(active,previous(item.id));
      onStep?.("after-backup");
      verifyOld(previous(item.id),item);
      assertPrimary();
      publishColdDirectory(stage(item.id),active);
      onStep?.("after-publish");
      if (!sameHistory(inspect(active,item.digest),item)) throw invalid();
      candidate = open(true);
      onStep?.("after-open");
      disarm();
      return candidate;
    } catch (error) {
      candidate?.close();
      if (armed) recover(armed);
      else disarm();
      throw error;
    }
  }
  return {activate,prepare};
}
