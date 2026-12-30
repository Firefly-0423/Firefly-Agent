import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTinyAsrModelDownloads } from "./tinyasr-model-download";

const revision = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";
const raw = Buffer.from("synthetic speech model fixture, not an actual model");
const gz = gzipSync(raw);
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function pack(id: string, bundled = false, languages = [id]) {
  return { id, languages, file: id + ".tzf", bundled, bytes: gz.length, sha256: hash(gz),
    url: "https://huggingface.co/TelegramMessenger/TinyASR/resolve/" + revision + "/models/" + id + ".tzf.gz" };
}
const yue = pack("yue"), en = pack("en-ru-uk", true, ["en", "ru", "uk"]);
const packs = [pack("en-fa", false, ["en", "fa"]), en, pack("fa"), pack("zh", true), yue];
const fixture = () => new Response(new Uint8Array(gz));
let userData: string, resourceRoot: string, cache: string;
let fetcher = vi.fn<typeof fetch>();
beforeEach(async () => {
  userData = await mkdtemp(join(tmpdir(), "firefly-asr-pack-test-"));
  resourceRoot = join(userData, "bundled");
  cache = join(userData, "asr", "tinyasr", revision, "models");
  await mkdir(join(resourceRoot, "models"), { recursive: true });
  await writeFile(join(resourceRoot, "model-catalog.json"), JSON.stringify({schema: 1, revision, packs}));
  fetcher = vi.fn<typeof fetch>(async () => fixture());
});
afterEach(async () => { await rm(userData, { recursive: true, force: true }); });
function service() { return createTinyAsrModelDownloads({userData, resourceRoot, fetcher}); }
describe("explicit local ASR language pack downloads", () => {
  it("lists languages offline, distinguishes Cantonese, prefers the bundled English pack", async () => {
    const s = service();
    expect((await s.list()).map(x => x.language)).toEqual(expect.arrayContaining(["en", "yue", "zh", "fa"]));
    expect((await s.list()).filter(x=>x.language==="en")).toEqual([{language:"en",packId:"en-ru-uk",bundled:true,bytes:gz.length}]);
    expect((await s.list()).find(x=>x.language==="fa")?.packId).toBe("fa");
    expect(await s.status("yue")).toBe("not-installed");
    expect(await s.status("zh")).toBe("missing-bundled");
    await expect(s.install("zh")).rejects.toThrow(/bundled/);
    await writeFile(join(resourceRoot,"models",en.file),raw);
    expect(await s.install("en")).toBe("bundled");
    await expect(s.install("not-a-language")).rejects.toThrow(/language/);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("only explicit installation fetches one pinned gzip; a fresh process reuses verified offline cache", async () => {
    const s = service(), progress = vi.fn();
    expect(await s.install("yue",{onProgress:progress})).toBe("installed");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(yue.url,expect.objectContaining({redirect:"manual",credentials:"omit"}));
    expect(progress).toHaveBeenCalledWith({received:gz.length,total:gz.length});
    expect(await readFile(join(cache,yue.file))).toEqual(raw);
    expect(await service().status("yue")).toBe("installed");
    expect(await service().install("yue")).toBe("installed");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["truncated","bad-digest","bad-gzip","oversized","http"] as const)("never publishes %s output; explicit retry works",async why=>{
    let bad: Buffer = Buffer.from(gz);
    if(why==="truncated") bad=bad.subarray(2);
    if(why==="bad-digest") bad[4] ^= 1; // Valid gzip, same length/payload, different header and digest.
    if(why==="bad-gzip") bad=Buffer.from("not gzip");
    if(why==="oversized") bad=Buffer.concat([gz,Buffer.from([0])]);
    if(why==="bad-gzip") await writeFile(join(resourceRoot,"model-catalog.json"),JSON.stringify({schema:1,revision,packs:[{...yue,bytes:bad.length,sha256:hash(bad)}]}));
    fetcher.mockResolvedValueOnce(why==="http"?new Response(null,{status:503}):new Response(new Uint8Array(bad)));
    const s=service();
    await expect(s.install("yue")).rejects.toThrow();
    expect(await s.status("yue")).toBe("not-installed");
    expect(await readdir(cache).catch(()=>[])).toEqual([]);
    await writeFile(join(resourceRoot,"model-catalog.json"),JSON.stringify({schema:1,revision,packs}));
    expect(await service().install("yue")).toBe("installed");
  });
  it("detects a damaged cached model without redownloading until an explicit retry", async()=>{
    const s=service();
    await s.install("yue"); await writeFile(join(cache,yue.file),Buffer.from(raw).reverse());
    expect(await service().status("yue")).toBe("not-installed");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await s.install("yue")).toBe("installed");
    expect(await readFile(join(cache,yue.file))).toEqual(raw);
  });
  it("rejects cancellation mid-transfer and leaves no partial model or receipt",async()=>{
    const s=service(), ac=new AbortController();
    await expect(s.install("yue",{signal:ac.signal,onProgress:()=>ac.abort()})).rejects.toThrow();
    expect(await s.status("yue")).toBe("not-installed");
    expect(await readdir(cache)).toEqual([]);
    expect(await s.install("yue")).toBe("installed");
  });
  it("duplicates cannot initiate a second transfer for the same pack",async()=>{
    const s=service(); let begin!:()=>void, finish!:()=>void;
    const entered=new Promise<void>(resolve=>{begin=resolve}), wait=new Promise<void>(resolve=>{finish=resolve});
    fetcher.mockImplementationOnce(async()=>{begin();await wait;return fixture()});
    const job=s.install("yue"); await entered;
    await expect(s.install("yue")).rejects.toThrow(/in progress/);
    finish(); await job; expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("follows only official HTTPS model storage redirects with no API credentials",async()=>{
    const s=service();
    fetcher.mockResolvedValueOnce(new Response(null,{status:302,headers:{location:"https://example.invalid/model"}}));
    await expect(s.install("yue")).rejects.toThrow(/redirect/); expect(fetcher).toHaveBeenCalledTimes(1);
    const cdn="https://us.aws.cdn.hf.co/xet-bridge/us/public-model";
    fetcher.mockResolvedValueOnce(new Response(null,{status:302,headers:{location:cdn}}));
    expect(await s.install("yue")).toBe("installed");
    expect(fetcher).toHaveBeenLastCalledWith(cdn,expect.objectContaining({credentials:"omit",redirect:"manual"}));
  });
  it("rejects an unpinned resource without network or cache writes",async()=>{
    await writeFile(join(resourceRoot,"model-catalog.json"),JSON.stringify({schema:1,revision,packs:[{...yue,url:"https://example.invalid/yue.tzf.gz"}]}));
    await expect(service().install("yue")).rejects.toThrow(/catalog/);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("never expands a compact signed input past the output limit", async () => {
    // Independent gzip members keep the fixture itself below 100 KiB.
    const member = gzipSync(Buffer.alloc(1024 * 1024));
    const zipped = Buffer.concat(Array.from({ length: 65 }, () => member));
    const model = { ...yue, bytes: zipped.length, sha256: hash(zipped) };
    await writeFile(join(resourceRoot, "model-catalog.json"), JSON.stringify({ schema: 1, revision, packs: [model] }));
    fetcher.mockResolvedValueOnce(new Response(new Uint8Array(zipped)));
    const s = service();
    await expect(s.install("yue")).rejects.toThrow(/extracted model exceeds/);
    expect(await readdir(cache)).toEqual([]);
  });
  it("an already-cancelled install never fetches or creates a cache directory", async () => {
    await expect(service().install("yue", { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(readdir(cache)).rejects.toMatchObject({code:"ENOENT"});
  });

});
