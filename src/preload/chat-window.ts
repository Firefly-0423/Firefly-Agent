import { contextBridge, ipcRenderer } from "electron";
import { pageTargetKey } from "./index";
import { createSideChatApi, createWorkspaceTerminalApi } from "./inspector-bridges";

// Only the real chat BrowserWindow's main frame receives the two new fixed surfaces.
// Main still independently authenticates the actual frame and transport key.
if (process.isMainFrame === true) {
  contextBridge.exposeInMainWorld("workspaceTerminal", createWorkspaceTerminalApi(ipcRenderer, pageTargetKey));
  contextBridge.exposeInMainWorld("sideChat", createSideChatApi(ipcRenderer, pageTargetKey));
}
