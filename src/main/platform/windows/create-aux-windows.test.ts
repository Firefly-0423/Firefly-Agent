import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getAppPath: () => "E:/synthetic-firefly" },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  BrowserWindow: class extends EventEmitter {
    constructor(readonly options: unknown) { super(); }
    webContents = new EventEmitter();
    isDestroyed() { return false; }
    getBounds() { return {x:0,y:0,width:1000,height:900}; }
    async loadFile() {}
    async loadURL() {}
  },
}));
vi.mock("../../base/identity/env", () => ({ isDev: false }));
vi.mock("./chat-window-placement", () => ({
  resolveInitialChatWindow: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 760 }, maximized: false }),
  trackChatWindowState: vi.fn(),
}));

vi.mock("./glass-material", () => ({
  MARK_GLASS_SCRIPT: "",
  resolveGlassWindowOptions: () => ({glass:false,options:{}}),
}));

import { createReactChatWindowShell, createSettingsWindow, createStickerManagerWindow } from "./create-aux-windows";
import { reactChatSession, setReactChatWindow, settingsWindow, stickerManagerWindow,
  setSettingsWindow, setStickerManagerWindow } from "./window-state";

beforeEach(() => {
  setReactChatWindow(null);
  setSettingsWindow(null);
  setStickerManagerWindow(null);
  reactChatSession.reset();
});

describe("chat renderer readiness during navigation", () => {
  it("keeps consecutive session dispatches ready after history.replaceState", () => {
    const window = createReactChatWindowShell();
    reactChatSession.markReady();
    expect(reactChatSession.queueOrTake("work-session")).toBe("work-session");
    window.webContents.emit("did-start-loading");
    window.webContents.emit("did-start-navigation", { isSameDocument: true, isMainFrame: true });
    expect(reactChatSession.queueOrTake("code-session")).toBe("code-session");
    expect(reactChatSession.getPending()).toBeNull();
  });

  it("queues a session while the main document is replaced until renderer ready", () => {
    const window = createReactChatWindowShell();
    reactChatSession.markReady();
    window.webContents.emit("did-start-loading");
    window.webContents.emit("did-start-navigation", { isSameDocument: false, isMainFrame: true });
    expect(reactChatSession.queueOrTake("replacement-session")).toBeNull();
    expect(reactChatSession.markReady()).toBe("replacement-session");
  });

  it("keeps the main renderer ready when a child frame navigates", () => {
    const window = createReactChatWindowShell();
    reactChatSession.markReady();
    window.webContents.emit("did-start-loading");
    window.webContents.emit("did-start-navigation", { isSameDocument: false, isMainFrame: false });
    expect(reactChatSession.queueOrTake("chat-session")).toBe("chat-session");
  });
});

it("does not create or activate the retired standalone status window", async () => {
  const { createSidebarWindow } = await import("./create-aux-windows");
  const { sidebarWindow, setSidebarWindow } = await import("./window-state");
  const show = vi.fn(); const focus = vi.fn();
  setSidebarWindow({ isDestroyed: () => false, show, focus } as never);
  createSidebarWindow();
  expect(show).not.toHaveBeenCalled(); expect(focus).not.toHaveBeenCalled();
  setSidebarWindow(null);
  expect(() => createSidebarWindow()).not.toThrow();
  expect(sidebarWindow).toBeNull();
});
it("uses the dedicated chat preload only for the real chat shell without altering auxiliary window security options", async () => {
  const previous=Object.getOwnPropertyDescriptor(process,"getSystemVersion");
  Object.defineProperty(process,"getSystemVersion",{configurable:true,value:()=>"10.0.22631"});
  const chat=createReactChatWindowShell();
  try {
    createSettingsWindow();
    expect(await createStickerManagerWindow()).toEqual({ok:true});
  } finally {
    if(previous)Object.defineProperty(process,"getSystemVersion",previous);
    else Reflect.deleteProperty(process,"getSystemVersion");
  }
  const prefs=(window:unknown)=>(window as {options:{webPreferences:{preload:string;contextIsolation:boolean;nodeIntegration:boolean;sandbox:boolean}}}).options.webPreferences;
  const chatPrefs=prefs(chat);
  const settingsPrefs=prefs(settingsWindow);
  const stickerPrefs=prefs(stickerManagerWindow);
  const sameSecurity={contextIsolation:true,nodeIntegration:false,sandbox:false};
  expect(chatPrefs).toMatchObject(sameSecurity);
  expect(settingsPrefs).toMatchObject(sameSecurity);
  expect(stickerPrefs).toMatchObject(sameSecurity);
  expect(chatPrefs.preload.replaceAll("\\","/")).toBe("E:/synthetic-firefly/dist/preload/preload/chat-window.js");
  expect(settingsPrefs.preload.replaceAll("\\","/")).toBe("E:/synthetic-firefly/dist/preload/preload/index.js");
  expect(stickerPrefs.preload.replaceAll("\\","/")).toBe("E:/synthetic-firefly/dist/preload/preload/index.js");
});
