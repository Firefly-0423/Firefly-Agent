import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ native: [] as any[], views: [] as any[], load: vi.fn(), render: vi.fn(), check: vi.fn(), request: vi.fn() }));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class BrowserWindow extends EventEmitter {
    isDestroyed() { return false; }
    isFocused() { return true; }
    isVisible() { return true; }
    isMinimized() { return false; }
    getContentBounds() { return { x:100,y:200,width:800,height:600 }; }
  }
  class BaseWindow extends EventEmitter {
    constructor(public options: unknown) { super(); f.native.push(this); }
    destroyed = false;
    contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
    isDestroyed = () => this.destroyed;
    setIgnoreMouseEvents = vi.fn();
    setFocusable = vi.fn();
    setBounds = vi.fn();
    showInactive = vi.fn();
    hide = vi.fn();
    destroy = vi.fn(() => { this.destroyed = true; });
  }
  class WebContentsView {
    constructor(public options: unknown) { f.views.push(this); }
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, loadURL: f.load, executeJavaScript: f.render,
      close: vi.fn(), setWindowOpenHandler: vi.fn()
    });
  }
  return { app: { isPackaged: true }, BaseWindow, BrowserWindow, WebContentsView,
    session: { fromPartition: () => ({ setPermissionCheckHandler:f.check,setPermissionRequestHandler:f.request }) } };
});
import { BrowserWindow } from "electron";
import type { BrowserHostPort } from "./browser-service";
import { createBrowserActionHud } from "./browser-action-hud";

describe("optional native visual presentation (mocked Electron)", () => {
  const target = {x:50,y:80,width:20,height:20,viewportWidth:600,viewportHeight:400};
  const bounds = {x:100,y:40,width:600,height:400};
  beforeEach(() => {
    f.native.length=0; f.views.length=0; f.load.mockReset().mockResolvedValue(undefined); f.render.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal("process", Object.create(process, {platform:{value:"win32"}}));
  });
  it("uses a separate transparent non-activating window with no preload or guest content; clears on parent blur", async () => {
    const hud=createBrowserActionHud(), parent=new BrowserWindow();
    try {
      await hud.show(parent as unknown as BrowserHostPort,target,bounds,1,"click");
      const native=f.native[0], view=f.views[0];
      expect(native.options).toMatchObject({ parent, show:false, transparent:true, focusable:false, skipTaskbar:true });
      expect(native.setIgnoreMouseEvents).toHaveBeenCalledExactlyOnceWith(true);
      expect(native.setFocusable).toHaveBeenCalledExactlyOnceWith(false);
      expect(native.showInactive).toHaveBeenCalledOnce();
      expect(native.setBounds).toHaveBeenLastCalledWith({x:255,y:325,width:88,height:44});
      expect(view.options.webPreferences).toMatchObject({sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false});
      expect(view.options.webPreferences).not.toHaveProperty("preload");
      expect(f.load.mock.calls[0][0]).toMatch(/^data:text\/html/);
      expect(f.render.mock.calls[0][0]).toContain("Click");
      parent.emit("blur"); expect(native.hide).toHaveBeenCalled();
    } finally { hud.dispose(); vi.unstubAllGlobals(); }
  });
  it("an invalidation while the decoration is loading cannot resurrect it", async () => {
    const hud=createBrowserActionHud(), parent=new BrowserWindow();
    let loaded!: () => void; f.load.mockImplementation(() => new Promise<void>(resolve => { loaded=resolve; }));
    try {
      const pending=hud.show(parent as unknown as BrowserHostPort,target,bounds,1,"type");
      hud.clear(); loaded(); await pending;
      expect(f.native[0].showInactive).not.toHaveBeenCalled(); expect(f.render).not.toHaveBeenCalled();
    } finally { hud.dispose(); vi.unstubAllGlobals(); }
  });
  it("does not create a decoration for geometry outside the verified viewport",async()=>{
    const hud=createBrowserActionHud(),parent=new BrowserWindow();
    try { await hud.show(parent as unknown as BrowserHostPort,{...target,x:590},bounds,1,"click"); expect(f.native).toHaveLength(0); }
    finally { hud.dispose(); vi.unstubAllGlobals(); }
  });
});
