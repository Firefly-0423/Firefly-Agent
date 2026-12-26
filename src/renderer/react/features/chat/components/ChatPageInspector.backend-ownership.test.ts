// @vitest-environment jsdom
import { act, createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const lifecycle = vi.hoisted(() => ({ sideMount: vi.fn(), sideDispose: vi.fn(), terminalMount: vi.fn(), terminalDispose: vi.fn() }));
vi.mock("./SideChatPanel", () => ({ SideChatPanel: ({ sessionId, hasMainSession, mainSessionPending }: {sessionId?:string;hasMainSession?:boolean;mainSessionPending?:boolean}) => {
  useEffect(() => { lifecycle.sideMount(); return () => { lifecycle.sideDispose(); }; }, []);
  return createElement("output", { "data-side-host": sessionId ?? "none", "data-side-main-present": String(hasMainSession), "data-side-main-pending": String(mainSessionPending) });
} }));
vi.mock("./TerminalWorkspacePanel", () => ({ TerminalWorkspacePanel: ({ sessionId, workspaceRoot, mode, claimOpen }: {sessionId?:string;workspaceRoot?:string;mode?:string;claimOpen?:()=>boolean}) => {
  useEffect(() => { lifecycle.terminalMount(); return () => { lifecycle.terminalDispose(); }; }, []);
  return createElement("output", { "data-terminal-host": sessionId ?? "none", "data-terminal-root": workspaceRoot ?? "none", "data-terminal-mode": mode ?? "none", "data-terminal-launch": String(!!claimOpen) });
} }));
vi.mock("./ChatMessageList", () => ({ MarkdownContent: () => null }));
vi.mock("./ReviewInspector", () => ({ ReviewDiffContent: () => null }));
vi.mock("./FileTreePanel", () => ({ FileTreePanel: () => null }));
vi.mock("../workspace/BrowserWorkspaceTabs", async () => {
  const { useContext, createElement } = await import("react");
  const { BrowserNewTabToolsContext } = await import("../workspace/BrowserNewTab");
  return { BrowserWorkspaceTabs: () => createElement("div", null,
    useContext(BrowserNewTabToolsContext).map(tool => createElement("button", {
      key: tool.id, "data-tool-selection": tool.id, onClick: tool.onSelect,
    }, tool.id))) };
});

import { ChatPageInspector, type ChatPageInspectorProps } from "./ChatPageInspector";

let root: ReturnType<typeof createRoot>, host: HTMLDivElement;
const props: ChatPageInspectorProps = { sessionId:"s", mode:"work", workspaceRoot:"D:/fixture", workspaceBindingKey:"binding-a", sideChatTabOpen:true, terminalTabOpen:true,
  browserOwnerStatus:"pending", filesTabOpen:false, fileTabs:[], diffTabs:[], activePlan:null, planDrawerOpen:false,
  planTabId:"plan:s", activeTabId:"sidechat", onTabChange:vi.fn(), onCloseTab:vi.fn(), onOpenFile:vi.fn() };
const render = (extra:Partial<ChatPageInspectorProps>={}) => act(async()=>root.render(createElement(ChatPageInspector,{...props,...extra})));
beforeEach(()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  for (const spy of Object.values(lifecycle)) spy.mockClear();
  host=document.createElement("div"); document.body.append(host); root=createRoot(host);
});
afterEach(()=>{ act(()=>root.unmount()); host.remove(); vi.unstubAllGlobals(); });
function observed(name:string){return host.querySelector(`[${name}]`)?.getAttribute(name);}

it("never hands a projected parent to either backend before Main certifies the active session", async()=>{
  await render(); expect(observed("data-side-host")).toBe("none"); expect(observed("data-terminal-host")).toBe("none");
  expect(observed("data-terminal-root")).toBe("none");
  await render({browserOwnerStatus:"ready"}); expect(observed("data-side-host")).toBe("s");
  expect(observed("data-terminal-host")).toBe("s"); expect(observed("data-terminal-root")).toBe("D:/fixture"); expect(observed("data-terminal-mode")).toBe("work");
  await render({browserOwnerStatus:"unavailable"}); expect(observed("data-side-host")).toBe("none"); expect(observed("data-terminal-host")).toBe("none");
});
it("projects display-only main-session prerequisites without passing an unacknowledged session ID",async()=>{
  await render({sessionId:undefined,browserOwnerStatus:"unavailable"});
  expect(observed("data-side-host")).toBe("none");
  expect(observed("data-side-main-present")).toBe("false");
  expect(observed("data-side-main-pending")).toBe("false");
  await render({sessionId:"s",browserOwnerStatus:"pending"});
  expect(observed("data-side-host")).toBe("none");
  expect(observed("data-side-main-present")).toBe("true");
  expect(observed("data-side-main-pending")).toBe("true");
  await render({sessionId:"s",browserOwnerStatus:"unavailable"});
  expect(observed("data-side-host")).toBe("none");
  expect(observed("data-side-main-present")).toBe("true");
  expect(observed("data-side-main-pending")).toBe("false");
  await render({sessionId:"s",browserOwnerStatus:"ready"});
  expect(observed("data-side-host")).toBe("s");
  expect(observed("data-side-main-present")).toBe("true");
  expect(observed("data-side-main-pending")).toBe("false");
});

