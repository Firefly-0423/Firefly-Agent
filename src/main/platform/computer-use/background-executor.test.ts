import * as crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DesktopControlGrant } from "./desktop-control-grant";
import { BackgroundExecutor, getStableBackgroundNodeKey } from "./background-executor";
import type { DesktopAction } from "./desktop-action";

// A writable, file-local module facade; untouched methods retain the actual Node implementation.
vi.mock("node:crypto", async importOriginal => ({ ...await importOriginal<typeof import("node:crypto")>() }));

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
    expect(await f.exec.act(f.grant,f.target,frame,a)).toEqual(state === "confirmed"
      ? { state, verification: "exact_text_readback" } : { state });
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
describe("capability-bound native editors", () => {
  const text = "M7-FIXTURE-PRINTABLE";
  const privateLabel = "PRIVATE_DOCUMENT_CONTENT";
  const document = {
    element_index: 1, element_token: "s1234abcd:1", role: "Document", enabled: true,
    label: privateLabel, actions: ["set_value"],
    // Pinned Cua Driver omits the affirmative non-password flag for Document.
  };
  const editorProof = [42, 7, 331] as const;

  function documentFixture(app: string, windowClass: string, nodes: Record<string, unknown>[] = [document]) {
    const authority = new DesktopControlGrant(() => null, () => {});
    authority.selectMode("background");
    const grant = authority.grant("background", authority.getGrant());
    const target = {
      hwnd: 7, pid: 42, processStart: "555", app, title: "fixture", windowClass,
      validate: () => true, signal: new AbortController().signal,
    };
    const nativeEditor = {
      probe: vi.fn(async (_target: typeof target, _signal: AbortSignal): Promise<readonly number[] | undefined> => editorProof),
      insert: vi.fn(async (_target: typeof target, _proof: readonly number[], _text: string, _signal: AbortSignal): Promise<import("./desktop-action").DesktopOutcome> =>
        ({ state: "confirmed", verification: "exact_text_readback" })),
    };
    const port = {
      live: vi.fn(async () => true),
      observe: vi.fn(async () => ({ pid: 42, window_id: 7, snapshot_id: "s1234abcd", elements: nodes })),
      write: vi.fn(async () => { throw Error("an editor must not fall back to general input"); }),
      close: vi.fn(async () => {}),
      nativeEditor,
    };
    const exec = new BackgroundExecutor(authority, port);
    const observe = () => exec.observe(grant, target);
    return { exec, observe, authority, target, grant, nativeEditor, port };
  }

  it.each([
    ["writer-fixture.exe", "NativeEditorHost"],
    ["different-notes.exe", "AnotherNativeSurface"],
  ])("admits a proven editor in %s by live capability, writes once, and shares only the verification state", async (app, cls) => {
    const f = documentFixture(app, cls);
    // Keep both public references distinct and deterministic: random IDs can contain the private runtime-ID sentinel.
    const snapshotId = "11111111-1111-4111-8111-111111111111";
    const elementRef = "22222222-2222-4222-8222-222222222222";
    const ids = vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(snapshotId).mockReturnValueOnce(elementRef);
    let frame: Awaited<ReturnType<typeof f.observe>>;
    try {
      frame = await f.observe();
      expect(ids).toHaveBeenCalledTimes(2);
    } finally { ids.mockRestore(); }
    expect(frame).toStrictEqual({ snapshotId, nodes: [{ role: "Document", name: "Document editor", elementRef, actions: ["type"] }] });
    expect(f.nativeEditor.probe).toHaveBeenCalledExactlyOnceWith(f.target, expect.any(AbortSignal));
    expect(frame.nodes).toEqual([{ role: "Document", name: expect.any(String), elementRef: expect.any(String), actions: ["type"] }]);
    expect(JSON.stringify(frame)).not.toMatch(/PRIVATE_DOCUMENT_CONTENT|primary-editor|s1234abcd|331/);
    const action = { kind: "type" as const, elementRef: frame.nodes[0].elementRef, text };
    expect(await f.exec.act(f.grant, f.target, frame, action)).toEqual({ state: "confirmed", verification: "exact_text_readback" });
    expect(await f.exec.act(f.grant, f.target, frame, action)).toEqual({ state: "background_unavailable" });
    expect(f.nativeEditor.insert).toHaveBeenCalledExactlyOnceWith(f.target, editorProof, text, expect.any(AbortSignal));
    expect(f.port.write).not.toHaveBeenCalled();
    await f.exec.close();
  });

  it("does not issue any write if the native non-password/empty control proof is unavailable", async () => {
    const f = documentFixture("writer.exe", "NativeEditorHost");
    f.nativeEditor.probe.mockResolvedValueOnce(undefined);
    const frame = await f.observe();
    expect(frame.nodes).toHaveLength(0);
    expect(await f.exec.act(f.grant, f.target, frame, { kind: "type", elementRef: "unproven", text })).toEqual({ state: "background_unavailable" });
    expect(f.nativeEditor.insert).not.toHaveBeenCalled();
    expect(f.port.write).not.toHaveBeenCalled();
    await f.exec.close();
  });

  it.each([
    [ [{ ...document, in_web_content: true }], "web descendant" ],
    [ [{ ...document, actions: ["read"] }], "nonwritable control" ],
    [ [{ ...document, value: "Existing native text" }], "nonempty control" ],
    [ [document, { ...document, element_index: 2, element_token: "s1234abcd:2" }], "multiple possible document controls" ],
    [ [{ ...document, label: "password field" }], "sensitive control label" ],
  ] as const)("does not probe or expose less trusted documents: %s (%s)", async (nodes) => {
    const f = documentFixture("writer.exe", "NativeEditorHost", [...nodes]);
    expect((await f.observe()).nodes).toHaveLength(0);
    expect(f.nativeEditor.probe).not.toHaveBeenCalled();
    expect(f.nativeEditor.insert).not.toHaveBeenCalled();
    await f.exec.close();
  });

  it("does not attempt native read or input in a window containing a known password control", async () => {
    const f = documentFixture("writer.exe", "NativeEditorHost", [document, {
      ...document, role: "Edit", is_password: true, element_index: 2, element_token: "s1234abcd:2",
    }]);
    await expect(f.observe()).rejects.toThrow("background_unavailable");
    expect(f.nativeEditor.probe).not.toHaveBeenCalled();
    expect(f.nativeEditor.insert).not.toHaveBeenCalled();
    await f.exec.close();
  });

  it("never falls back or replays a native editor write after an uncertain effect", async () => {
    const f = documentFixture("writer.exe", "NativeEditorHost");
    const frame = await f.observe();
    const action = { kind: "type" as const, elementRef: frame.nodes[0].elementRef, text };
    f.nativeEditor.insert.mockResolvedValueOnce({ state: "unknown" });
    expect(await f.exec.act(f.grant, f.target, frame, action)).toEqual({ state: "unknown" });
    expect(await f.exec.act(f.grant, f.target, frame, action)).toEqual({ state: "cancelled" });
    expect(f.nativeEditor.insert).toHaveBeenCalledOnce();
    expect(f.port.write).not.toHaveBeenCalled();
    await f.exec.close();
  });

  it("assigns stable distinct Main-only keys to same-named buttons across rotating snapshots", async () => {
    const f = fixture("Chrome_WidgetWin_1");
    f.port.observe
      .mockResolvedValueOnce({
        pid: 42, window_id: 7, snapshot_id: "s1111aaaa",
        elements: [
          { element_index: 1, element_token: "s1111aaaa:1", role: "Button", enabled: true, is_password: false, label: "Apply" },
          { element_index: 2, element_token: "s1111aaaa:2", role: "Button", enabled: true, is_password: false, label: "Apply" },
        ],
      })
      .mockResolvedValueOnce({
        pid: 42, window_id: 7, snapshot_id: "s2222bbbb",
        elements: [
          { element_index: 1, element_token: "s2222bbbb:1", role: "Button", enabled: true, is_password: false, label: "Apply" },
          { element_index: 2, element_token: "s2222bbbb:2", role: "Button", enabled: true, is_password: false, label: "Apply" },
        ],
      });
    const frame1 = await f.exec.observe(f.grant, f.target);
    const frame2 = await f.exec.observe(f.grant, f.target);
    const k1a = getStableBackgroundNodeKey(frame1, frame1.nodes[0]!.elementRef);
    const k1b = getStableBackgroundNodeKey(frame1, frame1.nodes[1]!.elementRef);
    const k2a = getStableBackgroundNodeKey(frame2, frame2.nodes[0]!.elementRef);
    const k2b = getStableBackgroundNodeKey(frame2, frame2.nodes[1]!.elementRef);
    expect(k1a).toBeDefined();
    expect(k1b).toBeDefined();
    expect(k1a).not.toBe(k1b);
    expect(k1a).toBe(k2a);
    expect(k1b).toBe(k2b);
    await f.exec.close();
  });
});
