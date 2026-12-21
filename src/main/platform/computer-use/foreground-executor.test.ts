import { it, expect, vi } from "vitest";
import { DesktopControlGrant } from "./desktop-control-grant";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import {
  ForegroundExecutor,
  captureForegroundWindow,
  captureForegroundWindowPid,
  createForegroundExecutor,
  createNativeBackgroundEditor,
  restoreForegroundWindow,
} from "./foreground-executor";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, lstatSync: (file: string) => file.endsWith("firefly-desktop-input.exe")
    ? { isFile: () => true } : fs.lstatSync(file) };
});
vi.mock("electron", () => ({ nativeImage: { createFromBitmap: () => ({
  getSize: () => ({ width: 1, height: 1 }), toPNG: () => Buffer.from("qa"),
}) }}));
import type { ScreenAction } from "./desktop-action";
function make(clearBannerPath?: (display: import("./desktop-action").DesktopDisplay, action: ScreenAction) => boolean) {
  const auth=new DesktopControlGrant(()=>({selectedMode:"foreground"}),()=>{}),grant=auth.grant("foreground",auth.getGrant()),stop=new AbortController();
  const target={display:{left:-1920,top:23,width:240,height:180},signal:stop.signal,validate:()=>true};
  const port={capture:vi.fn(async(_display:unknown,_signal:AbortSignal,_point?:unknown)=>({image:{png:Buffer.from("test"),width:240,height:180},binding:{left:-1920,top:23,width:240,height:180}})),
    send:vi.fn(async(_binding:unknown,_action:unknown,_signal:AbortSignal)=>({state:"delivered" as const})),close:vi.fn(async()=>{})};
  const executor=new ForegroundExecutor(auth,port,clearBannerPath);
  return {auth,grant,target,stop,port,executor,observe:()=>executor.observe(grant,target)};
}
it.each([{kind:"click",x:120,y:10},{kind:"move",x:1,y:1},{kind:"drag",x:0,y:0,toX:55,toY:10},{kind:"wheel",x:10,y:2,delta:-120},
  {kind:"type",text:"https://example.org/docs"},{kind:"type",text:"http://localhost:8080/path"},{kind:"type",text:"http://example.org"},{kind:"type",text:"流萤🪽"},{kind:"key",key:"Ctrl+A"},{kind:"key",key:"enter"},{kind:"key",key:"win"},{kind:"key",key:"ctrl+l"}])("binds one shot %j",async(a)=>{
  const f=make(), frame=await f.observe(), action=a as ScreenAction;
  expect((await f.executor.act(f.grant,f.target,frame,action)).state).toBe("delivered");
  expect(f.port.send.mock.calls[0][0]).toEqual(f.target.display);
  expect(frame.nodes).toEqual([]);
  expect((await f.executor.act(f.grant,f.target,frame,action)).state).toBe("foreground_unavailable");
  expect(f.port.send).toHaveBeenCalledTimes(1);
});
it.each([{kind:"click",x:240,y:2},{kind:"drag",x:0,y:0,toX:-1,toY:10},{kind:"wheel",x:0,y:1,delta:0},
  {kind:"type",text:"C:/Windows"},{kind:"type",text:"https://user:pass@example.org"},{kind:"type",text:"https://example.org/secret"},{kind:"type",text:"hello\n"},{kind:"key",key:"Alt+F4"},{kind:"key",key:"Ctrl+Enter"}])("denies %j",async(a)=>{
  const f=make(), frame=await f.observe(), action=a as ScreenAction;
  expect((await f.executor.act(f.grant,f.target,frame,action)).state).toBe("foreground_unavailable");
  expect(f.port.send).not.toHaveBeenCalled();
});
it.each(["stop","revoke"])("aborts worker on %s and never replays",async(kind)=>{
  const f=make(),frame=await f.observe();
  f.port.send.mockImplementationOnce(async(_b,_a,signal)=>new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(Error("aborted")))));
  const pending=f.executor.act(f.grant,f.target,frame,{kind:"click",x:1,y:2});
  if(kind==="stop")f.stop.abort();else f.auth.revoke();
  expect((await pending).state).toBe("unknown");
  expect(f.port.close).toHaveBeenCalledOnce();
  await expect(f.observe()).rejects.toThrow();
});

