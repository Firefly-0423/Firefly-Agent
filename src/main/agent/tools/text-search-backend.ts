import * as fs from "node:fs/promises";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";

export type SearchDocument = { text: string };
export type SearchHit = readonly [number, number, number]; // document ordinal, line, UTF-16 column
export interface SearchHostOptions {
  native?: "auto" | "off";
  // files counts candidate documents, not open() calls. entries is a shared bound
  // on enumerated entries, directory opens, rule probes, content opens and final
  // verification work; bytes and time cover both capture and verification.
  limits?: { files?: number; entries?: number; bytes?: number; timeoutMs?: number }; // may only lower built-in limits
  /** Composition/test harness only. No executable, command line or paths from tool arguments. */
  application?: { isPackaged: boolean; getAppPath(): string; resources: string };
  onScanWork?(active: number): void; // host-only bounded materialization telemetry
  onHitCache?(): void; // coordinates reused; no backend selection on a coordinate-cache hit
  onCorpus?(stage: "materialized" | "revalidated"): void; // host-only telemetry
  onBackend?(backend: "native" | "async-node"): void; // selected on a miss; data handoff still requires a fresh owner
}
const cmp = (p: string) => (process.platform === "win32" ? path.normalize(p).toLowerCase() : path.normalize(p));
const inside = (p: string, r: string) =>
  cmp(p) === cmp(r) || cmp(p).startsWith(cmp(r).replace(/[\\/]$/, "") + path.sep);
