import type { BrowserWindow, MessageBoxOptions, WebContents } from "electron";

interface Requester { readonly document: object }
interface Access { readonly root: string; readonly signal: AbortSignal; current(): boolean }
interface ConfirmationPorts {
  getWindow(): BrowserWindow | null | undefined;
  contentsFor(requester: Requester): WebContents | undefined;
  showMessage?: (window: BrowserWindow, options: MessageBoxOptions) => Promise<{response:number}>;
}

/** Verifies the live chat window/document/scope before opening a manual terminal.
 * When showMessage is omitted, explicit terminal tab selection opens directly without a modal dialog. */
export function createUserTerminalConfirmation(ports: ConfirmationPorts) {
  return async (requester: Requester, access: Access, signal: AbortSignal): Promise<boolean> => {
    const combined = AbortSignal.any([signal,access.signal]);
    function current(window: BrowserWindow):boolean {
      try {
        return !combined.aborted && ports.getWindow() === window && !window.isDestroyed() &&
          ports.contentsFor(requester) === window.webContents && access.current() && !combined.aborted;
      } catch { return false; }
    }
    try {
      const window = ports.getWindow();
      if (!window || !access.root || !current(window)) return false;
      if (!ports.showMessage) return current(window);
      const answer = await ports.showMessage(window,{
        type:"warning",
        title:"打开本机用户终端？ / Open a local user terminal?",
        message:"启动本机 PowerShell？ / Start local PowerShell?",
        detail:`启动目录 / Initial directory: ${access.root}\n\n` +
          "该终端使用当前系统账号权限，不受工作区沙箱限制；工作区仅是启动目录。流萤、模型和插件不能通过此终端接口执行命令。\n\n" +
          "This terminal runs with your current OS account permissions, outside the workspace sandbox. The workspace is only the initial directory. Firefly, models and plugins cannot execute commands through this terminal interface.",
        buttons:["取消 / Cancel","启动 PowerShell / Start PowerShell"],
        defaultId:0,cancelId:0,noLink:true,signal:combined,
      });
      return answer.response === 1 && current(window);
    } catch { return false; }
  };
}
