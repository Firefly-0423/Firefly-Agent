import { describe, expect, it, vi } from "vitest";
import { DesktopControlGrant } from "./desktop-control-grant";
import { BackgroundExecutor } from "./background-executor";
import type { DesktopAction } from "./desktop-action";

function fixture(windowClass = "Win32", response:unknown = { content: [{ type:"text", text:"✅ Scrolled pid 42 down via 2× SB_LINEDOWN message(s)." }] }) {
  const authority = new DesktopControlGrant(() => null, () => {});
  authority.selectMode("background");
  const grant = authority.grant("background",authority.getGrant());
  const target = { hwnd: 7, pid:42, processStart:"555", app:"editor.exe", title:"draft", windowClass, validate:()=>true, signal:new AbortController().signal };
  const nodes = [{element_index:1,element_token:"s1234abcd:1",role:"Edit",enabled:true,is_password:false,label:"Draft",value:"do not expose"},
    {element_index:2,element_token:"s1234abcd:2",role:"Button",enabled:true,is_password:false,label:"Zoom"}];
  const port = {live:vi.fn(async()=>true),observe:vi.fn(async()=>({pid:42,window_id:7,snapshot_id:"s1234abcd",elements:nodes})),
    write:vi.fn(async(_cmd:unknown,_signal: AbortSignal)=>response),close:vi.fn(async()=>{})};
  const exec = new BackgroundExecutor(authority,port);
  const observe = ()=>exec.observe(grant,target);
  return {exec,port,target,authority,grant,nodes,observe,perform:async(action:DesktopAction)=>exec.act(grant,target,await observe(),action)};
}
const scroll = {kind:"scroll",direction:"down",amount:2} as const;

describe("pinned background lane",()=>{
  it("window scroll cannot invoke the indexed UIA branch",async()=>{
    const f=fixture();
    expect((await f.perform(scroll)).state).toBe("delivered");
    expect(f.port.write.mock.calls[0][0]).toEqual({name:"scroll",arguments:{pid:42,window_id:7,scope:"window",delivery_mode:"background",by:"line",direction:"down",amount:2}});
  });
  it.each([[ "Chrome_WidgetWin_1",scroll ],["Win32",{...scroll,elementRef:"x"}],["Win32",{kind:"click",x:3,y:5}],
    ["Win32",{kind:"click",modifier:"ctrl"}], ["HwndWrapper[app]",{kind:"type",text:"中文"}], ["Win32",{kind:"key",key:"Enter"}],
    ["Win32",{kind:"type",text:"C:\\Users\\abc\\.ssh"}], ["Win32",{kind:"type",text:"line\n"}]] as const)("rejects unsupported %s %o",async(cls,a)=>{
    const f=fixture(cls), frame=await f.observe();
    const action = a.kind==="scroll" || "x" in a ? a:{...a,elementRef:frame.nodes[0].elementRef};
    expect((await f.exec.act(f.grant,f.target,frame,action)).state).toBe("background_unavailable");
    expect(f.port.write).not.toHaveBeenCalled();
  });
  it("does not leak values or handles; consumes references, blocks stale grants and unsafe controls",async()=>{
    const f=fixture("Chrome_WidgetWin_1"); f.nodes[1].label="确认转账";
    const frame=await f.observe();
    expect(JSON.stringify(frame)).not.toMatch(/do not expose|s1234abcd|确认转账/);
    expect((await f.exec.act(f.grant,f.target,{...frame},scroll)).state).toBe("background_unavailable");
    f.authority.revoke();
    expect((await f.exec.act(f.grant,f.target,frame,scroll)).state).toBe("cancelled");
    expect(f.port.write).not.toHaveBeenCalled();
  });
  it.each([["ax",true,"confirmed"],["key_events",true,"delivered"],["ax",false,"delivered"]])("classifies %s with verified %s",async(path,verified,state)=>{
    const f=fixture("Win32",{content:[],structuredContent:{path,verified,verify:verified?"confirmed":"unreadable",effect:verified?"confirmed":"unverifiable"}});
    const frame=await f.observe(),a={kind:"type",text:"中文",elementRef:frame.nodes[0].elementRef} as const;
    expect((await f.exec.act(f.grant,f.target,frame,a)).state).toBe(state);
    expect(f.port.write.mock.calls[0][0]).toMatchObject({name:"type_text",arguments:{element_token:"s1234abcd:1",delivery_mode:"background"}});
    expect((await f.exec.act(f.grant,f.target,frame,a)).state).toBe("background_unavailable");
    expect(f.port.write).toHaveBeenCalledTimes(1);
  });
  it("uses the indexed no-raise Chromium click only and never posts arbitrary modifiers",async()=>{
    const f=fixture("Chrome_WidgetWin_1",{content:[],structuredContent:{path:"post_message",effect:"unverifiable"}});
    let frame=await f.observe();
    const bad={kind:"click" as const,elementRef:frame.nodes[1].elementRef,modifier:"shift"};
    expect((await f.exec.act(f.grant,f.target,frame,bad)).state).toBe("background_unavailable");
    frame=await f.observe();
    expect((await f.exec.act(f.grant,f.target,frame,{kind:"click",elementRef:frame.nodes[1].elementRef})).state).toBe("delivered");
    expect(f.port.write).toHaveBeenCalledTimes(1);
    expect(f.port.write.mock.calls[0][0]).toMatchObject({name:"click",arguments:{button:"left",count:1,delivery_mode:"background",element_token:"s1234abcd:2"}});
  });
  it("revalidates live creation time at the last boundary and fails closed on identity churn",async()=>{
    const f=fixture();
    const frame=await f.observe();
    f.port.live.mockResolvedValueOnce(false);
    expect((await f.exec.act(f.grant,f.target,frame,scroll)).state).toBe("background_unavailable");
    expect(f.port.live).toHaveBeenCalledTimes(2);
    expect(f.port.write).not.toHaveBeenCalled();
  });
  it("rechecks only exit proof after a rejected close without retrying a background write",async()=>{
    const f=fixture();
    await f.perform(scroll);
    f.port.close.mockRejectedValueOnce(Error("desktop_exit_unconfirmed"));
    const first=f.exec.close();
    expect(f.exec.close()).toBe(first);
    await expect(first).rejects.toThrow("desktop_exit_unconfirmed");
    await expect(f.exec.close()).resolves.toBeUndefined();
    await f.exec.close();
    expect(f.port.close).toHaveBeenCalledTimes(2);
    expect(f.port.write).toHaveBeenCalledOnce();
    await expect(f.observe()).rejects.toThrow();
  });
  it("disconnect after write cannot be replayed",async()=>{
    const f=fixture(); f.port.write.mockRejectedValueOnce(Error("disconnect"));
    expect((await f.perform(scroll)).state).toBe("unknown");
    await expect(f.observe()).rejects.toThrow();
    expect(f.port.write).toHaveBeenCalledTimes(1);
  });
});