it("delivers a fresh settled frame marked only with the preceding click", async () => {
  const f=make(), before=await f.observe();
  expect(await f.executor.act(f.grant,f.target,before,{kind:"click",x:78,y:99})).toEqual({state:"delivered"});
  const fresh=await f.observe();
  expect(fresh.snapshotId).not.toEqual(before.snapshotId);
  expect(f.port.capture.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(f.port.capture.mock.calls.at(-1)?.[2]).toEqual({x:78,y:99});
  await f.observe();
  expect(f.port.capture.mock.calls.at(-1)?.[2]).toBeUndefined();
  await f.executor.close();
});

it("rejects a bogus returned physical monitor even with matching image dimensions", async () => {
  const f=make();
  f.port.capture.mockResolvedValueOnce({image:{png:Buffer.from("test"),width:240,height:180},
    binding:{left:0,top:0,width:240,height:180}});
  await expect(f.observe()).rejects.toThrow("foreground_unavailable");
  expect(f.port.send).not.toHaveBeenCalled();
});

it("refuses old UIA fields and forged display inputs", async () => {
  const f=make(), frame=await f.observe();
  const action={kind:"type" as const, text:"流萤", elementRef:"old", display:f.target.display};
  expect(await f.executor.act(f.grant,f.target,frame,action))
    .toEqual({state:"foreground_unavailable",reason:"action_not_admitted"});
  expect(f.port.send).not.toHaveBeenCalled();
});

it.each([
  ["released", 0, true], ["released", 1, false], ["release_failed", 0, false],
  ["released\nunexpected", 0, false],
] as const)("requires a late native ACK AND successful exit (%s/%d)", async (ack, code, confirmed) => {
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const display = { left: -1, top: 0, width: 1, height: 1 };
  const worker = () => Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn() }),
    stdout: new EventEmitter(), kill: vi.fn(),
  });
  const capture = worker(), input = worker();
  capture.stdin.write.mockImplementation(() => {
    capture.stdout.emit("data", Buffer.concat([Buffer.from(JSON.stringify({binding:display})+"\n"), Buffer.alloc(4)]));
    capture.emit("close", 0);
  });
  const start = vi.mocked(spawn);
  start.mockReset().mockReturnValueOnce(capture as unknown as ReturnType<typeof spawn>)
    .mockReturnValueOnce(input as unknown as ReturnType<typeof spawn>);
  try {
    const f=make();
    const target={ ...f.target, display };
    const executor=createForegroundExecutor({binaryPath:resolve("firefly-desktop-input.exe"),authority:f.auth});
    const frame=await executor.observe(f.grant,target);
    const action=executor.act(f.grant,target,frame,{kind:"click",x:0,y:0});
    const shut=expect(executor.close()).rejects.toThrow("desktop_release_unconfirmed");
    await vi.advanceTimersByTimeAsync(1501);
    await shut;
    expect(await action).toEqual({state:"unknown"});
    input.stdout.emit("data", Buffer.from("unknown\n"+ack+"\n"));
    await expect(executor.close()).rejects.toThrow("desktop_release_unconfirmed");
    input.emit("close", code);
    if (confirmed) await expect(executor.close()).resolves.toBeUndefined();
    else await expect(executor.close()).rejects.toThrow("desktop_release_unconfirmed");
    await expect(executor.observe(f.grant,target)).rejects.toThrow("foreground_unavailable");
    expect(start).toHaveBeenCalledTimes(2);
    expect(input.stdin.end).toHaveBeenCalledExactlyOnceWith("stop\n");
    expect(input.stdin.write).toHaveBeenCalledOnce();
    expect(input.kill).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it("propagates failed release acknowledgement to the stop owner",async()=>{
  const f=make();await f.observe();
  f.port.close.mockRejectedValueOnce(Error("desktop_release_unconfirmed"));
  f.stop.abort();
  await expect(f.executor.close()).rejects.toThrow("desktop_release_unconfirmed");
  await expect(f.observe()).rejects.toThrow("foreground_unavailable");
});

it("rechecks the same stopped worker until late release and exit are both proven without ever replaying",async()=>{
  const f=make(),frame=await f.observe();
  await f.executor.act(f.grant,f.target,frame,{kind:"click",x:2,y:3});
  let released=false,exited=false;
  f.port.close.mockImplementation(async()=>{if(!released || !exited)throw Error("desktop_release_unconfirmed");});
  const first=f.executor.close();
  expect(f.executor.close()).toBe(first);
  await expect(first).rejects.toThrow("desktop_release_unconfirmed");
  released=true;
  await expect(f.executor.close()).rejects.toThrow("desktop_release_unconfirmed");
  exited=true;
  await expect(f.executor.close()).resolves.toBeUndefined();
  await f.executor.close();
  expect(f.port.close).toHaveBeenCalledTimes(3);
  expect(f.port.send).toHaveBeenCalledOnce();
  await expect(f.observe()).rejects.toThrow();
});
it("never unlocks when release proof never arrives", async()=>{
  const f=make();
  await f.observe();
  f.port.close.mockRejectedValue(Error("desktop_release_unconfirmed"));
  for(let i=0;i<3;i++)await expect(f.executor.close()).rejects.toThrow("desktop_release_unconfirmed");
  await expect(f.observe()).rejects.toThrow();
  expect(f.port.send).not.toHaveBeenCalled();
});
it("reports banner_path_blocked for a physical path crossing Stop before native input",async()=>{
  const clear=vi.fn(()=>false);
  const f=make(clear);
  const display={left:-3840,top:-30,width:3840,height:2160};
  f.target.display=display;
  f.port.capture.mockResolvedValue({binding:display,image:{width:1920,height:1080,png:Buffer.from("scaled")}});
  const action={kind:"drag" as const,x:0,y:0,toX:1919,toY:1079};
  const frame=await f.observe();
  expect(clear).not.toHaveBeenCalled();
  expect(await f.executor.act(f.grant,f.target,frame,action)).toEqual({state:"foreground_unavailable",reason:"banner_path_blocked"});
  expect(clear).toHaveBeenCalledWith(display,{...action,toX:3839,toY:2159});
  expect(f.port.send).not.toHaveBeenCalled();
  await f.executor.act(f.grant,f.target,await f.observe(),{kind:"key",key:"tab"});
  expect(f.port.send).toHaveBeenCalledOnce();
  await f.executor.close();
  expect(clear).toHaveBeenCalledOnce();
});

it("maps a scaled full-display drag to physical pixels once and keeps negative origin in binding", async () => {
  const f=make();
  const display={left:-3840,top:-30,width:3840,height:2160};
  f.target.display=display;
  f.port.capture.mockResolvedValue({binding:display,image:{width:1920,height:1080,png:Buffer.from("scaled")}});
  const frame=await f.observe();
  const action={kind:"drag" as const,x:0,y:0,toX:1919,toY:1079};
  expect(await f.executor.act(f.grant,f.target,frame,action)).toEqual({state:"delivered"});
  expect(f.port.send).toHaveBeenCalledWith(display,{...action,toX:3839,toY:2159},expect.any(AbortSignal));
  await f.executor.close();
});

it("does not accept physical coordinates outside the image sent to the model", async () => {
  const f=make();
  const display={left:0,top:0,width:3840,height:2160};
  f.target.display=display;
  f.port.capture.mockResolvedValue({binding:display,image:{width:1920,height:1080,png:Buffer.from("scaled")}});
  const frame=await f.observe();
  expect(await f.executor.act(f.grant,f.target,frame,{kind:"click",x:1920,y:5}))
    .toEqual({state:"foreground_unavailable",reason:"action_not_admitted"});
  expect(f.port.send).not.toHaveBeenCalled();
  await f.executor.close();
});

it("does not deliver a new image when stopped while waiting for visual feedback", async () => {
  const f=make(), frame=await f.observe();
  await f.executor.act(f.grant,f.target,frame,{kind:"click",x:12,y:23});
  const pending=f.observe();
  f.stop.abort();
  await expect(pending).rejects.toThrow();
  expect(f.port.capture).toHaveBeenCalledOnce();
  expect(f.port.send).toHaveBeenCalledOnce();
});

it.each([["Ctrl+Esc","ctrl+escape"],["Return","enter"],["Control_L + L","ctrl+l"]])(
  "normalizes common shortcut input %s before native dispatch", async (key, canonical) => {
    const f=make(), frame=await f.observe();
    expect(await f.executor.act(f.grant,f.target,frame,{kind:"key",key})).toEqual({state:"delivered"});
    expect(f.port.send.mock.calls[0]?.[1]).toEqual({kind:"key",key:canonical});
    await f.executor.close();
  },
);

function editorWorker(response: string, code = 0) {
  const worker = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn() }),
    stdout: new EventEmitter(), kill: vi.fn(),
  });
  worker.stdin.write.mockImplementation(() => {
    worker.stdout.emit("data", Buffer.from(response));
    worker.emit("close", code);
  });
  return worker;
}

