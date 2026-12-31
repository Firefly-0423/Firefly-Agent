import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import { loadTinyAsrCatalog, chooseTinyAsrPack, inspectTinyAsrPack, MAX_TINYASR_MODEL_BYTES,
  type TinyAsrPack as Pack, type TinyAsrCatalog as Catalog } from "./tinyasr-model-catalog";
export type { TinyAsrPackStatus } from "./tinyasr-model-catalog";
export interface TinyAsrInstallOptions {
  signal?: AbortSignal;
  onProgress?: (p: { received: number; total: number }) => void;
}
const MAX_BYTES = MAX_TINYASR_MODEL_BYTES;
function choose(c: Catalog, language: string): Pack {
  const p = chooseTinyAsrPack(c, language);
  if (!p) throw new Error("Unknown TinyASR language");
  return p;
}
async function downloadBody(p: Pack, fetcher: typeof fetch, signal: AbortSignal): Promise<Readable> {
  let url = p.url;
  for (let hop = 0; hop <= 4; hop++) {
    const res = await fetcher(url, { signal, redirect: "manual", credentials: "omit" });
    if (res.status === 200 && res.body) return Readable.fromWeb(res.body);
    await res.body?.cancel();
    if (![301,302,303,307,308].includes(res.status)) throw new Error("TinyASR model download returned HTTP " + res.status);
    const target = res.headers.get("location");
    if (!target) throw new Error("Missing TinyASR model redirect");
    const u = new URL(target, url);
    // The pinned Hub URL redirects larger LFS files to Hugging Face's signed storage URL.
    if (u.protocol !== "https:" || u.port || u.username || u.password ||
      !(u.hostname === "huggingface.co" || /^(?:[a-z0-9-]+\.)+hf\.co$/.test(u.hostname))) {
      throw new Error("Unsupported TinyASR model redirect");
    }
    url = u.href;
  }
  throw new Error("Too many TinyASR model redirects");
}

function observe(update: (chunk: Buffer) => void): Transform {
  return new Transform({ transform(chunk: Buffer, _encoding, callback) {
    try { update(chunk); callback(null, chunk); } catch (e) { callback(e as Error); }
  } });
}

async function transfer(p: Pack, dir: string, fetcher: typeof fetch, opts: TinyAsrInstallOptions): Promise<void> {
  const timeout = AbortSignal.timeout(20 * 60_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  signal.throwIfAborted();
  await mkdir(dir, { recursive: true });
  const dest = join(dir, p.file), temp = dest + "." + randomUUID() + ".part", proof = temp + ".json";
  const gzipHash = createHash("sha256"), rawHash = createHash("sha256");
  let received = 0, size = 0;
  try {
    const body = await downloadBody(p, fetcher, signal);
    await pipeline(body, observe(chunk => {
      received += chunk.length;
      if (received > p.bytes) throw new Error("TinyASR model exceeds catalog size");
      gzipHash.update(chunk);
      opts.onProgress?.({received, total: p.bytes});
    }), createGunzip(), observe(chunk => {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error("TinyASR extracted model exceeds size limit");
      rawHash.update(chunk);
    }), createWriteStream(temp, {flags:"wx", mode:0o600}), {signal});
    if (!size || received !== p.bytes || gzipHash.digest("hex") !== p.sha256) throw new Error("TinyASR model integrity mismatch");
    await writeFile(proof, JSON.stringify({gzip:p.sha256, raw:rawHash.digest("hex"), size}), {flag:"wx", mode:0o600});
    signal.throwIfAborted();
    // Readers can only see the final .tzf after a complete and verified stream.
    await rename(proof, dest + ".integrity.json");
    await rename(temp, dest);
  } finally {
    await Promise.all([rm(temp, {force:true}), rm(proof, {force:true})]);
  }
}

/** Main-process service. Constructing, listing or checking a pack never uses
 * the network. Only invoke install directly from an explicit user selection. */
export function createTinyAsrModelDownloads(deps: {
  resourceRoot: string; userData: string; fetcher?: typeof fetch;
}) {
  const active = new Set<string>();
  const modelDir = (c: Catalog) => join(deps.userData, "asr", "tinyasr", c.revision, "models");
  const inspect = (c: Catalog, p: Pack, signal?: AbortSignal) => inspectTinyAsrPack(deps.resourceRoot, modelDir(c), p, signal);
  return {
    async list() {
      const c = await loadTinyAsrCatalog(deps.resourceRoot);
      return [...new Set(c.packs.flatMap(p => p.languages))].map(language => {
        const p = choose(c, language);
        return {language, packId:p.id, bundled:p.bundled, bytes:p.bytes};
      });
    },
    async status(language: string) {
      const c = await loadTinyAsrCatalog(deps.resourceRoot);
      return inspect(c, choose(c,language));
    },
    async install(language: string, options: TinyAsrInstallOptions = {}): Promise<"bundled"|"installed"> {
      options.signal?.throwIfAborted();
      const c = await loadTinyAsrCatalog(deps.resourceRoot), p = choose(c,language);
      if (active.has(p.id)) throw new Error("TinyASR model download already in progress");
      active.add(p.id);
      try {
        const status = await inspect(c, p, options.signal);
        options.signal?.throwIfAborted();
        if (status === "installed" || status === "bundled") return status;
        if (status === "missing-bundled") throw new Error("Missing bundled TinyASR model");
        await transfer(p, modelDir(c), deps.fetcher ?? fetch, options);
        return "installed";
      } finally { active.delete(p.id); }
    },
  };
}
