import type { GeneralSettings, SettingsApi } from "./shared/types";
import type { DesktopAsrLanguage } from "../../shared/desktop-asr";
import { t } from "./i18n";

type Api = Pick<SettingsApi, "getGeneral" | "saveGeneral" | "listAsrLanguages" | "getAsrLanguageStatus" | "installAsrLanguage">;
/** Dictation remains explicitly started by the composer button; changing settings never records or downloads audio. */
export async function bindDesktopAsrSettings(root: Document, api?: Api): Promise<void> {
  const form = root.querySelector<HTMLFormElement>("#desktop-asr-form");
  if (!form || !api) return;
  const engine = form.elements.namedItem("asrEngine") as HTMLSelectElement;
  const language = form.elements.namedItem("asrLanguage") as HTMLSelectElement;
  const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
  const download = form.querySelector<HTMLButtonElement>("#desktop-asr-download")!;
  const status = form.querySelector<HTMLElement>('[role="status"]')!;
  const models = form.querySelector<HTMLElement>('[data-asr-provider="local"]')!;
  let loaded = false, busy = false, persistedEngine: GeneralSettings["asrEngine"];
  let languages: DesktopAsrLanguage[] = [], generation = 0;
  let ready = false, needsDownload = false;
  const locale = () => root.documentElement.lang || "zh-CN";
  const label = (code: string) => {
    switch (code) {
      case "zh": return t("settings.desktopAsr.zh");
      case "yue": return t("settings.desktopAsr.yue");
      case "en": return t("settings.desktopAsr.en");
      case "auto": return t("settings.desktopAsr.auto");
    }
    try { return new Intl.DisplayNames([locale()],{type:"language"}).of(code) ?? code; } catch { return code; }
  };
  const lock = () => {
    engine.disabled = language.disabled = !loaded || busy;
    submit.disabled = !loaded || busy || (engine.value === "local" && !ready);
    download.hidden = engine.value !== "local" || !needsDownload;
    download.disabled = !loaded || busy || !needsDownload;
    models.hidden = engine.value !== "local";
  };
  const options = (selected:string) => {
    const codes = ["zh","yue","en",...languages.map(v=>v.language).filter(v=>!["zh","yue","en"].includes(v)),"auto"];
    language.replaceChildren(...codes.map(code=>{
      const el=root.createElement("option");el.value=code;el.textContent=label(code);return el;
    }));
    language.value = codes.includes(selected) ? selected : "zh";
  };
  async function refresh(): Promise<void> {
    const current = ++generation;
    ready=false;needsDownload=false;lock();
    if (engine.value==="off") {status.textContent="";lock();return;}
    if (language.value==="auto") {
      // Auto detection is limited to Mandarin, Cantonese and English; optional Cantonese still needs its own pack.
      try {
        const [zh,en]=await Promise.all([api!.getAsrLanguageStatus("zh"),api!.getAsrLanguageStatus("en")]);
        if(current!==generation)return;
        ready=zh==="bundled"&&en==="bundled";
        status.textContent=t(ready?"settings.desktopAsr.autoReady":"settings.desktopAsr.modelUnavailable");
      } catch { if(current!==generation)return;status.textContent=t("settings.desktopAsr.modelUnavailable"); }
      lock();return;
    }
    try {
      const result=await api!.getAsrLanguageStatus(language.value);
      if(current!==generation)return;
      const pack=languages.find(x=>x.language===language.value);
      ready=result==="bundled"||result==="installed";
      needsDownload=result==="not-installed";
      status.textContent=ready?t("settings.desktopAsr.modelReady"):needsDownload
        ? t("settings.desktopAsr.modelMissing") + (pack ? " ("+Math.ceil(pack.bytes/1024/1024)+" MiB)" : "")
        : t("settings.desktopAsr.modelUnavailable");
    } catch { if(current!==generation)return;status.textContent=t("settings.desktopAsr.modelUnavailable"); }
    lock();
  }
  engine.addEventListener("change",()=>{void refresh();});
  language.addEventListener("change",()=>{void refresh();});
  download.addEventListener("click",async()=>{
    if(!loaded||busy||engine.value!=="local"||!needsDownload)return;
    busy=true;lock();status.textContent=t("settings.desktopAsr.downloading");
    try {await api.installAsrLanguage(language.value); await refresh();}
    catch {status.textContent=t("settings.desktopAsr.downloadFailed");}
    finally{busy=false;lock();}
  });
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    if(!loaded||busy||(engine.value==="local"&&!ready))return;
    busy=true;lock();status.textContent=t("settings.desktopAsr.saving");
    try{
      const patch:Partial<GeneralSettings>={asrLanguage:language.value};
      // A legacy ASR label remains persisted until the user actually changes on/off; no credential fields are submitted.
      if (engine.value==="off" || persistedEngine==="off" || persistedEngine===undefined) patch.asrEngine=engine.value==="off"?"off":"local";
      const saved=await api.saveGeneral(patch);persistedEngine=saved.asrEngine;
      status.textContent=t("settings.desktopAsr.saved");
    }catch{status.textContent=t("settings.desktopAsr.saveFailed");}
    finally{busy=false;lock();}
  });
  lock();
  try {
    const values=await api.getGeneral();
    persistedEngine=values.asrEngine;
    engine.value=values.asrEngine==="off"?"off":"local";
    // Resource discovery is local; initial loading never invokes install.
    try {languages=await api.listAsrLanguages();}catch {languages=[];}
    options(values.asrLanguage??"zh");loaded=true;await refresh();
  }catch{status.textContent=t("settings.desktopAsr.loadFailed");lock();}
}