async function nativePath(h: SearchHostOptions, deniedRoots: readonly string[]): Promise<string | null> {
  if (h.native === "off" || process.platform !== "win32") return null;
  try {
    let app = h.application;
    if (!app) {
      const e: typeof import("electron") = require("electron");
      if (!e.app?.getAppPath) return null;
      app = { isPackaged: e.app.isPackaged, getAppPath: () => e.app.getAppPath(), resources: process.resourcesPath };
    }
    const base = app.isPackaged ? app.resources : app.getAppPath();
    if (!path.isAbsolute(base)) return null;
    const bin = path.join(
      base,
      ...(app.isPackaged ? ["bin"] : ["native", "target", "text-search-stage"]),
      "firefly-text-search.exe",
    );
    const canonical = await fs.realpath(bin);
    if (cmp(canonical) !== cmp(bin) || deniedRoots.some((r) => inside(canonical, r))) return null;
    const stat = await fs.lstat(bin);
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 ? bin : null;
  } catch {
    return null;
  }
}
const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
};
async function nativeMatch(
  exe: string,
  docs: SearchDocument[],
  query: string,
  sensitive: boolean,
  max: number,
  signal: AbortSignal,
): Promise<SearchHit[]> {
  const needle = Buffer.from(query),
    chunks = [Buffer.from("FFS1"), u32(+sensitive), u32(max), u32(needle.length), u32(docs.length), needle];
  for (const d of docs) {
    const b = Buffer.from(d.text);
    chunks.push(u32(b.length), b);
  }
  const packet = Buffer.concat(chunks);
  if (packet.length > 20 * 1024 * 1024) throw Error("SEARCH_LIMIT");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], {
      cwd: path.dirname(exe),
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    });
    let data = "",
      done = false;
    const finish = (error?: Error, hits: SearchHit[] = []) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      error ? reject(error) : resolve(hits);
    };
    const abort = () => {
      child.kill();
      finish(Error("SEARCH_CANCELLED"));
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) return abort();
    child.on("error", () => finish(Error("NATIVE_SEARCH_FAILED")));
    child.stdin.on("error", () => {
      child.kill();
      finish(Error("NATIVE_SEARCH_FAILED"));
    });
    child.stdout.on("data", (piece: Buffer) => {
      data += piece.toString("ascii");
      if (data.length > 8192) {
        child.kill();
        finish(Error("NATIVE_SEARCH_FAILED"));
      }
    });
    child.on("close", (code) => {
      if (code !== 0) return finish(Error("NATIVE_SEARCH_FAILED"));
      const hits: SearchHit[] = [];
      for (const row of data.trim().split("\n").filter(Boolean)) {
        if (!/^\d+,\d+,\d+$/.test(row)) return finish(Error("NATIVE_SEARCH_FAILED"));
        const [doc, line, col] = row.split(",").map(Number);
        if (!Number.isSafeInteger(line) || doc >= docs.length || line < 1 || col < 1 || col > 501 || hits.length >= max)
          return finish(Error("NATIVE_SEARCH_FAILED"));
        hits.push([doc, line, col]);
      }
      finish(undefined, hits);
    });
    child.stdin.end(packet);
  });
}
// Only this constant host program executes. User text/patterns are structured-cloned data. A worker lets
// cancellation/timeout actually terminate regex evaluation instead of racing an uninterruptible main thread.
const workerCode = `const {workerData:d,parentPort}=require('node:worker_threads');
let hits=[]; let re;
try { re=new RegExp(d.query,d.sensitive?'':'i'); } catch { parentPort.postMessage({error:'INVALID_REGEX'}); }
if(re){outer:for(let i=0;i<d.docs.length;i++){const lines=d.docs[i].text.split('\\n');for(let j=0;j<lines.length;j++){if(lines[j].length>500)continue;
const m=re.exec(lines[j]);if(m){hits.push([i,j+1,m.index+1]);if(hits.length>=d.max)break outer;}}} parentPort.postMessage({hits});}`;
async function nodeMatch(
  docs: SearchDocument[],
  query: string,
  regex: boolean,
  sensitive: boolean,
  max: number,
  signal: AbortSignal,
): Promise<SearchHit[]> {
  if (!regex) {
    const needle = sensitive ? query : query.toLowerCase(),
      hits: SearchHit[] = [];
    let iter = 0;
    for (let i = 0; i < docs.length; i++) {
      const lines = docs[i].text.split("\n");
      for (let j = 0; j < lines.length; j++) {
        if ((++iter & 255) === 0) {
          await new Promise<void>((r) => setImmediate(r));
          signal.throwIfAborted();
        }
        const line = lines[j];
        if (line.length > 500) continue;
        const pos = (sensitive ? line : line.toLowerCase()).indexOf(needle);
        if (pos >= 0) {
          let col = pos;
          if (!sensitive && !/^[\x00-\x7F]*$/.test(line)) {
            let n = 0;
            col = 0;
            for (const ch of line) {
              if (n >= pos) break;
              n += ch.toLowerCase().length;
              col += ch.length;
            }
          }
          hits.push([i, j + 1, col + 1]);
          if (hits.length >= max) return hits;
        }
      }
    }
    return hits;
  }
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { docs: docs.map((d) => ({ text: d.text })), query, sensitive, max },
    });
    let done = false;
    const finish = (result: SearchHit[] | Error) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      void worker.terminate();
      result instanceof Error ? reject(result) : resolve(result);
    };
    const abort = () => finish(Error("SEARCH_CANCELLED"));
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", (m) => finish(m?.error ? Error("INVALID_REGEX") : m.hits));
    worker.once("error", () => finish(Error("SEARCH_FAILED")));
    worker.once("exit", () => finish(Error("SEARCH_FAILED")));
    if (signal.aborted) abort();
  });
}
export async function matchAuthorizedText(
  projectCurrent: () => SearchDocument[],
  q: string,
  regex: boolean,
  sensitive: boolean,
  max: number,
  signal: AbortSignal,
  h: SearchHostOptions,
  deniedRoots: readonly string[],
) {
  signal.throwIfAborted();
  const exe = regex ? null : await nativePath(h, deniedRoots);
  signal.throwIfAborted();
  h.onBackend?.(exe ? "native" : "async-node");
  // Resolve the trusted binary before opening the data gate. No await between the
  // fresh host projection and transfer to native stdin, regex worker, or literal matcher.
  const docs = projectCurrent();
  return exe ? nativeMatch(exe, docs, q, sensitive, max, signal)
             : nodeMatch(docs, q, regex, sensitive, max, signal);
}
