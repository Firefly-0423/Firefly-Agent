import { IPC } from "../../shared/ipc-channels";

/** window.settings 的贴纸、嵌入与重排、工具、外部技能、技能与 MCP 方法。 */
export function createSettingsExtensionMethods(ipcRenderer: Electron.IpcRenderer) {
    return {
        openStickerManager: () => {
            return ipcRenderer.invoke(IPC.SETTINGS_OPEN_STICKER_MANAGER);
        },
        stickerPickFile: () => {
            return ipcRenderer.invoke(IPC.STICKERS_PICK_FILE);
        },
        stickerAdd: (message: {
            sourcePath: string;
            id: string;
            description: string;
            phrases: string[];
        }) => {
            return ipcRenderer.invoke(IPC.STICKERS_ADD, message);
        },
        embeddingSetModel: (model: string) => {
            return ipcRenderer.invoke(IPC.EMBEDDING_SET_MODEL, model);
        },
        rerankerSetMode: (conversationMode: string) => {
            return ipcRenderer.invoke(IPC.RERANKER_SET_MODE, conversationMode);
        },
        getRerankerStatus: (): Promise<{
            light: boolean;
            standard: boolean;
        }> => {
            return ipcRenderer.invoke(IPC.RERANKER_GET_STATUS);
        },
        getToolCatalog: () => {
            return ipcRenderer.invoke(IPC.TOOL_GET_CATALOG);
        },
        getToolModeOverrides: () => {
            return ipcRenderer.invoke(IPC.TOOL_GET_MODE_OVERRIDES);
        },
        setToolModeOverride: (toolId: string, conversationMode: string, active: boolean) => {
            return ipcRenderer.invoke(IPC.TOOL_SET_MODE_OVERRIDE, { toolId, mode: conversationMode, enabled: active });
        },
        addMcpServer: (settings: unknown) => {
            return ipcRenderer.invoke(IPC.MCP_ADD_SERVER, settings);
        },
        authorizeMcpServer: (serverId: string) => {
            return ipcRenderer.invoke(IPC.MCP_AUTHORIZE_SERVER, serverId);
        },
        removeMcpServer: (serverId: string) => {
            return ipcRenderer.invoke(IPC.MCP_REMOVE_SERVER, serverId);
        },
        listMcpServers: () => {
            return ipcRenderer.invoke(IPC.MCP_LIST_SERVERS);
        },
        setMcpServerEnabled: (serverId: string, active: boolean) => {
            return ipcRenderer.invoke(IPC.MCP_SET_ENABLED, { id: serverId, enabled: active });
        },
    };
}
