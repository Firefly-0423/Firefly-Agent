import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { TinyAsrFailure, type LocalRecognition } from "./tinyasr-stream";

export const TINYASR_MODEL_REVISION = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";
const validTag = (value: unknown): value is string => typeof value === "string" && value.length <= 48 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(value);
const validFile = (v: unknown): v is string => typeof v === "string" && v.endsWith(".tzf") && validTag(v.slice(0, -4));
export interface TinyAsrPaths { root: string; cache: string; }
async function installedPaths(): Promise<TinyAsrPaths> {
  if (process.platform !== "win32" || process.arch !== "x64") throw new TinyAsrFailure("native_unavailable");
  const { app } = await import("electron");
  const resources = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "resources");
  return { root: path.join(resources, "bin", "tinyasr"), cache: path.join(app.getPath("userData"), "asr", "tinyasr", TINYASR_MODEL_REVISION, "models") };
}
type Pack = { file: string; languages: string[]; bundled: boolean };
function languagePack(raw: string, language: string): Pack {
  if (!validTag(language)) throw new TinyAsrFailure("unsupported_language");
  let data; try { data = JSON.parse(raw); } catch { throw new TinyAsrFailure("native_unavailable"); }
  if (data?.schema !== 1 || data.revision !== TINYASR_MODEL_REVISION || !Array.isArray(data.packs)) throw new TinyAsrFailure("native_unavailable");
  const matches: Pack[] = [];
  for (const p of data.packs) {
    if (!validFile(p?.file) || !Array.isArray(p?.languages) || !p.languages.every(validTag) || typeof p.bundled !== "boolean") throw new TinyAsrFailure("native_unavailable");
    if (p.languages.includes(language)) matches.push(p);
  }
  const pack = matches.find(p => p.bundled) ?? matches.find(p => p.file === language + ".tzf") ?? matches[0];
  if (!pack) throw new TinyAsrFailure("unsupported_language");
  return pack;
}
async function present(p: string): Promise<boolean> { try { return (await stat(p)).isFile(); } catch { return false; } }
interface Plan extends TinyAsrPaths { exe: string; pack: string; }
export async function planRecognition(paths: TinyAsrPaths, language: string): Promise<Plan> {
  const exe = path.join(paths.root, "firefly-tinyasr.exe");
  const models = path.join(paths.root, "models");
  if (!await present(exe) || !await present(path.join(models, "silero_vad.onnx"))) throw new TinyAsrFailure("native_unavailable");
  const catalog = await readFile(path.join(paths.root, "model-catalog.json"), "utf8").catch(() => { throw new TinyAsrFailure("native_unavailable"); });
  if (language === "auto") {
    if (!await present(path.join(models, "tinylid.bin"))) throw new TinyAsrFailure("native_unavailable");
    // The three candidates are discriminated by the helper; a missing optional pack is reported after detection.
    for (const code of ["zh", "en"]) {
      const p = languagePack(catalog, code);
      if (!await present(path.join(models, p.file))) throw new TinyAsrFailure("model_missing");
    }
    return { ...paths, exe, pack: "auto" };
  }
  const pack = languagePack(catalog, language);
  if (!await present(path.join(models, pack.file)) && !await present(path.join(paths.cache, pack.file))) throw new TinyAsrFailure("model_missing");
  return { ...paths, exe, pack: pack.file };
}
// The helper is a single local child. No shell, redirected logs, temp audio, or environment-provided executable.
export function decodePcm(plan: Plan, language: string, pcm: Buffer, signal: AbortSignal): Promise<string> {
  if (signal.aborted) return Promise.reject(new TinyAsrFailure("cancelled"));
  return new Promise((resolve, reject) => {
    const child = spawn(plan.exe, ["--language", language, "--optional-models", plan.cache, "--pack", plan.pack],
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
export function nativeRecognition(resolvePaths = installedPaths): LocalRecognition {
  let ready: Plan | undefined;
  return {
    check: async lang => { ready = await planRecognition(await resolvePaths(), lang); },
    recognize: async (lang, pcm, signal) => {
      if (!ready) throw new TinyAsrFailure("native_unavailable");
      return decodePcm(ready, lang, pcm, signal);
    },
  };
}
