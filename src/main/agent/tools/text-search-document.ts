import { existsSync } from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
// The only loaded module is relative to this app module, never to a searched file, PATH, or current directory.
// Compiled Electron uses JS. Node 24's source test runner can natively load the checked-in TypeScript sibling.
const moduleBase = path.resolve(__dirname, "../../knowledge/rag/document-text");
const workerProgram = `const {parentPort,workerData:d}=require('node:worker_threads');
(async()=>{const r=require('node:module').createRequire(d.modulePath);let m;if(d.modulePath.endsWith('.ts')){
globalThis.require=r;m=await import(require('node:url').pathToFileURL(d.modulePath).href);}else m=r(d.modulePath);
const text=await m.extractDocumentText(Buffer.from(d.bytes),d.ext);parentPort.postMessage({text});})().catch(()=>parentPort.postMessage({error:true}));`;
export async function extractSearchDocument(bytes: Buffer, ext: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const modulePath = existsSync(moduleBase + ".js") ? moduleBase + ".js" : moduleBase + ".ts";
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerProgram, {
      eval: true,
      workerData: { bytes, ext, modulePath },
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    let done = false;
    const finish = (text?: string) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      void worker.terminate();
      typeof text === "string" ? resolve(text) : reject(Error("DOCUMENT_NOT_AVAILABLE"));
    };
    const abort = () => finish();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) return abort();
    worker.once("message", (m) => finish(m?.text));
    worker.once("error", () => finish());
    worker.once("exit", () => finish());
  });
}
