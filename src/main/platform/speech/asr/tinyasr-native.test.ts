import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { planRecognition, TINYASR_MODEL_REVISION } from "./tinyasr-native";

let dir: string, root: string, cache: string;
const packs = [
  { file: "zh.tzf", languages: ["zh"], bundled: true },
  { file: "en-ru-uk.tzf", languages: ["en", "ru", "uk"], bundled: true },
  { file: "yue.tzf", languages: ["yue"], bundled: false },
  { file: "ja.tzf", languages: ["ja"], bundled: false },
];
const save = (items: unknown) => writeFile(path.join(root, "model-catalog.json"), JSON.stringify({ schema: 1, revision: TINYASR_MODEL_REVISION, packs: items }));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "firefly-asr-contract-"));
  root = path.join(dir, "bundle"); cache = path.join(dir, "user");
  await mkdir(path.join(root, "models"), { recursive: true }); await mkdir(cache);
  await writeFile(path.join(root, "firefly-tinyasr.exe"), "");
  for (const f of ["zh.tzf", "en-ru-uk.tzf", "silero_vad.onnx", "tinylid.bin"]) await writeFile(path.join(root, "models", f), "");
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
    await writeFile(path.join(cache, lang + ".tzf"), "");
    expect(await planRecognition(paths, lang)).toMatchObject({ pack: lang + ".tzf" });
  }
});
it("rejects unknown or unsafe language/pack names and inconsistent catalogs", async () => {
  const paths = {root, cache};
  await expect(planRecognition(paths, "../foo")).rejects.toMatchObject({code:"unsupported_language"});
  await expect(planRecognition(paths, "unknown")).rejects.toMatchObject({code:"unsupported_language"});
  await save([{file:"../../private.tzf", languages:["ja"], bundled:false}]);
  await expect(planRecognition(paths, "ja")).rejects.toMatchObject({code:"native_unavailable"});
  await writeFile(path.join(root, "model-catalog.json"), "not-json");
  await expect(planRecognition(paths, "zh")).rejects.toMatchObject({code:"native_unavailable"});
});
it("fails honestly on an incomplete installation without using the global PATH", async () => {
  await rm(path.join(root, "firefly-tinyasr.exe"));
  await expect(planRecognition({root, cache}, "en")).rejects.toMatchObject({code:"native_unavailable"});
});

it("shares the downloader priority: built-in, language-named pack, then stable catalog order", async () => {
  await save([
    { file: "bn-en.tzf", languages: ["bn", "en"], bundled: false },
    ...packs,
    { file: "bn.tzf", languages: ["bn"], bundled: false },
  ]);
  await writeFile(path.join(cache, "bn-en.tzf"), "");
  await writeFile(path.join(cache, "bn.tzf"), "");
  expect(await planRecognition({root, cache}, "en")).toMatchObject({pack:"en-ru-uk.tzf"});
  expect(await planRecognition({root, cache}, "bn")).toMatchObject({pack:"bn.tzf"});
});
