import { Buffer } from "node:buffer";
import { afterEach, expect, it, vi } from "vitest";
import { DesktopAsrService } from "./desktop-asr-service";
import { TinyAsrStream, TinyAsrFailure, type LocalRecognition } from "./tinyasr-stream";

const id = "test-tinyasr-session-01";
const make = (engine: LocalRecognition, language: string = "auto") => {
  const final = vi.fn();
  const service = new DesktopAsrService({
    getConfig: () => ({ engine: "local", language }),
    createStream: () => new TinyAsrStream(language, final, engine),
  });
  return { service, final };
};
afterEach(() => vi.unstubAllGlobals());
it("uses only local audio, an explicit dialect, and the existing final callback", async () => {
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const check = vi.fn(async () => {});
  const captured: number[][] = [];
  const recognize = vi.fn(async (_lang, bytes: Buffer) => { captured.push([...bytes]); return "食咗飯未呀？"; });
  const {service, final} = make({check, recognize}, "yue");
  expect(await service.start(1,id)).toEqual({ok:true});
  const pcm = Uint8Array.of(1,2,3,4);
  expect(service.frame(1,id,pcm)).toEqual({ok:true}); pcm[0]=99;
  expect(await service.stop(1,id)).toEqual({ok:true,text:"食咗飯未呀？"});
  expect(check).toHaveBeenCalledWith("yue",expect.any(AbortSignal)); expect(captured).toEqual([[1,2,3,4]]);
  expect(final).toHaveBeenCalledOnce(); expect(fetch).not.toHaveBeenCalled();
});
it("reports missing resources before recording; never falls back to a remote engine",async ()=>{
  const fetch=vi.fn(); vi.stubGlobal("fetch",fetch);
  const recognize=vi.fn();
  const {service}=make({check:async()=>{throw new TinyAsrFailure("model_missing");},recognize},"yue");
  expect(await service.start(1,id)).toEqual({ok:false,code:"model_missing"});
  expect(recognize).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
});
it("cancels in-flight decode without publishing late text or blocking the next recording",async ()=>{
  let finish!: (s:string)=>void; let signal!: AbortSignal;
  const {service,final}=make({check:async()=>{},recognize:async (_l,_b,s)=>{signal=s;return new Promise(r=>{finish=r;});}},"zh");
  await service.start(1,id);service.frame(1,id,Uint8Array.of(2,4));const result=service.stop(1,id);
  service.cancel(1,id);expect(signal.aborted).toBe(true);finish("old");
  expect(await result).toEqual({ok:false,code:"cancelled"});expect(final).not.toHaveBeenCalled();
  expect(await service.start(1,"next-test-session-0002")).toEqual({ok:true});service.dispose();
});
it("preserves missing optional-pack status after local automatic language detection",async ()=>{
  const {service}=make({check:async()=>{},recognize:async()=>{throw new TinyAsrFailure("model_missing");}});
  await service.start(1,id);service.frame(1,id,Uint8Array.of(2,4));
  expect(await service.stop(1,id)).toEqual({ok:false,code:"model_missing"});service.dispose();
});
