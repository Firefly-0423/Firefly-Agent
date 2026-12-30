import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

export const TINYASR_MODEL_REVISION = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";
export const MAX_TINYASR_MODEL_BYTES = 64 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const CODE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/i;
const HF = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/";
export interface TinyAsrPack {
  id: string; languages: string[]; file: string; bundled: boolean;
  url: string; bytes: number; sha256: string;
}
export interface TinyAsrCatalog { schema: 1; revision: string; packs: TinyAsrPack[] }
export type TinyAsrPackStatus = "bundled" | "missing-bundled" | "installed" | "not-installed";
function invalidCatalog(): never { throw new Error("Invalid TinyASR model catalog"); }

export async function loadTinyAsrCatalog(root: string): Promise<TinyAsrCatalog> {
  const c: TinyAsrCatalog = JSON.parse(await readFile(join(root, "model-catalog.json"), "utf8"));
  if (!c || c.schema !== 1 || c.revision !== TINYASR_MODEL_REVISION || !Array.isArray(c.packs) || !c.packs.length) invalidCatalog();
  const seen = new Set<string>();
  for (const p of c.packs) {
    if (!p || typeof p.id !== "string" || !CODE.test(p.id) || p.id.length > 48 || seen.has(p.id) || p.file !== p.id + ".tzf"
      || !Array.isArray(p.languages) || !p.languages.length || !p.languages.every(l => typeof l === "string" && l.length <= 48 && CODE.test(l))
      || typeof p.bundled !== "boolean" || !Number.isSafeInteger(p.bytes) || p.bytes < 1 || p.bytes > MAX_TINYASR_MODEL_BYTES
      || typeof p.sha256 !== "string" || !HASH.test(p.sha256)
      || p.url !== HF + c.revision + "/models/" + p.file + ".gz") invalidCatalog();
    seen.add(p.id);
  }
  return c;
}

/** Keep list/status/installation and recording resolved to precisely the same model. */
export function chooseTinyAsrPack(c: TinyAsrCatalog, language: string): TinyAsrPack | undefined {
  const options = c.packs.filter(p => p.languages.includes(language));
  return options.find(x => x.bundled) ?? options.find(x => x.id === language) ?? options[0];
}

async function regularInfo(path: string) {
  try { const st = await lstat(path, { bigint:true }); return st.isFile() ? st : undefined; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
}
export async function positiveFile(path: string): Promise<boolean> { return ((await regularInfo(path))?.size ?? 0n) > 0n; }
// Reuse evidence only within a single bounded recording. Across independent status checks
// or recordings Windows timestamps alone are not reliable enough to establish integrity.
export type VerifiedTinyAsrFiles = Map<string,string>;
const stamp = (s: NonNullable<Awaited<ReturnType<typeof regularInfo>>>) =>
  [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(":");
async function hasVerifiedFile(path: string, p: TinyAsrPack, signal?: AbortSignal, verified?: VerifiedTinyAsrFiles): Promise<boolean> {
  signal?.throwIfAborted();
  const file = await regularInfo(path);
  if (!file || file.size <= 0n || file.size > BigInt(MAX_TINYASR_MODEL_BYTES)) return false;
  const receipt = path + ".integrity.json", proof = await regularInfo(receipt);
  if (!proof || proof.size <= 0n || proof.size > 512n) return false;
  let text: string;
  try { text = await readFile(receipt, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
  let r: { gzip?: string; raw?: string; size?: number } | null;
  try { r = JSON.parse(text); } catch { return false; }
  if (!r || r.gzip !== p.sha256 || r.size !== Number(file.size) || typeof r.raw !== "string" || !HASH.test(r.raw)) return false;
  const fileStamp = stamp(file), receiptStamp = stamp(proof);
  const key = [fileStamp,receiptStamp,p.sha256,r.raw].join("|");
  if (verified?.get(path) === key) return true;
  verified?.delete(path);
  const h = createHash("sha256");
  try { for await (const chunk of createReadStream(path, { signal })) h.update(chunk); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
  const after = await regularInfo(path), afterReceipt = await regularInfo(receipt);
  if (!after || !afterReceipt || stamp(after) !== fileStamp || stamp(afterReceipt) !== receiptStamp || h.digest("hex") !== r.raw) return false;
  verified?.set(path,key);
  return true;
}
/** Bundled models are verified when staging/packaging. Optional downloads require a complete matching receipt. */
export async function inspectTinyAsrPack(root: string, cache: string, p: TinyAsrPack, signal?: AbortSignal, verified?: VerifiedTinyAsrFiles): Promise<TinyAsrPackStatus> {
  if (p.bundled) return await positiveFile(join(root, "models", p.file)) ? "bundled" : "missing-bundled";
  return await hasVerifiedFile(join(cache, p.file), p, signal, verified) ? "installed" : "not-installed";
}
