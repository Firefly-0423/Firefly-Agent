import { EventEmitter } from "node:events";
import { expect,it,vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
vi.mock("../plugins/host/plugin-management-ipc-guard",()=>({isFromHostDocument:(event:{sender:object},host:object)=>event.sender===host}));
import { registerTinyAsrSettingsIpc } from "./tinyasr-settings-ipc";
function setup(){
 const host = new EventEmitter();
 const handlers = new Map<string,(...args:any[])=>Promise<unknown>>();
 const install=vi.fn(async (_code:string,_options?:{signal?:AbortSignal})=>"installed" as const);
 const service={list:vi.fn(async()=>[]),status:vi.fn(async()=>"not-installed" as const),install};
 const controls=registerTinyAsrSettingsIpc({ipc:{handle:(name,handler)=>{handlers.set(name,handler as never);}},getSettingsContents:()=>host as never,createDownloads:async()=>service});
 return {host,services:service,controls,call:(channel:string,value?:unknown,sender:object=host)=>handlers.get(channel)!({sender},value)};
}
it("only trusts the settings document and does not install during list/status",async()=>{
 const s=setup();await s.call(IPC.DESKTOP_ASR_LANGUAGES);await s.call(IPC.DESKTOP_ASR_LANGUAGE_STATUS,"yue");
 expect(s.services.install).not.toHaveBeenCalled();
 await expect(s.call(IPC.DESKTOP_ASR_LANGUAGE_INSTALL,"yue",{})).rejects.toThrow("FORBIDDEN");
 await expect(s.call(IPC.DESKTOP_ASR_LANGUAGE_INSTALL,"../other")).rejects.toThrow("INVALID");
 expect(await s.call(IPC.DESKTOP_ASR_LANGUAGE_INSTALL,"yue")).toBe("installed");
 expect(s.services.install).toHaveBeenCalledExactlyOnceWith("yue",expect.objectContaining({signal:expect.any(AbortSignal)}));
 s.controls.dispose();
});
it("cancels an active download when the owning settings document disappears",async()=>{
 const s=setup();let begin!:()=>void;
 const began=new Promise<void>(r=>{begin=r;});
 s.services.install.mockImplementation(async(_lang,opts)=>new Promise((_resolve,reject)=>{opts!.signal!.addEventListener("abort",()=>reject(new Error("cancelled")));begin();}));
 const result=s.call(IPC.DESKTOP_ASR_LANGUAGE_INSTALL,"yue"); const rejected=expect(result).rejects.toThrow("DOWNLOAD_FAILED");
 await began;s.host.emit("destroyed");await rejected;s.controls.dispose();
});