it("same-path new workspace binding remounts terminal only, whereas tab switch and dock hide retain both panes",async()=>{
  await render({browserOwnerStatus:"ready"}); const first=host.querySelector("[data-terminal-host]"); const side=host.querySelector("[data-side-host]");
  expect(first).not.toBeNull(); expect(side).not.toBeNull();
  await render({browserOwnerStatus:"ready",activeTabId:"terminal",visible:false});
  expect(host.querySelector("[data-terminal-host]")).toBe(first); expect(host.querySelector("[data-side-host]")).toBe(side);
  await render({browserOwnerStatus:"ready",workspaceBindingKey:"binding-b",activeTabId:"terminal"});
  expect(host.querySelector("[data-terminal-host]")).not.toBe(first);
  expect(host.querySelector("[data-side-host]")).toBe(side);
  expect(lifecycle.terminalDispose).toHaveBeenCalledTimes(1); expect(lifecycle.sideDispose).not.toHaveBeenCalled();
});


it("does not pass a projected or absent workspace to terminal while side remains available for Chat", async()=>{
  await render({browserOwnerStatus:"ready",workspaceBindingKey:undefined});
  expect(observed("data-side-host")).toBe("s");
  expect(observed("data-terminal-host")).toBe("none");
  expect(observed("data-terminal-root")).toBe("none");
  await render({browserOwnerStatus:"ready",mode:"chat",workspaceBindingKey:"binding-a"});
  expect(observed("data-side-host")).toBe("s");
  expect(observed("data-terminal-host")).toBe("none");
  expect(observed("data-terminal-root")).toBe("none");
});

it("the explicit browser new-tab terminal tool offers a launch only in the selected acknowledged binding", async()=>{
  function Host({binding,ready}:{binding:string;ready:boolean}) {
    const [open,setOpen]=useState(false);
    return createElement(ChatPageInspector,{...props,browserTabOpen:true,terminalTabOpen:open,
      browserOwnerStatus:ready?"ready":"pending",workspaceBindingKey:binding,activeTabId:open?"terminal":"browser",
      onOpenTerminalTab:()=>setOpen(true)});
  }
  const display=(binding:string,ready:boolean)=>act(async()=>root.render(createElement(Host,{binding,ready})));
  await display("binding-a",true);
  expect(observed("data-terminal-launch")).toBeUndefined();
  await act(async()=>{host.querySelector<HTMLButtonElement>("[data-tool-selection='terminal']")!.click();});
  expect(observed("data-terminal-launch")).toBe("true");
  await display("binding-b",true);
  expect(observed("data-terminal-launch")).toBe("false");
  await display("binding-a",true);
  expect(observed("data-terminal-launch")).toBe("false");
});

it("opening the terminal tool before Main is ready does not request PTY later", async()=>{
  function Host({ready}:{ready:boolean}) {
    const [open,setOpen]=useState(false);
    return createElement(ChatPageInspector,{...props,browserTabOpen:true,terminalTabOpen:open,
      browserOwnerStatus:ready?"ready":"pending",activeTabId:open?"terminal":"browser",
      onOpenTerminalTab:()=>setOpen(true)});
  }
  await act(async()=>root.render(createElement(Host,{ready:false})));
  await act(async()=>{host.querySelector<HTMLButtonElement>("[data-tool-selection='terminal']")!.click();});
  expect(observed("data-terminal-launch")).toBe("false");
  await act(async()=>root.render(createElement(Host,{ready:true})));
  expect(observed("data-terminal-host")).toBe("s");
  expect(observed("data-terminal-launch")).toBe("false");
});
