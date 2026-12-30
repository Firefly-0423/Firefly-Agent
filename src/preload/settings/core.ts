import { IPC } from "../../shared/ipc-channels";
import type { ReasoningPreference } from "../../shared/reasoning";
import type {
    TtsCacheClearResult,
    TtsCacheStatsResult,
    TtsPreviewRequest,
    TtsSettingsSaveResult,
    TtsPlaybackEvent,
    TtsSettingsSnapshot,
    TtsSettingsUpdate,
    TtsStopRequest,
    TtsStopResponse,
    TtsSynthesizeResponse,
} from "../../shared/tts-types";
import type { UiFont } from "../../shared/ui-font";

type WireTransport = import("../../shared/api-endpoint").ApiTransport;

/** window.settings 的配置、模型档案、模型列表、通用设置、超时、字体与桌宠方法。 */
export function createSettingsCoreMethods(ipcRenderer: Electron.IpcRenderer) {
    return {
        minimize: () => {
            return ipcRenderer.send(IPC.SETTINGS_MINIMIZE);
        },
        close: () => {
            return ipcRenderer.send(IPC.SETTINGS_CLOSE);
        },
        getConfig: () => {
            return ipcRenderer.invoke(IPC.SETTINGS_GET_CONFIG);
        },
        saveConfig: (settings: unknown) => {
            return ipcRenderer.invoke(IPC.SETTINGS_SAVE_CONFIG, settings);
        },
        listModelProfiles: () => {
            return ipcRenderer.invoke(IPC.SETTINGS_MODEL_PROFILES_LIST);
        },
        mail: (input: import("../../shared/mail").MailCommand) => ipcRenderer.invoke(IPC.SETTINGS_MAIL, input),
        getAgentRouting: () => {
            return ipcRenderer.invoke(IPC.SETTINGS_AGENT_ROUTING_GET);
        },
        updateAgentRouting: (request: unknown) => {
            return ipcRenderer.invoke(IPC.SETTINGS_AGENT_ROUTING_UPDATE, request);
        },
        saveModelProfile: (modelProfile: unknown) => {
            return ipcRenderer.invoke(IPC.SETTINGS_MODEL_PROFILE_SAVE, modelProfile);
        },
        deleteModelProfile: (entityId: string) => {
            return ipcRenderer.invoke(IPC.SETTINGS_MODEL_PROFILE_DELETE, entityId);
        },
        setDefaultModelProfile: (entityId: string) => {
            return ipcRenderer.invoke(IPC.SETTINGS_MODEL_PROFILE_SET_DEFAULT, entityId);
        },
        fetchModels: (request: {
            profileId?: string;
            provider: string;
            baseUrl: string;
            apiKey: string;
            explicitTransport?: WireTransport;
        }) => {
            return ipcRenderer.invoke(IPC.SETTINGS_FETCH_MODELS, request);
        },
        resolveInputModalities: (request: {
            provider: string;
            model: string;
            inputModalities?: Array<"text" | "image">;
            inputModalitiesSource?: "vendor-api" | "user";
        }) => {
            return ipcRenderer.invoke(IPC.SETTINGS_RESOLVE_INPUT_MODALITIES, request);
        },
        testConnection: (settings: {
            profileId?: string;
            provider: string;
            baseUrl: string;
            model: string;
            apiKey: string;
            explicitTransport?: WireTransport;
            reasoning?: ReasoningPreference;
            anthropicNative?: import("../../shared/api-endpoint").AnthropicNativeOptions;
            ollamaNative?: import("../../shared/api-endpoint").OllamaNativeOptions;
        }) => {
            return ipcRenderer.invoke(IPC.SETTINGS_TEST_CONNECTION, settings);
        },
        onSwitchSection: (receive: (section: string) => void) => {
            const forwardEvent = (_ipcEvent: unknown, section: string) => {
                return receive(section);
            };
            ipcRenderer.on(IPC.SETTINGS_SWITCH_SECTION, forwardEvent);
            return () => {
                return ipcRenderer.removeListener(IPC.SETTINGS_SWITCH_SECTION, forwardEvent);
            };
        },
        listAsrLanguages: () => ipcRenderer.invoke(IPC.DESKTOP_ASR_LANGUAGES),
        getAsrLanguageStatus: (language: string) => ipcRenderer.invoke(IPC.DESKTOP_ASR_LANGUAGE_STATUS, language),
        installAsrLanguage: (language: string) => ipcRenderer.invoke(IPC.DESKTOP_ASR_LANGUAGE_INSTALL, language),
        getGeneral: () => {
            return ipcRenderer.invoke(IPC.SETTINGS_GET_GENERAL);
        },
        getDesktopGrant: () => ipcRenderer.invoke(IPC.DESKTOP_CONTROL_GET),
        selectDesktopControlMode: (mode: string) => ipcRenderer.invoke(IPC.DESKTOP_CONTROL_SELECT_MODE, mode),
        revokeDesktopControl: () => ipcRenderer.invoke(IPC.DESKTOP_CONTROL_REVOKE),
        saveGeneral: (settings: unknown) => {
            return ipcRenderer.invoke(IPC.SETTINGS_SAVE_GENERAL, settings);
        },
        getTimeoutSettings: () => {
            return ipcRenderer.invoke(IPC.SETTINGS_GET_TIMEOUT_SETTINGS);
        },
        saveTimeoutSettings: (settings: unknown) => {
            return ipcRenderer.invoke(IPC.SETTINGS_SAVE_TIMEOUT_SETTINGS, settings);
        },
        pickUiFont: () => {
            return ipcRenderer.invoke(IPC.SETTINGS_PICK_UI_FONT) as Promise<string | null>;
        },
        importUiFont: (sourcePath: string) => {
            return ipcRenderer.invoke(IPC.SETTINGS_IMPORT_UI_FONT, sourcePath) as Promise<UiFont>;
        },
        resetUiFont: () => {
            return ipcRenderer.invoke(IPC.SETTINGS_RESET_UI_FONT) as Promise<UiFont>;
        },
        setPetAlwaysOnTop: (settingValue: boolean) => {
            return ipcRenderer.send(IPC.SETTINGS_SET_PET_ALWAYS_ON_TOP, settingValue);
        },
        setPetVisible: (settingValue: boolean) => {
            return ipcRenderer.send(IPC.SETTINGS_SET_PET_VISIBLE, settingValue);
        },
        setPetZoom: (settingValue: number) => {
            return ipcRenderer.send(IPC.SETTINGS_SET_PET_ZOOM, settingValue);
        },
        getTtsSettings: (): Promise<TtsSettingsSaveResult> => {
            return ipcRenderer.invoke(IPC.SETTINGS_TTS_GET);
        },
        saveTtsSettings: (update: TtsSettingsUpdate): Promise<TtsSettingsSaveResult> => {
            return ipcRenderer.invoke(IPC.SETTINGS_TTS_SAVE, update);
        },
        previewTts: (request: TtsPreviewRequest): Promise<TtsSynthesizeResponse> => {
            return ipcRenderer.invoke(IPC.SETTINGS_TTS_PREVIEW, request);
        },
        stopTtsPreview: (request?: TtsStopRequest): Promise<TtsStopResponse> => {
            return ipcRenderer.invoke(IPC.SETTINGS_TTS_STOP, request ?? {});
        },
        getTtsCacheStats: (): Promise<TtsCacheStatsResult> => {
            return ipcRenderer.invoke(IPC.SETTINGS_TTS_CACHE_STATS);
        },
        clearTtsCache: (): Promise<TtsCacheClearResult> => {
            return ipcRenderer.invoke(IPC.SETTINGS_TTS_CACHE_CLEAR);
        },
        onTtsSettingsChanged: (receive: (settings: TtsSettingsSnapshot) => void) => {
            const forwardEvent = (_ipcEvent: unknown, settings: TtsSettingsSnapshot) => {
                return receive(settings);
            };
            ipcRenderer.on(IPC.SETTINGS_TTS_CHANGED, forwardEvent);
            return () => {
                return ipcRenderer.removeListener(IPC.SETTINGS_TTS_CHANGED, forwardEvent);
            };
        },
        onTtsPlaybackEvent: (receive: (event: TtsPlaybackEvent) => void) => {
            const forwardEvent = (_ipcEvent: unknown, event: TtsPlaybackEvent) => {
                return receive(event);
            };
            ipcRenderer.on(IPC.CHAT_TTS_EVENT, forwardEvent);
            return () => {
                return ipcRenderer.removeListener(IPC.CHAT_TTS_EVENT, forwardEvent);
            };
        },
    };
}