it("forwards only a projected approved window and exact editor proof over native private stdin", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const probe = editorWorker("[41,2,88]\n");
  const insert = editorWorker("confirmed\nreleased\n");
  const start = vi.mocked(spawn);
  start.mockReset().mockReturnValueOnce(probe as unknown as ReturnType<typeof spawn>)
    .mockReturnValueOnce(insert as unknown as ReturnType<typeof spawn>);
  const identity = { pid: 41, hwnd: 2, processStart: "71", app: "fixture.exe", title: "Test", windowClass: "NativeSurface" };
  const target = { ...identity, signal: new AbortController().signal, validate: () => true };
  const path = resolve("firefly-desktop-input.exe");
  const port = createNativeBackgroundEditor(path);
  try {
    const id = await port.probe(target, target.signal);
    expect(id).toEqual([41,2,88]);
    expect(await port.insert(target, id!, "ready", target.signal))
      .toEqual({ state: "confirmed", verification: "exact_text_readback" });
    expect(JSON.parse(probe.stdin.write.mock.calls[0]![0])).toEqual({ op: "uia_editor_probe", target: identity });
    expect(JSON.parse(insert.stdin.write.mock.calls[0]![0])).toEqual({
      op: "uia_editor_insert", target: identity, runtime_id: [41,2,88], text: "ready",
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledWith(path, [], expect.objectContaining({ shell: false, windowsHide: true }));
  } finally { await port.close(); start.mockReset(); vi.unstubAllGlobals(); }
});

it.each([
 ["confirmed\n", 0], ["confirmed\nreleased\n", 1], ["confirmed\nrelease_failed\n", 0],
])("does not surface a native editor success without release and process exit (%s/%s)", async (reply, exitCode) => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const start = vi.mocked(spawn);
  start.mockReset().mockReturnValueOnce(editorWorker(reply, exitCode) as unknown as ReturnType<typeof spawn>);
  const target = { pid: 41, hwnd: 2, processStart: "71", app: "editor.exe", title: "Test", windowClass: "NativeSurface",
    signal: new AbortController().signal, validate: () => true };
  const port = createNativeBackgroundEditor(resolve("firefly-desktop-input.exe"));
  try {
    await expect(port.insert(target, [41,2,88], "ready", target.signal)).rejects.toThrow("desktop_input_unconfirmed");
    await expect(port.close()).rejects.toThrow("desktop_release_unconfirmed");
    expect(start).toHaveBeenCalledOnce();
  } finally { start.mockReset(); vi.unstubAllGlobals(); }
});

