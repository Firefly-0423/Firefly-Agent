import { describe, expect, it, vi } from "vitest";
import type { TerminalChanged, TerminalReadResult, TerminalReply, TerminalState, WorkspaceTerminalAPI } from "../../../../../shared/user-terminal-types";
import { createTerminalPanelController, type TerminalPanelSurface } from "./terminal-panel-controller";

const attempt="d3d9a773-0705-475a-92ab-4a9d97cb94b9";
const staleAttempt="8d9be0ab-1c46-4fb6-b020-e188aaf6ab56";
const id="12345678-1234-4abc-8abc-123456789012";
const clear="feaf27f1-57cf-4ca8-a281-b4b477b7d34a";
const size={cols:80,rows:24};
const ok=<T>(value:T):TerminalReply<T>=>({ok:true,value});
const state=(phase:TerminalState["phase"]="running",lastSeq=0,extra:Partial<TerminalState>={}):TerminalState=>({
  terminalId:id,openRequestToken:attempt,phase,lastSeq,settled:phase==="closed",exitCode:null,...extra,
});
const defer=<T>()=>{let resolve!:(x:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};};
const flush=async()=>{for(let i=0;i<24;i++) await Promise.resolve();};
function fixture() {
  const listeners=new Set<(e:TerminalChanged)=>void>();
  const api={
    open:vi.fn<WorkspaceTerminalAPI["open"]>(async()=>ok(state())),
    read:vi.fn<WorkspaceTerminalAPI["read"]>(async()=>ok({state:state(),chunks:[],lostBeforeSeq:null,hasMore:false})),
    write:vi.fn<WorkspaceTerminalAPI["write"]>(async()=>ok({acceptedBytes:1})),
    resize:vi.fn<WorkspaceTerminalAPI["resize"]>(async()=>ok(null)),
    close:vi.fn<WorkspaceTerminalAPI["close"]>(async()=>ok({state:state("closed")})),
    listJobs:vi.fn<WorkspaceTerminalAPI["listJobs"]>(async()=>ok({available:true,jobs:[]})),
    stopJob:vi.fn<WorkspaceTerminalAPI["stopJob"]>(),
    onChanged:vi.fn((listener:(e:TerminalChanged)=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener);};}),
  };
  const surface={
    write:vi.fn(async(_bytes:Uint8Array)=>true),
    resize:vi.fn(),
    reset:vi.fn(),
    clear:vi.fn(async()=>true),
  } satisfies TerminalPanelSurface;
  const createSurface=vi.fn(()=>surface);
  const changed=vi.fn(), notifyError=vi.fn();
  const controller=createTerminalPanelController(api as unknown as WorkspaceTerminalAPI,{
    createSurface, createToken:()=>attempt, changed, notifyError,
  });
  return {api,surface,createSurface,changed,notifyError,controller,listeners,emit:(s:TerminalState)=>{for(const listener of listeners)listener(s);}};
}
describe("manual terminal renderer lifecycle",()=>{
  it("never auto opens, subscribes before explicit open, reads real exact bytes once and supports UTF-8 and binary input",async()=>{
    const f=fixture();
    expect(f.api.open).not.toHaveBeenCalled();
    expect(f.createSurface).not.toHaveBeenCalled();
    f.api.open.mockImplementationOnce(async()=>{
      expect(f.listeners.size).toBe(1); return ok(state("running",1));
    });
    f.api.read.mockResolvedValueOnce(ok({state:state("running",1),chunks:[{seq:1,dataBase64:"5Lit"}],lostBeforeSeq:null,hasMore:false}));
    await f.controller.start("session",size);
    await flush();
    expect(f.api.open).toHaveBeenCalledWith({sessionId:"session",...size,openRequestToken:attempt});
    expect(f.api.read).toHaveBeenCalledWith({terminalId:id,afterSeq:0});
    expect(f.surface.write).toHaveBeenCalledTimes(1);
    // The controller zeroes temporary buffers after consumption; capture a copy at the write boundary.
    f.surface.write.mockImplementationOnce(async bytes=>{expect([...bytes]).toEqual([0xe6,0xb5,0x8b]);return true;});
    f.api.read.mockResolvedValueOnce(ok({state:state("running",2),chunks:[{seq:2,dataBase64:"5rWL"}],lostBeforeSeq:null,hasMore:false}));
    f.emit(state("running",2)); await flush();
    f.api.write.mockResolvedValueOnce(ok({acceptedBytes:3}));
    f.controller.write(Uint8Array.from([0xe4,0xb8,0xad])); await flush();
    expect(f.api.write).toHaveBeenCalledWith({terminalId:id,dataBase64:"5Lit"});
    f.controller.write(Uint8Array.of(3)); await flush();
    expect(f.api.write).toHaveBeenLastCalledWith({terminalId:id,dataBase64:"Aw=="});
    f.controller.dispose(); await flush();
  });
  it("an unmounted pending opening cancels by exact attempt before any returned id, ignores stale events and never creates a surface",async()=>{
    const f=fixture(), pending=defer<TerminalReply<TerminalState>>();
    f.api.open.mockReturnValueOnce(pending.promise);
    const opening=f.controller.start("session",size);
    f.emit(state("starting",0,{openRequestToken:staleAttempt}));
    f.controller.dispose();
    expect(f.api.close).toHaveBeenCalledWith({openRequestToken:attempt});
    expect(f.api.close).not.toHaveBeenCalledWith({terminalId:id});
    pending.resolve(ok(state("running",1)));
    await opening; await flush();
    expect(f.createSurface).not.toHaveBeenCalled();
    expect(f.api.read).not.toHaveBeenCalled();
  });
  it("revocation wipes the local viewport first, rejects late reads, then acknowledges actual clear exactly once",async()=>{
    const f=fixture();
    const pending=defer<TerminalReply<TerminalReadResult>>(), cleared=defer<boolean>();
    f.api.read.mockReturnValueOnce(pending.promise);
    f.surface.clear.mockReturnValueOnce(cleared.promise);
    f.api.close.mockImplementation(async request=>ok({state:"displayClearedToken" in request && request.displayClearedToken?state("closed"):state("closed",0,{clearToken:clear})}));
    await f.controller.start("session",size);
    f.emit(state("closing",1,{clearToken:clear}));
    f.emit(state("closed",1,{clearToken:clear}));
    expect(f.surface.clear).toHaveBeenCalledTimes(1);
    expect(f.api.close).not.toHaveBeenCalledWith({terminalId:id,displayClearedToken:clear});
    pending.resolve(ok({state:state("running",1),chunks:[{seq:1,dataBase64:"c2VjcmV0"}],lostBeforeSeq:null,hasMore:false}));
    await flush(); expect(f.surface.write).not.toHaveBeenCalled();
    f.controller.write(Uint8Array.of(65)); expect(f.api.write).not.toHaveBeenCalled();
    cleared.resolve(true); await flush();
    expect(f.api.close.mock.calls.filter(([q])=>"displayClearedToken" in q && q.displayClearedToken===clear)).toHaveLength(1);
    expect(f.listeners.size).toBe(0);
  });
  it("never acknowledges display clear if actual surface disposal fails",async()=>{
    const f=fixture();
    await f.controller.start("session",size);
    f.surface.clear.mockResolvedValueOnce(false);
    f.emit(state("closed",0,{clearToken:clear}));
    await flush();
    expect(f.api.close.mock.calls.some(([q])=>(q as any).displayClearedToken===clear)).toBe(false);
    f.controller.dispose();
  });
  it("serializes output pages, marks a lost range and does not paint data after disposal",async()=>{
    const f=fixture(), writing=defer<boolean>();
    f.surface.write.mockReturnValueOnce(writing.promise);
    f.api.open.mockResolvedValueOnce(ok(state("running",6)));
    f.api.read.mockResolvedValueOnce(ok({state:state("running",6),chunks:[{seq:5,dataBase64:"YQ=="}],lostBeforeSeq:5,hasMore:true}));
    f.api.read.mockResolvedValueOnce(ok({state:state("running",6),chunks:[{seq:6,dataBase64:"Yg=="}],lostBeforeSeq:null,hasMore:false}));
    await f.controller.start("session",size);
    f.emit(state("running",6)); await flush();
    expect(f.surface.reset).toHaveBeenCalledTimes(1);
    expect(f.api.read).toHaveBeenCalledTimes(1);
    writing.resolve(true); await flush();
    expect(f.api.read).toHaveBeenNthCalledWith(2,{terminalId:id,afterSeq:5});
    expect(f.surface.write).toHaveBeenCalledTimes(2);
    f.controller.dispose(); await flush();
  });
  it("does not retry rejected input or accept hidden zero viewport; resize only after host acceptance",async()=>{
    const f=fixture(); await f.controller.start("session",size); await flush();
    f.api.write.mockResolvedValueOnce({ok:false,code:"queue_limit"});
    f.controller.write(Uint8Array.of(65));
    f.controller.write(Uint8Array.of(66));
    await flush(); expect(f.api.write).toHaveBeenCalledTimes(1);
    expect(f.notifyError).toHaveBeenCalledWith("queue_limit");
    f.controller.resize({cols:0,rows:0});
    expect(f.api.resize).not.toHaveBeenCalled();
    f.controller.resize({cols:100,rows:40}); await flush();
    expect(f.api.resize).toHaveBeenCalledWith({terminalId:id,cols:100,rows:40});
    expect(f.surface.resize).toHaveBeenCalledWith({cols:100,rows:40});
    f.controller.dispose(); await flush();
  });
});
