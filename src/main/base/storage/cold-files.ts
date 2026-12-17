import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Same-volume, quiescent offline publication. Never remove or overwrite a live destination. */
export function publishColdDirectory(staged: string, target: string): void {
  const source = fs.lstatSync(staged);
  if (!source.isDirectory() || source.isSymbolicLink() || path.relative(staged, fs.realpathSync.native(staged)) !== ""
      || path.relative(path.dirname(target), fs.realpathSync.native(path.dirname(target))) !== ""
      || source.dev !== fs.statSync(path.dirname(target)).dev)
    throw Error("COLD_DIRECTORY_INVALID");
  try { fs.lstatSync(target); throw Error("COLD_DIRECTORY_OCCUPIED"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  fs.renameSync(staged, target);
}

export function fileSha256(file: string): string {
  const descriptor = fs.openSync(file, "r");
  try {
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024);
    for (let count; (count = fs.readSync(descriptor, buffer)) > 0;) digest.update(buffer.subarray(0, count));
    return digest.digest("hex");
  } finally { fs.closeSync(descriptor); }
}