it("captures and conditionally restores the foreground window over native private stdin", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const identity = { pid: 4120, hwnd: 98304, processStart: "133800000000000000", app: "notepad.exe", title: "Notes", windowClass: "Notepad" };
  const captureWorker = editorWorker(JSON.stringify(identity) + "\n");
  const restoreWorker = editorWorker("restored\n");
  const skippedWorker = editorWorker("skipped\n");
  const start = vi.mocked(spawn);
  start.mockReset()
    .mockReturnValueOnce(captureWorker as unknown as ReturnType<typeof spawn>)
    .mockReturnValueOnce(restoreWorker as unknown as ReturnType<typeof spawn>)
    .mockReturnValueOnce(skippedWorker as unknown as ReturnType<typeof spawn>);
  const bin = resolve("firefly-desktop-input.exe");
  const signal = new AbortController().signal;
  try {
    expect(await captureForegroundWindow(bin, signal)).toEqual(identity);
    expect(await restoreForegroundWindow(bin, 777, identity, signal)).toBe(true);
    expect(await restoreForegroundWindow(bin, 777, identity, signal)).toBe(false);
    expect(JSON.parse(captureWorker.stdin.write.mock.calls[0]![0])).toEqual({ op: "foreground_window" });
    expect(JSON.parse(restoreWorker.stdin.write.mock.calls[0]![0])).toEqual({
      op: "restore_foreground_window",
      expected_current_pid: 777,
      target: identity,
    });
    expect(await restoreForegroundWindow(bin, 0, identity, signal)).toBe(false);
    expect(start).toHaveBeenCalledTimes(3);
  } finally { start.mockReset(); vi.unstubAllGlobals(); }
});

