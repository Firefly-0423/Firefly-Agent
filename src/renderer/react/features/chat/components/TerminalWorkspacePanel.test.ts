// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import type { TerminalChanged,TerminalOpenRequest,TerminalState,WorkspaceTerminalAPI } from "../../../../../shared/user-terminal-types";
import { TerminalWorkspacePanel } from "./TerminalWorkspacePanel";

const emulator=vi.hoisted(()=>({
  construct:vi.fn(), open:vi.fn(), dispose:vi.fn(), write:vi.fn(), resize:vi.fn(), reset:vi.fn(),
  osc:new Map<number,(data:string)=>boolean>(), input:undefined as ((data:string)=>void)|undefined,
  binary:undefined as ((data:string)=>void)|undefined,
}));
vi.mock("@xterm/xterm",()=>({Terminal:class {
  options:any;
  parser={registerOscHandler:(id:number,fn:(s:string)=>boolean)=>{emulator.osc.set(id,fn);return {dispose:()=>{emulator.osc.delete(id);}};}};
  element?:HTMLElement;
  constructor(options:any){this.options=options;emulator.construct(options);}
  open(host:HTMLElement){this.element=document.createElement("div");this.element.className="fixture-xterm";host.appendChild(this.element);emulator.open(host);}
  onData(fn:(s:string)=>void){emulator.input=fn;return {dispose:()=>{emulator.input=undefined;}};}
  onBinary(fn:(s:string)=>void){emulator.binary=fn;return {dispose:()=>{emulator.binary=undefined;}};}
  write(bytes:Uint8Array,callback:()=>void){emulator.write([...bytes]);callback();}
  resize(cols:number,rows:number){emulator.resize(cols,rows);}
  reset(){emulator.reset();}
  focus(){}
  dispose(){emulator.dispose();this.element?.remove();}
}}));
vi.mock("../../../i18n",()=>({useTranslation:()=>({t:(key:string)=>key,locale:"en"})}));

