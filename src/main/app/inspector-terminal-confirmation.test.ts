import type { BrowserWindow, MessageBoxOptions, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { createUserTerminalConfirmation } from "./inspector-terminal-confirmation";

function fixture() {
  const contents={} as WebContents, other={} as WebContents;
  let destroyed=false;
  const original={webContents:contents,isDestroyed:()=>destroyed} as BrowserWindow;
  let win=original;
  let requesterContents:WebContents|undefined=contents;
  let accessLive=true;
  const scope=new AbortController(), caller=new AbortController();
  const requester={document:{}};
  const access={root:"D:/Selected project",signal:scope.signal,current:()=>accessLive&&!scope.signal.aborted};
  const show=vi.fn(async (_win:BrowserWindow,_options:MessageBoxOptions)=>({response:1}));
  const confirm=createUserTerminalConfirmation({
    getWindow:()=>win, contentsFor:()=>requesterContents,showMessage:show,
  });
  return {
    show,confirm,original,requester,access,scope,caller,
    setLive(v:boolean){accessLive=v;},
    setWrongDocument(){requesterContents=other;},
    replaceWindow(){win={webContents:other,isDestroyed:()=>false} as BrowserWindow;},
    destroyWindow(){destroyed=true;},
  };
}

it("prompts the actual Main window with the host directory and an explicit non-sandbox/local-account warning, default cancel", async ()=>{
  const f=fixture();
  expect(await f.confirm(f.requester,f.access,f.caller.signal)).toBe(true);
  expect(f.show).toHaveBeenCalledOnce();
  const [window,options]=f.show.mock.calls[0]!;
  expect(window).toBe(f.original);
  expect(options).toMatchObject({type:"warning",defaultId:0,cancelId:0,noLink:true});
  expect(options.buttons).toStrictEqual(["取消 / Cancel","启动 PowerShell / Start PowerShell"]);
  expect(options.detail).toContain(f.access.root);
  expect(options.detail).toContain("不受工作区沙箱限制");
  expect(options.detail).toContain("当前系统账号");
  expect(options.detail).toContain("仅是启动目录");
  expect(options.signal?.aborted).toBe(false);
});

it.each(["wrong document","destroyed","revoked","cancelled caller"] as const)("does not open a native confirmation for %s",async reason=>{
  const f=fixture();
  if(reason==="wrong document")f.setWrongDocument();
  if(reason==="destroyed")f.destroyWindow();
  if(reason==="revoked")f.setLive(false);
  if(reason==="cancelled caller")f.caller.abort();
  expect(await f.confirm(f.requester,f.access,f.caller.signal)).toBe(false);
  expect(f.show).not.toHaveBeenCalled();
});

it("rechecks exact scope and original window after the asynchronous native answer, without a second prompt",async()=>{
  const f=fixture();
  let answer!: (result:{response:number})=>void;
  f.show.mockImplementationOnce(async()=>await new Promise(resolve=>{answer=resolve;}));
  const pending=f.confirm(f.requester,f.access,f.caller.signal);
  expect(f.show).toHaveBeenCalledOnce();
  f.scope.abort();
  expect(f.show.mock.calls[0]![1].signal?.aborted).toBe(true);
  answer({response:1});
  expect(await pending).toBe(false);

  const replacement=fixture();
  let answer2!:(result:{response:number})=>void;
  replacement.show.mockImplementationOnce(async()=>await new Promise(resolve=>{answer2=resolve;}));
  const pending2=replacement.confirm(replacement.requester,replacement.access,replacement.caller.signal);
  replacement.replaceWindow();answer2({response:1});
  expect(await pending2).toBe(false);
  expect(replacement.show).toHaveBeenCalledOnce();
});

it("denial, native throw and an unexpected button code never authorize a terminal",async()=>{
  const f=fixture();
  f.show.mockResolvedValueOnce({response:0}).mockRejectedValueOnce(new Error("native unavailable")).mockResolvedValueOnce({response:2});
  for(let i=0;i<3;i++)expect(await f.confirm(f.requester,f.access,f.caller.signal)).toBe(false);
  expect(f.show).toHaveBeenCalledTimes(3);
});

it("authorizes directly without opening a modal when showMessage is omitted, while still enforcing window and scope checks",async()=>{
  const f=fixture();
  const direct=createUserTerminalConfirmation({getWindow:()=>f.original,contentsFor:()=>f.original.webContents});
  expect(await direct(f.requester,f.access,f.caller.signal)).toBe(true);
  f.setLive(false);
  expect(await direct(f.requester,f.access,f.caller.signal)).toBe(false);
});
