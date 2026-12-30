import type { IpcMainInvokeEvent, WebContents } from "electron";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import { IPC } from "../../../shared/ipc-channels";
import { createTinyAsrModelDownloads } from "../../platform/speech/asr/tinyasr-model-download";
import { resolveTinyAsrPaths } from "../../platform/speech/asr/tinyasr-native";
import { isFromHostDocument } from "../plugins/host/plugin-management-ipc-guard";

type Downloads = ReturnType<typeof createTinyAsrModelDownloads>;
export function registerTinyAsrSettingsIpc(deps: {
  ipc: Pick<IpcScope, "handle">;
  getSettingsContents: () => WebContents | null;
  createDownloads?: () => Promise<Downloads>;
}) {
  let service: Promise<Downloads> | undefined;
  const downloads = () => service ??= (deps.createDownloads?.() ?? resolveTinyAsrPaths().then(p =>
    createTinyAsrModelDownloads({ resourceRoot:p.root, userData:p.userData }))).catch(error => { service=undefined; throw error; });
  let closed = false;
  const active = new Set<AbortController>();
  const owner = (event: IpcMainInvokeEvent): WebContents => {
    const host = deps.getSettingsContents();
    if (!host || closed || !isFromHostDocument(event, host, "settings")) throw Error("DESKTOP_ASR_SETTINGS_FORBIDDEN");
    return host;
  };
  const code = (value: unknown): string => {
    if (typeof value !== "string" || value.length > 48 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/i.test(value)) throw Error("DESKTOP_ASR_LANGUAGE_INVALID");
    return value;
  };
  deps.ipc.handle(IPC.DESKTOP_ASR_LANGUAGES, async event => {
    owner(event);
    try { return await (await downloads()).list(); } catch { throw Error("DESKTOP_ASR_MODELS_UNAVAILABLE"); }
  });
  deps.ipc.handle(IPC.DESKTOP_ASR_LANGUAGE_STATUS, async (event, value) => {
    owner(event); const language=code(value);
    try { return await (await downloads()).status(language); } catch { throw Error("DESKTOP_ASR_MODELS_UNAVAILABLE"); }
  });
  deps.ipc.handle(IPC.DESKTOP_ASR_LANGUAGE_INSTALL, async (event,value) => {
    const host=owner(event), language=code(value), abort=new AbortController();
    const cancel=()=>abort.abort();
    const navigation=(navigation:{isMainFrame:boolean})=>{ if(navigation.isMainFrame)cancel(); };
    host.once("destroyed",cancel);host.once("render-process-gone",cancel);host.on("did-start-navigation",navigation);
    active.add(abort);
    try {
      const s=await downloads();
      owner(event);
      return await s.install(language,{signal:abort.signal});
    } catch { throw Error("DESKTOP_ASR_MODEL_DOWNLOAD_FAILED"); }
    finally { active.delete(abort);host.removeListener("destroyed",cancel);host.removeListener("render-process-gone",cancel);host.removeListener("did-start-navigation",navigation); }
  });
  return { dispose() { closed=true;for(const ab of active)ab.abort();active.clear(); } };
}