const id="12345678-1234-4abc-8abc-123456789012";
const jobToken="d3d9a773-0705-475a-92ab-4a9d97cb94b9";
const clearToken="feaf27f1-57cf-4ca8-a281-b4b477b7d34a";
let root:Root,host:HTMLElement,openingToken:string;
let listeners:Set<(changed:TerminalChanged)=>void>;
let jobListeners:Set<()=>void>;
let api: { [K in keyof WorkspaceTerminalAPI]: ReturnType<typeof vi.fn<WorkspaceTerminalAPI[K]>> };
const snapshot=(phase:TerminalState["phase"]="running",extra:Partial<TerminalState>={}):TerminalState=>({
 terminalId:id,openRequestToken:openingToken,phase,settled:phase==="closed",lastSeq:1,exitCode:null,...extra,
});
const flush=async()=>{for(let i=0;i<24;i++)await Promise.resolve();};
beforeEach(()=>{
  vi.clearAllMocks();emulator.osc.clear();
  openingToken=""; listeners=new Set(); jobListeners=new Set();
  vi.stubGlobal("chatStore",{onChanged:(fn:()=>void)=>{jobListeners.add(fn);return ()=>{jobListeners.delete(fn);};}});
  vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("ResizeObserver",class {observe(){} disconnect(){}});
  vi.stubGlobal("requestAnimationFrame",(fn:FrameRequestCallback)=>{queueMicrotask(()=>fn(0));return 1;});
  vi.spyOn(document,"visibilityState","get").mockReturnValue("visible");
  api={
    open:vi.fn<WorkspaceTerminalAPI["open"]>(async(request:TerminalOpenRequest)=>{
      openingToken=request.openRequestToken!;return {ok:true,value:snapshot()};
    }),
    read:vi.fn<WorkspaceTerminalAPI["read"]>(async({afterSeq})=>({ok:true,value:{state:snapshot(),chunks:afterSeq?[]:[{seq:1,dataBase64:"5Lit"}],hasMore:false,lostBeforeSeq:null}})),
    write:vi.fn<WorkspaceTerminalAPI["write"]>(async()=>({ok:true,value:{acceptedBytes:3}})),
    resize:vi.fn<WorkspaceTerminalAPI["resize"]>(async()=>({ok:true,value:null})),
    close:vi.fn<WorkspaceTerminalAPI["close"]>(async request=>({ok:true,value:{state:snapshot("closed",("displayClearedToken" in request&&request.displayClearedToken)?{}:{clearToken})}})),
    listJobs:vi.fn<WorkspaceTerminalAPI["listJobs"]>(async()=>({ok:true,value:{available:true,jobs:[{jobToken,phase:"running",status:"running",processSettled:false,startedAt:"2026-12-26T00:00:00Z",durationMs:1,totalBytes:1,exitCode:null,shell:"powershell"}]}})),
    stopJob:vi.fn<WorkspaceTerminalAPI["stopJob"]>(async()=>({ok:true,value:{jobToken,phase:"stopping",processSettled:false}})),
    onChanged:vi.fn<WorkspaceTerminalAPI["onChanged"]>(listener=>{listeners.add(listener);return ()=>{listeners.delete(listener);}}),
  };
  vi.stubGlobal("workspaceTerminal",api);
  host=document.body.appendChild(document.createElement("main"));
  root=createRoot(host);
});
afterEach(async()=>{await React.act(async()=>root.unmount());host.remove();vi.restoreAllMocks();vi.unstubAllGlobals();});
function button(text:string){return [...host.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent?.trim()===text||b.getAttribute("aria-label")===text)!;}
async function mount(patch:Partial<React.ComponentProps<typeof TerminalWorkspacePanel>>={}){await React.act(async()=>{root.render(React.createElement(TerminalWorkspacePanel,{sessionId:"fixture",workspaceRoot:"D:\\fixture",mode:"code",...patch}));await flush();});}
describe("terminal workspace real surface and job list",()=>{
  it("opens a ready terminal once from one explicit tab-selection intent, including StrictMode replay",async()=>{
    let taken=false;
    const claimOpen=()=>{if(taken)return false;taken=true;return true;};
    await React.act(async()=>{root.render(React.createElement(React.StrictMode,null,
      React.createElement(TerminalWorkspacePanel,{sessionId:"fixture",workspaceRoot:"D:\\fixture",mode:"code",claimOpen})));await flush();});
    expect(api.open).toHaveBeenCalledTimes(1);
    expect(button("terminalPanel.start")).toBeUndefined();
    expect(button("terminalPanel.stop")).toBeUndefined();
    expect(host.textContent).not.toContain("terminalPanel.manualNotice");
    expect(emulator.construct).toHaveBeenCalledWith(expect.objectContaining({
      minimumContrastRatio:4.5,
      theme:expect.objectContaining({brightYellow:"#1d5bbf",white:"#475569",green:"#0c8570"}),
    }));
    expect(emulator.write).toHaveBeenCalledWith([228,184,173]);
  });
  it("uses cobalt-blue command highlight in dark theme as well",async()=>{
    document.documentElement.setAttribute("data-ui-theme","firefly-dark");
    try {
      let taken=false;
      const claimOpen=()=>{if(taken)return false;taken=true;return true;};
      await mount({claimOpen});
      expect(emulator.construct).toHaveBeenCalledWith(expect.objectContaining({
        theme:expect.objectContaining({brightYellow:"#6ea8fe",cyan:"#5eead4",green:"#2eb89b"}),
      }));
    } finally { document.documentElement.removeAttribute("data-ui-theme"); }
  });
  it("consumes an unavailable click without retrying on a later ready workspace",async()=>{
    let taken=false;
    const claimOpen=()=>{if(taken)return false;taken=true;return true;};
    await mount({workspaceRoot:undefined,claimOpen});
    expect(api.open).not.toHaveBeenCalled();
    await mount({claimOpen});
    expect(api.open).not.toHaveBeenCalled();
  });
  it("does not replay a consumed click after changing workspace, and requires a fresh explicit intent",async()=>{
    let taken=false;
    const claimOpen=()=>{if(taken)return false;taken=true;return true;};
    await mount({claimOpen});
    expect(api.open).toHaveBeenCalledTimes(1);
    await mount({workspaceRoot:"D:\\other",claimOpen});
    expect(api.open).toHaveBeenCalledTimes(1);
  });

  it("preserves header/sidebar, never creates a fake prompt or opens a shell until explicit Start",async()=>{
    await mount();
    expect(host.querySelector(".ff-terminal-workspace__head")).not.toBeNull();
    expect(host.querySelector(".ff-terminal-workspace__side")).not.toBeNull();
    expect(host.textContent).not.toContain("PS>");
    expect(api.open).not.toHaveBeenCalled();expect(emulator.construct).not.toHaveBeenCalled();
    expect(api.listJobs).toHaveBeenCalledWith({sessionId:"fixture"});
    await React.act(async()=>{button("terminalPanel.start").click();await flush();});
    expect(api.open).toHaveBeenCalledTimes(1);
    expect(api.open.mock.calls[0][0]).not.toHaveProperty("cwd");
    expect(openingToken).toMatch(/^[a-f0-9-]{36}$/);
    expect(emulator.construct).toHaveBeenCalledWith(expect.objectContaining({allowProposedApi:false,scrollback:expect.any(Number),windowOptions:{}}));
    expect(emulator.osc.get(52)?.("clipboard")).toBe(true);
    expect(emulator.osc.get(8)?.("https://fixture.invalid")).toBe(true);
    expect(emulator.write).toHaveBeenCalledWith([228,184,173]);
    await React.act(async()=>{emulator.input?.("中");await flush();});
    expect(api.write).toHaveBeenCalledWith({terminalId:id,dataBase64:"5Lit"});
    expect(host.querySelector(".ff-terminal-workspace__side")?.getAttribute("data-open")).toBe("true");
    await React.act(async()=>{button("terminalPanel.toggleSidebar").click();await flush();});
    expect(host.querySelector(".ff-terminal-workspace__side")?.getAttribute("data-open")).toBe("false");
    expect(api.close).not.toHaveBeenCalled();
  });
  it("on host revoke disposes the emulator, clears the old canvas, then uses the exact clear receipt",async()=>{
    await mount();
    await React.act(async()=>{button("terminalPanel.start").click();await flush();});
    expect(host.querySelector(".fixture-xterm")).not.toBeNull();
    api.close.mockImplementation(async request=>{
      if("displayClearedToken" in request && request.displayClearedToken) {
        expect(emulator.dispose).toHaveBeenCalledTimes(1);expect(host.querySelector(".fixture-xterm")).toBeNull();
        return {ok:true,value:{state:snapshot("closed")}};
      }
      return {ok:true,value:{state:snapshot("closed",{clearToken})}};
    });
    await React.act(async()=>{for(const listener of [...listeners])listener(snapshot("closed",{clearToken}));await flush();});
    expect(api.close).toHaveBeenCalledWith({terminalId:id,displayClearedToken:clearToken});
    expect(emulator.dispose).toHaveBeenCalledTimes(1);
  });
  it("event-driven job snapshots immediately clear and cannot display a late previous-generation list",async()=>{
    await mount();
    expect(button("terminalPanel.stopJob")).toBeTruthy();
    let release!: (value:Awaited<ReturnType<WorkspaceTerminalAPI["listJobs"]>>)=>void;
    const oldResult=await api.listJobs.mock.results[0].value;
    api.listJobs.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
    api.listJobs.mockResolvedValueOnce({ok:false,code:"unauthorized"});
    await React.act(async()=>{for(const fn of jobListeners)fn();await flush();});
    expect(button("terminalPanel.stopJob")).toBeFalsy();
    await React.act(async()=>{for(const fn of jobListeners)fn();release(oldResult);await flush();});
    expect(button("terminalPanel.stopJob")).toBeFalsy();
    expect(api.listJobs).toHaveBeenCalledTimes(3);
    await React.act(async()=>{button("terminalPanel.refreshJobs").click();await flush();});
    expect(button("terminalPanel.stopJob")).toBeTruthy();
    expect(api.listJobs).toHaveBeenCalledTimes(4);
  });
  it("only displays actual scoped jobs, cancellation uses opaque token and never opens the PTY",async()=>{
    await mount();
    expect(button("terminalPanel.stopJob")).toBeTruthy();
    await React.act(async()=>{button("terminalPanel.stopJob").click();await flush();});
    expect(api.stopJob).toHaveBeenCalledWith({sessionId:"fixture",jobToken});
    expect(api.open).not.toHaveBeenCalled();
  });
});

