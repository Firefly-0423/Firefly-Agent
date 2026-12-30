import { spawn } from "node:child_process";
import path from "node:path";
import { getStorageContext } from "../../../base/storage/storage-context";
import { assertRuntimePathsOwned } from "../../../base/identity/runtime-profile";
import { TinyAsrFailure, type LocalRecognition } from "./tinyasr-stream";

import { TINYASR_MODEL_REVISION, loadTinyAsrCatalog, chooseTinyAsrPack, inspectTinyAsrPack, positiveFile, type VerifiedTinyAsrFiles } from "./tinyasr-model-catalog";
export { TINYASR_MODEL_REVISION } from "./tinyasr-model-catalog";
export interface TinyAsrPaths { root: string; cache: string; }
export async function resolveTinyAsrPaths(): Promise<TinyAsrPaths & { userData: string }> {
  if (process.platform !== "win32" || process.arch !== "x64") throw new TinyAsrFailure("native_unavailable");
  const { app } = await import("electron");
  const resources = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "resources");
  const storage = getStorageContext();
  const cache = path.join(storage.dataRoot, "asr", "tinyasr", TINYASR_MODEL_REVISION, "models");
  assertRuntimePathsOwned(storage.profile, [cache]);
  return { root: path.join(resources, "bin", "tinyasr"), cache, userData: storage.dataRoot };
}
interface Plan extends TinyAsrPaths { exe: string; pack: string; packSpec: string; }
export async function planRecognition(paths: TinyAsrPaths, language: string, signal?: AbortSignal, verified?: VerifiedTinyAsrFiles): Promise<Plan> {
  const exe = path.join(paths.root, "firefly-tinyasr.exe");
  const models = path.join(paths.root, "models");
  if (!await positiveFile(exe) || !await positiveFile(path.join(models, "silero_vad.onnx"))) throw new TinyAsrFailure("native_unavailable");
  const catalog = await loadTinyAsrCatalog(paths.root).catch(() => { throw new TinyAsrFailure("native_unavailable"); });
  const status = async (code: string) => {
    const pack = chooseTinyAsrPack(catalog, code);
    if (!pack) throw new TinyAsrFailure("unsupported_language");
    return { pack, state: await inspectTinyAsrPack(paths.root, paths.cache, pack, signal, verified) };
  };
  if (language === "auto") {
    if (!await positiveFile(path.join(models, "tinylid.bin"))) throw new TinyAsrFailure("native_unavailable");
    for (const code of ["zh", "en"]) {
      if ((await status(code)).state !== "bundled") throw new TinyAsrFailure("model_missing");
    }
    const yue = await status("yue");
    return { ...paths, exe, pack: "auto", packSpec: yue.state === "installed" ? "auto-yue" : "auto" };
  }
  const { pack, state } = await status(language);
  if (state !== "bundled" && state !== "installed") throw new TinyAsrFailure("model_missing");
  return { ...paths, exe, pack: pack.file, packSpec: state + ":" + pack.file };
}
// The helper is a single local child. No shell, redirected logs, temp audio, or environment-provided executable.
export function decodePcm(plan: Plan, language: string, pcm: Buffer, signal: AbortSignal): Promise<string> {
  if (signal.aborted) return Promise.reject(new TinyAsrFailure("cancelled"));
  return new Promise((resolve, reject) => {
    const child = spawn(plan.exe, ["--language", language, "--optional-models", plan.cache, "--pack", plan.packSpec],
      { shell: false, windowsHide: true, env: { SystemRoot: process.env.SystemRoot }, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let bytes = 0, done = false, inputFailed = false;
    const finish = (error?: TinyAsrFailure) => {
      if (done) return; done = true;
      clearTimeout(deadline); signal.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(Buffer.concat(chunks).toString("utf8"));
      chunks.length = 0;
    };
    const abort = () => { child.kill(); finish(new TinyAsrFailure("cancelled")); };
    const deadline = setTimeout(() => { child.kill(); finish(new TinyAsrFailure("service_error")); }, 30_000);
    deadline.unref?.(); signal.addEventListener("abort", abort, { once: true });
    child.once("error", () => finish(new TinyAsrFailure("native_unavailable")));
    child.stdin.on("error", () => { inputFailed = true; }); // Keep the authoritative exit code from close.
    child.stdout.on("error", () => { child.kill(); finish(new TinyAsrFailure("service_error")); });
    child.stdout.on("data", (data: Buffer) => {
      if (done) return;
      bytes += data.length;
      if (bytes > 128_000) { child.kill(); finish(new TinyAsrFailure("limit")); } else chunks.push(data);
    });
    child.once("close", code => finish(code === 0 && !inputFailed ? undefined : new TinyAsrFailure(code === 3 ? "model_missing" : code === 2 ? "invalid_audio" : "service_error")));
    child.stdin.end(pcm);
  });
}
export function nativeRecognition(resolvePaths: () => Promise<TinyAsrPaths> = resolveTinyAsrPaths): LocalRecognition {
  let ready: Plan | undefined;
  const verified: VerifiedTinyAsrFiles = new Map();
  return {
    check: async (lang, signal) => {
      verified.clear();
      ready = await planRecognition(await resolvePaths(), lang, signal, verified);
    },
    recognize: async (lang, pcm, signal) => {
      if (!ready) throw new TinyAsrFailure("native_unavailable");
      // Revalidate metadata before decoding (the model may have changed during capture).
      return decodePcm(await planRecognition(ready, lang, signal, verified), lang, pcm, signal);
    },
  };
}