it("returns null when native foreground capture reports null or an excluded process", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const nullWorker = editorWorker("null\n");
  const start = vi.mocked(spawn);
  start.mockReset().mockReturnValueOnce(nullWorker as unknown as ReturnType<typeof spawn>);
  try {
    expect(await captureForegroundWindow(resolve("firefly-desktop-input.exe"), new AbortController().signal)).toBeNull();
  } finally { start.mockReset(); vi.unstubAllGlobals(); }
});

it("captureForegroundWindowPid returns raw OS pid (including own electron.exe) or null", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const selfWorker = editorWorker(JSON.stringify({ pid: 9999, app: "electron.exe" }) + "\n");
  const nullWorker = editorWorker("null\n");
  const start = vi.mocked(spawn);
  start.mockReset()
    .mockReturnValueOnce(selfWorker as unknown as ReturnType<typeof spawn>)
    .mockReturnValueOnce(nullWorker as unknown as ReturnType<typeof spawn>);
  const bin = resolve("firefly-desktop-input.exe");
  const signal = new AbortController().signal;
  try {
    expect(await captureForegroundWindowPid(bin, signal)).toBe(9999);
    expect(await captureForegroundWindowPid(bin, signal)).toBeNull();
  } finally { start.mockReset(); vi.unstubAllGlobals(); }
});

it("ForegroundExecutor scales double_click and right_click coordinates and records lastClick marker", async () => {
  const auth = new DesktopControlGrant(() => undefined, () => {});
  auth.selectMode("foreground");
  const grant = auth.grant("foreground", auth.getGrant());
  const display = { left: 0, top: 0, width: 3840, height: 2160 };
  const target = { display, signal: new AbortController().signal, validate: () => true };
  const captureCalls: Array<{ lastClick?: { x: number; y: number } }> = [];
  const sendCalls: Array<{ action: unknown }> = [];
  const executor = new ForegroundExecutor(auth, {
    async capture(binding, _signal, lastClick) {
      captureCalls.push({ lastClick });
      return { binding, image: { width: 1920, height: 1080, png: Buffer.from("png") } };
    },
    async send(_binding, action) {
      sendCalls.push({ action });
      return { state: "delivered" };
    },
    async close() {},
  });
  const f1 = await executor.observe(grant, target);
  expect(await executor.act(grant, target, f1, { kind: "double_click", x: 100, y: 50 })).toEqual({ state: "delivered" });
  expect(sendCalls[0]?.action).toEqual({ kind: "double_click", x: 200, y: 100 });
  const f2 = await executor.observe(grant, target);
  expect(captureCalls[1]?.lastClick).toEqual({ x: 200, y: 100 });
  expect(await executor.act(grant, target, f2, { kind: "right_click", x: 300, y: 150 })).toEqual({ state: "delivered" });
  expect(sendCalls[1]?.action).toEqual({ kind: "right_click", x: 600, y: 300 });
  await executor.observe(grant, target);
  expect(captureCalls.at(-1)?.lastClick).toEqual({ x: 600, y: 300 });
  await executor.close();
  auth.dispose();
});
