import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { planRecognition, TINYASR_MODEL_REVISION } from "./tinyasr-native";
import { createTinyAsrModelDownloads } from "./tinyasr-model-download";
import { DesktopAsrService } from "./desktop-asr-service";
import { TinyAsrStream } from "./tinyasr-stream";
import { nativeRecognition } from "./tinyasr-native";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});
let dir: string, root: string, cache: string;
const raw = Buffer.from("synthetic model fixture");
const gz = gzipSync(raw);
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const pack = (id: string, bundled = false, languages = [id]) => ({
  id, file: id + ".tzf", languages, bundled, bytes: gz.length, sha256: digest(gz),
  url: "https://huggingface.co/TelegramMessenger/TinyASR/resolve/" + TINYASR_MODEL_REVISION + "/models/" + id + ".tzf.gz",
});
const packs = [pack("zh", true), pack("en-ru-uk", true, ["en", "ru", "uk"]), pack("yue"), pack("ja")];
const save = (items: unknown) => writeFile(path.join(root, "model-catalog.json"), JSON.stringify({ schema: 1, revision: TINYASR_MODEL_REVISION, packs: items }));
const downloaded = async (name: string) => {
  await writeFile(path.join(cache, name + ".tzf"), raw);
  await writeFile(path.join(cache, name + ".tzf.integrity.json"), JSON.stringify({gzip:digest(gz),raw:digest(raw),size:raw.length}));
};
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "firefly-asr-contract-"));
  root = path.join(dir, "bundle"); cache = path.join(dir, "asr", "tinyasr", TINYASR_MODEL_REVISION, "models");
  await mkdir(path.join(root, "models"), { recursive: true }); await mkdir(cache, {recursive:true});
  await writeFile(path.join(root, "firefly-tinyasr.exe"), "fixture");
  for (const f of ["zh.tzf", "en-ru-uk.tzf", "silero_vad.onnx", "tinylid.bin"]) await writeFile(path.join(root, "models", f), "fixture");
  await save(packs);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
it("reads core languages from the install and explicit optional languages only from verified pack locations", async () => {
  const paths = { root, cache };
  expect(await planRecognition(paths, "en")).toMatchObject({ pack: "en-ru-uk.tzf" });
  expect(await planRecognition(paths, "zh")).toMatchObject({ pack: "zh.tzf" });
  expect(await planRecognition(paths, "auto")).toMatchObject({ pack: "auto" });
  for (const lang of ["yue", "ja"]) {
    await expect(planRecognition(paths, lang)).rejects.toMatchObject({ code: "model_missing" });
    await writeFile(path.join(cache, lang + ".tzf"), raw);
    await expect(planRecognition(paths, lang)).rejects.toMatchObject({ code: "model_missing" });
    await downloaded(lang);
    expect(await planRecognition(paths, lang)).toMatchObject({ pack: lang + ".tzf" });
  }
});
it("rejects unknown or unsafe language/pack names and inconsistent catalogs", async () => {
  const paths = {root, cache};
  await expect(planRecognition(paths, "../foo")).rejects.toMatchObject({code:"unsupported_language"});
  await expect(planRecognition(paths, "unknown")).rejects.toMatchObject({code:"unsupported_language"});
  await save([{...pack("ja"),file:"../../private.tzf"}]);
  await expect(planRecognition(paths, "ja")).rejects.toMatchObject({code:"native_unavailable"});
  await writeFile(path.join(root, "model-catalog.json"), "not-json");
  await expect(planRecognition(paths, "zh")).rejects.toMatchObject({code:"native_unavailable"});
});
it("fails honestly on an incomplete installation without using the global PATH", async () => {
  await rm(path.join(root, "firefly-tinyasr.exe"));
  await expect(planRecognition({root, cache}, "en")).rejects.toMatchObject({code:"native_unavailable"});
});
it("shares the downloader priority: built-in, language-named pack, then stable catalog order", async () => {
  await save([pack("bn-en",false,["bn","en"]), ...packs, pack("bn")]);
  await downloaded("bn-en"); await downloaded("bn");
  expect(await planRecognition({root, cache}, "en")).toMatchObject({pack:"en-ru-uk.tzf"});
  expect(await planRecognition({root, cache}, "bn")).toMatchObject({pack:"bn.tzf"});
});
it("an installed and later damaged spoken-language pack is rejected by both download status and recording preflight", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(gz)));
  const downloads = createTinyAsrModelDownloads({ resourceRoot:root, userData:dir, fetcher });
  const paths = {root,cache};
  const id = "shared-native-test-001";
  const service = new DesktopAsrService({ getConfig: () => ({engine:"local",language:"yue"}),
    createStream: () => new TinyAsrStream("yue",()=>{},nativeRecognition(async()=>paths)) });
  await downloads.install("yue");
  expect(await downloads.status("yue")).toBe("installed");
  expect(await service.start(1,id)).toEqual({ok:true}); service.cancel(1,id);
  // Even same-size corruption invalidates a prior successful preflight.
  await writeFile(path.join(cache,"yue.tzf"),Buffer.from(raw).reverse());
  expect(await downloads.status("yue")).toBe("not-installed");
  expect(await service.start(1,id)).toEqual({ok:false,code:"model_missing"});
  expect(await planRecognition(paths,"auto")).toMatchObject({pack:"auto",packSpec:"auto"});
  expect(fetcher).toHaveBeenCalledOnce();
  expect(await downloads.install("yue")).toBe("installed");
  expect(await planRecognition(paths,"auto")).toMatchObject({pack:"auto",packSpec:"auto-yue"});
  expect(await service.start(1,id)).toEqual({ok:true}); service.dispose();
});
it("does not silently substitute the other installation path", async () => {
  await downloaded("yue");
  await writeFile(path.join(root,"models","yue.tzf"),"not the verified model");
  expect(await planRecognition({root,cache},"yue")).toMatchObject({pack:"yue.tzf",packSpec:"installed:yue.tzf"});
  await rm(path.join(root,"models","zh.tzf")); await downloaded("zh");
  await expect(planRecognition({root,cache},"zh")).rejects.toMatchObject({code:"model_missing"});
});

it("independent operations verify only their selected model; the same recording reuses unchanged checks", async () => {
  const fetcher = vi.fn<typeof fetch>(async()=>new Response(new Uint8Array(gz)));
  const downloads = createTinyAsrModelDownloads({ resourceRoot:root, userData:dir, fetcher });
  const paths = {root,cache};
  await downloads.install("yue");
  const initial = vi.mocked(createReadStream).mock.calls.length;
  expect(await downloads.status("yue")).toBe("installed");
  expect(await planRecognition(paths,"yue")).toMatchObject({pack:"yue.tzf"});
  expect(vi.mocked(createReadStream).mock.calls.length - initial).toBe(2);
  const verified = new Map<string,string>();
  await planRecognition(paths,"yue",undefined,verified);
  await planRecognition(paths,"yue",undefined,verified);
  expect(vi.mocked(createReadStream).mock.calls.length - initial).toBe(3);
  const id="shared-native-test-002";
  const service = new DesktopAsrService({ getConfig: () => ({engine:"local",language:"yue"}),
    createStream: () => new TinyAsrStream("yue",()=>{},nativeRecognition(async()=>paths)) });
  await service.start(1,id); service.frame(1,id,Uint8Array.of(0,0,1,2));
  expect(vi.mocked(createReadStream).mock.calls.length - initial).toBe(4);
  await rm(path.join(cache,"yue.tzf.integrity.json"));
  expect(await service.stop(1,id)).toEqual({ok:false,code:"model_missing"});
  service.dispose();
});
