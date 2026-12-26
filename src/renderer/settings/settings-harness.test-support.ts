import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { DEFAULT_CHAT_APPEARANCE } from "../../shared/chat-appearance";
import { DEFAULT_TIMEOUT_SETTINGS, type TimeoutSettings } from "../../shared/timeout-types";
import { DEFAULT_UI_COLORS } from "../../shared/ui-colors";
import { DEFAULT_UI_FONT } from "../../shared/ui-font";
import type { SchedulerApi } from "./scheduler/types";
import { modalState } from "./shared/modal-state";
import type { GeneralSettings, MemoryPanelApi, ModelSettings, SettingsApi } from "./shared/types";

const SETTINGS_HTML_PATH = path.resolve(__dirname, "index.html");
let cachedBodyHtml: string | null = null;

function extractBodyHtml(): string {
  if (cachedBodyHtml !== null) return cachedBodyHtml;
  const rawHtml = fs.readFileSync(SETTINGS_HTML_PATH, "utf-8");
  const bodyMatch = rawHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const rawBody = bodyMatch ? bodyMatch[1] : rawHtml;
  cachedBodyHtml = rawBody.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  return cachedBodyHtml;
}

export function createDefaultGeneralSettings(overrides: Partial<GeneralSettings> = {}): GeneralSettings {
  return {
    maxParallelToolCalls: 4,
    maxToolRounds: 200,
    runTimeoutMinutes: 120,
    chatSocialContextEnabled: true,
    petAlwaysOnTop: true,
    petVisible: true,
    petZoom: 1,
    ...DEFAULT_CHAT_APPEARANCE,
    sidebarVisible: true,
    toastSoundEnabled: true,
    launchAtLogin: false,
    language: "zh-CN",
    uiTheme: "firefly-white",
    uiColors: { ...DEFAULT_UI_COLORS, dark: { ...DEFAULT_UI_COLORS.dark } },
    uiFont: { ...DEFAULT_UI_FONT },
    uiIcon: "firefly",
    segmentedChatEnabled: true,
    proactiveChatMode: "off",
    proactiveDeliveryTarget: "local",
    screenshotHotkey: "Alt+Shift+S",
    weatherSource: "open-meteo",
    weatherEnabled: false,
    amapKey: "",
    travelEnabled: false,
    musicEnabled: true,
    playwrightMcpEnabled: false,
    tunFakeIpCompatEnabled: false,
    ...searchDefaults,
    ...emailDefaults,
    ...overrides,
  };
}

/** 联网搜索：默认关闭，各服务的密钥都为空。 */
const searchDefaults = {
  searchEngine: "off",
  searchTavilyKey: "",
  searchBochaKey: "",
  searchAnySearchKey: "",
  searchMinimaxKey: "",
} as const;

/** 邮件：默认关闭，SMTP 使用 465 端口加密连接，账号信息为空。 */
const emailDefaults = {
  emailEnabled: false,
  emailSmtpSecure: true,
  emailSmtpPort: 465,
  emailSmtpHost: "",
  emailSmtpUser: "",
  emailSmtpPass: "",
  emailFromName: "",
} as const;

export function createDefaultModelSettings(overrides: Partial<ModelSettings> = {}): ModelSettings {
  return {
    mode: "auto",
    provider: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-v4-pro",
    apiKey: "",
    stickerEnabled: false,
    stickerSize: "standard",
    stickerSimilarityThreshold: 0.55,
    chatRequestTimeoutSec: 300,
    ...overrides,
  };
}

export async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface TrackedListener {
  target: EventTarget;
  type: string;
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
}

interface MountResources {
  observers: MutationObserver[];
  listeners: TrackedListener[];
  restore: () => void;
}

let mountResources: MountResources | null = null;

// Every mount reuses the same document, so observers and document/window listeners from an earlier mount would
// still fire on the next one (an old observer could mark the new controls as enhanced before the new entry ran).
// Record what each mount creates and release it on cleanup.
function trackMountResources(): MountResources {
  const observers: MutationObserver[] = [];
  const listeners: TrackedListener[] = [];
  const NativeObserver = globalThis.MutationObserver;
  class TrackedObserver extends NativeObserver {
    constructor(callback: MutationCallback) {
      super(callback);
      observers.push(this);
    }
  }
  globalThis.MutationObserver = TrackedObserver;
  window.MutationObserver = TrackedObserver;

  const targets: EventTarget[] = [document, window];
  const ownDescriptors = targets.map((target) => Object.getOwnPropertyDescriptor(target, "addEventListener"));
  for (const target of targets) {
    const original = target.addEventListener;
    Object.defineProperty(target, "addEventListener", {
      configurable: true,
      writable: true,
      value(this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
        if (listener) listeners.push({ target, type, listener, capture: typeof options === "boolean" ? options : Boolean(options?.capture) });
        return original.call(this, type, listener, options);
      },
    });
  }

  return {
    observers,
    listeners,
    restore: () => {
      globalThis.MutationObserver = NativeObserver;
      window.MutationObserver = NativeObserver;
      targets.forEach((target, index) => {
        const descriptor = ownDescriptors[index];
        if (descriptor) Object.defineProperty(target, "addEventListener", descriptor);
        else delete (target as { addEventListener?: unknown }).addEventListener;
      });
    },
  };
}