describe("terminal startup hint uses only known readiness facts",()=>{
  it("reports backend unavailable only when the bridge is actually missing",async()=>{
    vi.stubGlobal("workspaceTerminal",undefined);
    await mount();
    expect(host.textContent).toContain("terminalPanel.backendPending");
    expect(button("terminalPanel.start").disabled).toBe(true);
    expect(button("terminalPanel.refreshJobs").disabled).toBe(true);
    expect(api.open).not.toHaveBeenCalled();
  });
  it.each([
    [{mode:undefined,sessionId:undefined,workspaceRoot:undefined},"terminalPanel.workCodeRequired"],
    [{mode:"code" as const,sessionId:undefined,workspaceRoot:undefined},"terminalPanel.sessionWorkspaceRequired"],
    [{mode:"work" as const,workspaceRoot:undefined},"terminalPanel.workspaceRequired"],
  ] as const)("describes the unmet visible prerequisites without a false backend error (%j)",async(patch,key)=>{
    await mount(patch);
    expect(host.textContent).toContain(key);
    expect(host.textContent).not.toContain("terminalPanel.backendPending");
    expect(host.textContent).not.toContain("terminalPanel.denied");
    expect(button("terminalPanel.start").disabled).toBe(true);
    expect(button("terminalPanel.refreshJobs").disabled).toBe(true);
    expect(api.open).not.toHaveBeenCalled();
    expect(api.listJobs).not.toHaveBeenCalled();
    expect(emulator.construct).not.toHaveBeenCalled();
  });
  it("does not infer permission from a workspace path; displays denial only after the real bridge refuses",async()=>{
    await mount();
    expect(host.textContent).not.toContain("terminalPanel.manualNotice");
    expect(host.textContent).not.toContain("terminalPanel.denied");
    expect(button("terminalPanel.start").disabled).toBe(false);
    expect(api.open).not.toHaveBeenCalled();
    api.open.mockResolvedValueOnce({ok:false,code:"unauthorized"});
    api.close.mockResolvedValueOnce({ok:false,code:"closed"});
    await React.act(async()=>{button("terminalPanel.start").click();await flush();});
    expect(host.textContent).toContain("terminalPanel.denied");
    expect(host.textContent).not.toContain("terminalPanel.backendPending");
    expect(emulator.construct).not.toHaveBeenCalled();
    expect(api.read).not.toHaveBeenCalled();
    expect(api.write).not.toHaveBeenCalled();
  });
});
