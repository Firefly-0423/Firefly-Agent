// @vitest-environment jsdom
import fs from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { bindDesktopAsrSettings } from "./desktop-asr-settings";
const html=fs.readFileSync("src/renderer/settings/index.html","utf8");
beforeEach(()=>{document.body.innerHTML=html;});
const form=()=>document.querySelector<HTMLFormElement>('#desktop-asr-form')!;
const field=(name:string)=>form().elements.namedItem(name) as HTMLSelectElement;
const submit=()=>form().querySelector<HTMLButtonElement>('[type="submit"]')!;
const button=()=>form().querySelector<HTMLButtonElement>('#desktop-asr-download')!;
const rows=["zh","en","yue","ja"].map(language=>({language,packId:language,bundled:["zh","en"].includes(language),bytes:1024}));
function fixture(asrEngine="local",asrLanguage="zh"){
 let yueInstalled=false;
 const getStatus=vi.fn(async (code:string)=>code==="zh"||code==="en"?"bundled":code==="yue"&&yueInstalled?"installed":"not-installed");
 const install=vi.fn(async (_code:string)=>{yueInstalled=true;return "installed";});
 const save=vi.fn(async patch=>({asrEngine,asrLanguage,...patch}));
 const api={getGeneral:async()=>({asrEngine,asrLanguage,asrMosslandKey:"legacy-mask"}),saveGeneral:save,
 listAsrLanguages:async()=>rows, getAsrLanguageStatus:getStatus,installAsrLanguage:install};
 return {api:api as never,save,install,getStatus};
}
it("offers local/off and explicitly separate Mandarin, Cantonese and English; no API control",()=>{
 expect([...field("asrEngine").options].map(x=>x.value)).toEqual(["local","off"]);
 expect([...field("asrLanguage").options].map(x=>x.value)).toEqual(["zh","yue","en"]);
 expect(form().querySelector('[type="password"]')).toBeNull();
 expect(form().querySelector('[name="asrMosslandKey"]')).toBeNull();
});
it("keeps the old persisted provider and keys intact; maps it to local use without API submission",async()=>{
 const f=fixture("mossland","en");await bindDesktopAsrSettings(document,f.api);
 expect(field("asrEngine").value).toBe("local");expect(field("asrLanguage").value).toBe("en");
 expect(f.install).not.toHaveBeenCalled();expect(f.save).not.toHaveBeenCalled();
 form().dispatchEvent(new Event("submit",{cancelable:true}));
 await vi.waitFor(()=>expect(f.save).toHaveBeenCalledWith({asrLanguage:"en"}));
});
it("Cantonese and other packs are selected but downloads only start after the explicit button",async()=>{
 const f=fixture();await bindDesktopAsrSettings(document,f.api);
 expect([...field("asrLanguage").options].map(x=>x.value)).toEqual(["zh","yue","en","ja","auto"]);
 expect(f.install).not.toHaveBeenCalled();
 field("asrLanguage").value="yue";field("asrLanguage").dispatchEvent(new Event("change"));
 await vi.waitFor(()=>expect(button().hidden).toBe(false));
 expect(submit().disabled).toBe(true);expect(f.install).not.toHaveBeenCalled();
 button().click();await vi.waitFor(()=>expect(submit().disabled).toBe(false));
 expect(f.install).toHaveBeenCalledExactlyOnceWith("yue");
 form().dispatchEvent(new Event("submit",{cancelable:true}));
 await vi.waitFor(()=>expect(f.save).toHaveBeenCalledWith({asrLanguage:"yue"}));
});
it("keeps explicit off and allows saving it even if local resources are absent",async()=>{
 const f=fixture("off");await bindDesktopAsrSettings(document,f.api);
 expect(field("asrEngine").value).toBe("off");expect(submit().disabled).toBe(false);
 expect(f.getStatus).not.toHaveBeenCalled();expect(f.install).not.toHaveBeenCalled();
 form().dispatchEvent(new Event("submit",{cancelable:true}));
 await vi.waitFor(()=>expect(f.save).toHaveBeenCalledWith({asrEngine:"off",asrLanguage:"zh"}));
});