function releaseMountResources(): void {
  if (!mountResources) return;
  const { observers, listeners, restore } = mountResources;
  mountResources = null;
  restore();
  for (const observer of observers) observer.disconnect();
  for (const { target, type, listener, capture } of listeners) target.removeEventListener(type, listener, capture);
}

export interface MountSettingsOptions {
  hash?: string;
  general?: Partial<GeneralSettings>;
  config?: Partial<ModelSettings>;
  timeouts?: Partial<TimeoutSettings>;
  settings?: Partial<SettingsApi>;
  scheduler?: Partial<SchedulerApi>;
  memoryPanel?: Partial<MemoryPanelApi>;
  music?: Record<string, unknown>;
  tokenUsage?: Record<string, unknown>;
  user?: Record<string, unknown>;
  appUpdate?: Record<string, unknown>;
  plugins?: Record<string, unknown>;
  flushRounds?: number;
}

export interface MountedSettingsPage {
  settings: SettingsApi;
  emitChannelsStatusChanged: (status: unknown) => void;
  emitSwitchSection: (section: string) => void;
}

export async function mountSettingsPage(options: MountSettingsOptions = {}): Promise<MountedSettingsPage> {
  vi.resetModules();
  releaseMountResources();

  if (typeof window.localStorage?.clear === "function") {
    window.localStorage.clear();
  }
  window.location.hash = options.hash ?? "";
  document.documentElement.removeAttribute("data-ui-theme");
  document.documentElement.removeAttribute("data-reduce-motion");
  document.documentElement.style.cssText = "";
  document.body.innerHTML = extractBodyHtml();

  let currentGeneral = createDefaultGeneralSettings(options.general);
  let currentConfig = createDefaultModelSettings(options.config);
  let currentTimeouts: TimeoutSettings = { ...DEFAULT_TIMEOUT_SETTINGS, ...options.timeouts };
  const channelsStatusListeners = new Set<(status: unknown) => void>();
  const switchSectionListeners = new Set<(section: string) => void>();

  const baseSettings: SettingsApi = {
    minimize: vi.fn(),
    close: vi.fn(),
    getGeneral: vi.fn(async () => ({ ...currentGeneral })),
    saveGeneral: vi.fn(async (patch: Partial<GeneralSettings>) => {
      currentGeneral = { ...currentGeneral, ...patch };
      return { ...currentGeneral };
    }),
    getConfig: vi.fn(async () => ({ ...currentConfig })),
    saveConfig: vi.fn(async (patch: Partial<ModelSettings>) => {
      currentConfig = { ...currentConfig, ...patch };
      return { ...currentConfig };
    }),
    getTimeoutSettings: vi.fn(async () => ({ ...currentTimeouts })),
    saveTimeoutSettings: vi.fn(async (patch: Partial<TimeoutSettings>) => {
      currentTimeouts = { ...currentTimeouts, ...patch };
      return { ...currentTimeouts };
    }),
    onSwitchSection: vi.fn((callback: (section: string) => void) => {
      switchSectionListeners.add(callback);
      return () => {
        switchSectionListeners.delete(callback);
      };
    }),
    pickUiFont: vi.fn(async () => null),
    importUiFont: vi.fn(async () => ({ ...DEFAULT_UI_FONT })),
    resetUiFont: vi.fn(async () => ({ ...DEFAULT_UI_FONT })),
    setPetAlwaysOnTop: vi.fn(),
    setPetVisible: vi.fn(),
    setPetZoom: vi.fn(),
    beginScreenshotHotkeyCapture: vi.fn(async () => true),
    endScreenshotHotkeyCapture: vi.fn(async () => true),
    openStickerManager: vi.fn(async () => ({ ok: true })),
    stickerPickFile: vi.fn(async () => null),
    stickerAdd: vi.fn(async () => ({ ok: false })),
    getToolCatalog: vi.fn(async () => []),
    getToolModeOverrides: vi.fn(async () => ({})),
    setToolModeOverride: vi.fn(async () => ({ ok: true })),
    getSkillCatalog: vi.fn(async () => []),
    rescanSkills: vi.fn(async () => ({ ok: true, count: 0 })),
    getSkillModeOverrides: vi.fn(async () => ({})),
    setSkillModeOverride: vi.fn(async () => ({ ok: true })),
    addMcpServer: vi.fn(async () => ({ ok: false })),
    authorizeMcpServer: vi.fn(async () => ({ ok: false })),
    removeMcpServer: vi.fn(async () => ({ ok: true })),
    setMcpServerEnabled: vi.fn(async () => ({ ok: true })),
    listMcpServers: vi.fn(async () => []),
    channelsGetConfig: vi.fn(async () => ({ wechat: {}, feishu: {}, qq: {} })),
    channelsSaveConfig: vi.fn(async (patch: unknown) => patch),
    channelsRestart: vi.fn(async () => ({ ok: true })),
    channelsSenderResolve: vi.fn(async () => ({ ok: true })),
    channelsQqTestConnection: vi.fn(async () => ({ ok: false })),
    channelsQqResolveAuthRequirement: vi.fn(async () => ({ ok: false, requiresAccessToken: false })),
    channelsQqBotTestConnection: vi.fn(async () => ({ ok: false })),
    channelsLogGet: vi.fn(async () => []),
    channelsLogClear: vi.fn(async () => ({ ok: true })),
    channelsContextBindingsGet: vi.fn(async () => ({ externalChats: [], bindings: [], conversations: [] })),
    channelsContextBind: vi.fn(async () => ({ ok: true })),
    channelsContextUnbind: vi.fn(async () => ({ ok: true })),
    onChannelsInstallProgress: vi.fn(() => () => {}),
    onChannelsWechatQrcode: vi.fn(() => () => {}),
    onChannelsWechatLoginDone: vi.fn(() => () => {}),
    channelsWechatLoginStart: vi.fn(async () => ({ ok: false })),
    channelsGetStatus: vi.fn(async () => ({})),
    onChannelsStatusChanged: vi.fn((callback: (status: unknown) => void) => {
      channelsStatusListeners.add(callback);
      return () => {
        channelsStatusListeners.delete(callback);
      };
    }),
    ...options.settings,
  };

  Object.assign(window, { settings: baseSettings });

  const win = window as unknown as Record<string, unknown>;
  if (options.scheduler) {
    win.fireflyScheduler = {
      list: vi.fn(async () => ({ ok: true, value: [] })),
      add: vi.fn(async () => ({ ok: false, error: "not mocked" })),
      update: vi.fn(async () => ({ ok: false, error: "not mocked" })),
      delete: vi.fn(async () => ({ ok: false, error: "not mocked" })),
      toggle: vi.fn(async () => ({ ok: false, error: "not mocked" })),
      fireNow: vi.fn(async () => ({ ok: false, error: "not mocked" })),
      getHistory: vi.fn(async () => ({ ok: true, value: [] })),
      getTools: vi.fn(async () => ({ ok: true, value: [] })),
      ...options.scheduler,
    };
  }
  if (options.memoryPanel) {
    win.memoryPanel = {
      getData: vi.fn(async () => ({
        backendStatus: { available: false },
        facts: [],
        candidates: [],
        coverage: { status: "unmeasured" },
        importedDocs: [],
      })),
      deleteImportedDoc: vi.fn(async () => ({ ok: false, deleted: 0 })),
      ...options.memoryPanel,
    };
  }
  if (options.music) win.music = options.music;
  if (options.tokenUsage) win.tokenUsage = options.tokenUsage;
  if (options.user) win.user = options.user;
  if (options.appUpdate) win.appUpdate = options.appUpdate;
  if (options.plugins) win.plugins = options.plugins;

  mountResources = trackMountResources();
  await import("./settings");
  await flushMicrotasks(options.flushRounds ?? 10);

  return {
    settings: baseSettings,
    emitChannelsStatusChanged: (status: unknown) => {
      for (const listener of channelsStatusListeners) listener(status);
    },
    emitSwitchSection: (section: string) => {
      for (const listener of switchSectionListeners) listener(section);
    },
  };
}

export function cleanupSettingsPage(): void {
  window.dispatchEvent(new Event("pagehide"));
  window.dispatchEvent(new Event("beforeunload"));
  releaseMountResources();

  for (const id of ["ff-modal-overlay", "ff-html-modal-overlay", "ff-input-modal-overlay"]) {
    document.getElementById(id)?.remove();
  }
  document.querySelectorAll(".ff-toast-container").forEach((node) => node.remove());

  modalState.ffOverlay = null;
  modalState.ffHtmlOverlay = null;
  modalState.ffInputOverlay = null;
  modalState.noticeContainer = null;
  modalState.blockingQueue = [];
  modalState.blockingActive = false;

  const win = window as unknown as Record<string, unknown>;
  for (const key of ["settings", "fireflyScheduler", "memoryPanel", "music", "tokenUsage", "user", "appUpdate", "plugins"]) {
    delete win[key];
  }

  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-ui-theme");
  document.documentElement.removeAttribute("data-reduce-motion");
  document.documentElement.style.cssText = "";
  window.location.hash = "";
  vi.useRealTimers();
}
