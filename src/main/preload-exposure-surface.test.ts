import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
  const exposedCalls: Array<[string, unknown]> = [];
  const exposed = new Map<string, Record<string, unknown>>();
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const removeChannelListener = (channel: string, listener: (...args: unknown[]) => void) => {
    listeners.get(channel)?.delete(listener);
  };

  return {
    exposedCalls,
    exposed,
    listeners,
    invoke: vi.fn(),
    send: vi.fn(),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(listener);
      listeners.set(channel, set);
    }),
    off: vi.fn(removeChannelListener),
    removeListener: vi.fn(removeChannelListener),
    getPathForFile: vi.fn(),
  };
});

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: Record<string, unknown>) => {
      harness.exposedCalls.push([name, api]);
      harness.exposed.set(name, api);
    },
  },
  ipcRenderer: {
    invoke: harness.invoke,
    send: harness.send,
    on: harness.on,
    off: harness.off,
    removeListener: harness.removeListener,
  },
  webUtils: {
    getPathForFile: harness.getPathForFile,
  },
}));

const EXPECTED_NAMESPACE_KEYS: Record<string, readonly string[]> = {
  agui: ["cancel", "getInterruptedRun", "getRunStatus", "onEvent", "reportRunPersisted", "run"],
  appUpdate: ["download", "getState", "install", "onStateChanged"],
  chat: [
    "captionImage",
    "close",
    "endWindowDrag",
    "getEnabledStickers",
    "getGeneralSettings",
    "getImagePreview",
    "getImageSendStrategy",
    "getReasoningState",
    "ingestDroppedFiles",
    "isMaximized",
    "minimize",
    "onScreenshotInsert",
    "saveScreenshotTemp",
    "setReasoning",
    "startScreenshot",
    "startWindowDrag",
    "toggleMaximize",
  ],
  chatStore: [
    "append",
    "compactConversation",
    "create",
    "delete",
    "exportWorkMarkdown",
    "get",
    "list",
    "notifyReactReady",
    "onChanged",
    "onReactSwitchSession",
    "openInReactChatWindow",
    "openWorkspace",
    "pendingAdjust",
    "pendingClaim",
    "pendingCompleteDispatch",
    "pendingEdit",
    "pendingEnqueue",
    "pendingList",
    "pendingRemove",
    "pendingUnmark",
    "pickWorkspaceFolder",
    "rename",
    "replaceTail",
    "setActiveSession",
    "setHarnessTier",
    "setModelProfile",
    "setPinned",
    "setWorkspace",
    "sidebarLayout",
    "upsert",
    "workspaceAuthorityMode",
  ],
  chatTts: ["onEvent", "play", "stop"],
  choice: ["resolve"],
  codeGit: ["cancelReadOnlyReview", "commit", "confirmReadOnlyReview", "getStatus", "listReadOnlyReviewLocalModels",
    "onChanged", "previewReadOnlyReview", "push", "switchBranch", "unwatch", "watch", "writePilot"],
  desktopAsr: ["cancel", "frame", "start", "stop"],
  firefly: [
    "getCursorPosition",
    "minimize",
    "moveTo",
    "onPetVisibilityChanged",
    "onPetZoom",
    "setDragging",
    "setInteractive",
  ],
  fireflyAppearance: ["get", "onChanged"],
  fireflyFont: ["get", "onChanged"],
  fireflyScheduler: ["add", "confirmPluginProposal", "delete", "fireNow", "getHistory", "getTools", "list", "listPluginProposals", "rejectPluginProposal", "toggle", "update"],
  fireflyTheme: ["get", "getColors", "onChanged", "onColorsChanged"],
  live2dWork: ["getWorking", "onChanged"],
  manualBrowser: ["execute", "getAvailability", "getPermission", "onChanged", "requestPermission", "revokePermission"],
  manualBrowserWorkspace: [
    "closeTab",
    "execute",
    "getAvailability",
    "getPermission",
    "getTabs",
    "newTab",
    "onChanged",
    "onToolsChanged",
    "requestPermission",
    "revokePermission",
    "selectTab",
    "tool",
  ],
  memoryAutomation: ["configure", "state"],
  memoryPanel: [
    "applyAction",
    "auditSource",
    "deleteImportedDoc",
    "getData",
    "getState",
    "onInvalidated",
  ],
  modelConfig: [
    "cancelModelDownload",
    "get",
    "getConnectionSnapshot",
    "getModelDownloadProgress",
    "getModelInstallStatus",
    "onChanged",
    "onConnectionChanged",
    "onModelDownloadProgress",
    "startModelDownload",
  ],
  music: ["control", "getStatus"],
  openInApp: ["listApps", "open"],
  plugins: [
    "getV2Borrowing",
    "getV2Confirms",
    "importFolder",
    "importZip",
    "list",
    "onChanged",
    "onV2BorrowingChanged",
    "onV2ConfirmRequest",
    "onV2ConfirmSettled",
    "open",
    "rescan",
    "resolveV2Confirm",
    "setEnabled",
    "setModelRateLimit",
    "setPermission",
    "stopV2Borrowing",
    "uninstall",
  ],
  review: ["get", "restore"],
  schedulerEvents: ["onEvent"],
  settings: [
    "addMcpServer",
    "authorizeMcpServer",
    "beginScreenshotHotkeyCapture",
    "channelsContextBind",
    "channelsContextBindingsGet",
    "channelsContextUnbind",
    "channelsGetConfig",
    "channelsGetStatus",
    "channelsLogClear",
    "channelsLogGet",
    "channelsQqBotTestConnection",
    "channelsQqResolveAuthRequirement",
    "channelsQqTestConnection",
    "channelsRestart",
    "channelsSaveConfig",
    "channelsSenderResolve",
    "channelsWechatLoginStart",
    "clearTtsCache",
    "close",
    "deleteModelProfile",
    "embeddingSetModel",
    "endScreenshotHotkeyCapture",
    "externalSkills",
    "fetchModels",
    "getAgentRouting",
    "getConfig",
    "getDesktopGrant",
    "getGeneral",
    "getGovernanceSettings",
    "getPermissionLevel",
    "getPlanState",
    "getRerankerStatus",
    "getSkillCatalog",
    "getSkillModeOverrides",
    "getTimeoutSettings",
    "getToolCatalog",
    "getToolModeOverrides",
    "getTtsCacheStats",
    "getTtsSettings",
    "importUiFont",
    "listMcpServers",
    "listModelProfiles",
    "minimize",
    "onChannelsInstallProgress",
    "onChannelsStatusChanged",
    "onChannelsWechatLoginDone",
    "onChannelsWechatQrcode",
    "onPermissionApprovalRequest",
    "onPermissionApprovalSettled",
    "onPlanStateChanged",
    "onPopQuizRequest",
    "onPopQuizSettled",
    "onSwitchSection",
    "onTtsPlaybackEvent",
    "onTtsSettingsChanged",
    "openStickerManager",
    "pickUiFont",
    "previewTts",
    "rejectAndStopApproval",
    "removeMcpServer",
    "rerankerSetMode",
    "rescanSkills",
    "resetUiFont",
    "resolveInputModalities",
    "resolvePermissionApproval",
    "resolvePopQuiz",
    "revokeDesktopControl",
    "saveConfig",
    "saveGeneral",
    "saveGovernanceSettings",
    "saveModelProfile",
    "saveTimeoutSettings",
    "saveTtsSettings",
    "selectDesktopControlMode",
    "setDefaultModelProfile",
    "setMcpServerEnabled",
    "setPermissionLevel",
    "setPetAlwaysOnTop",
    "setPetVisible",
    "setPetZoom",
    "setPlanMode",
    "setSkillEnabled",
    "setSkillModeOverride",
    "setToolModeOverride",
    "skipPopQuiz",
    "stickerAdd",
    "stickerPickFile",
    "stopTtsPreview",
    "testConnection",
    "translateSkillDescriptions",
    "updateAgentRouting",
  ],
  sidebar: ["close", "minimize", "openSettings", "toggleAlwaysOnTop"],
  stickerManager: ["close", "getConfig", "minimize", "setEnabled"],
  toast: ["clicked", "dismissed", "getAll", "inspectApproval", "onPush", "onRemove", "reportHeight", "resolveApproval"],
  computerUseBanner: ["getState", "onStateChanged", "requestStop"],
  telemetry: ["clear", "exportOtlp", "getDashboard", "getTraceTree", "listTraces", "setEnabled"],
  tokenUsage: ["clear", "get", "history", "sessionStats"],
  user: ["getAvatar", "getProfile", "onAvatarChanged", "onProfileChanged", "saveProfile", "uploadAvatar"],
  workspaceFiles: ["list", "projectLessonGrant", "read", "save"],
};

const EXPECTED_NESTED_KEYS: Array<[namespace: string, nestedKey: string, keys: readonly string[]]> = [
  ["settings", "externalSkills", ["cancel", "commit", "detail", "list", "prepare"]],
  ["chatStore", "sidebarLayout", ["get", "mutate", "onChanged"]],
];

describe("preload exposure surface", () => {
  beforeEach(async () => {
    vi.resetModules();
    harness.exposedCalls.length = 0;
    harness.exposed.clear();
    harness.listeners.clear();
    harness.invoke.mockReset();
    harness.send.mockReset();
    harness.on.mockClear();
    harness.off.mockClear();
    harness.removeListener.mockClear();
    harness.getPathForFile.mockReset();
    await import("../preload/index");
  });

  it("exposes the exact 33 window namespaces once each via contextBridge.exposeInMainWorld", () => {
    const expectedNamespaces = Object.keys(EXPECTED_NAMESPACE_KEYS).sort();
    expect(expectedNamespaces).toHaveLength(33);
    expect(harness.exposedCalls.map(([name]) => name).sort()).toEqual(expectedNamespaces);
    expect([...harness.exposed.keys()].sort()).toEqual(expectedNamespaces);
  });

  it("initializes the dedicated real chat preload from the same common APIs and document identity", async () => {
    const common = [...harness.exposed.keys()].sort();
    vi.resetModules();
    harness.exposed.clear();
    harness.exposedCalls.length=0;
    harness.invoke.mockReset();
    await import("../preload/chat-window");
    const {pageTargetKey} = await import("../preload/index");
    expect([...harness.exposed.keys()].sort()).toEqual(common);
    expect(harness.exposedCalls.map(([name])=>name).sort()).toEqual(common);
    expect(harness.exposed.has("pageTargetKey")).toBe(false);
    const chatStore=harness.exposed.get("chatStore")!;
    await (chatStore.setActiveSession as (id:string,mode:string)=>unknown)("current-chat","chat");
    expect(harness.invoke).toHaveBeenLastCalledWith("chats:set-active-session",{
      sessionId:"current-chat",mode:"chat",rendererTargetId:pageTargetKey,
    });
  });

  it.each([true, false])("exposes the two restricted inspector APIs only to the real chat main frame: %s", async (isMainFrame) => {
    const common = [...harness.exposed.keys()].sort();
    vi.resetModules();
    harness.exposed.clear(); harness.exposedCalls.length = 0; harness.invoke.mockReset();
    const previous = Object.getOwnPropertyDescriptor(process, "isMainFrame");
    Object.defineProperty(process, "isMainFrame", { value: isMainFrame, configurable: true });
    try {
      await import("../preload/chat-window");
      const expected = [...common, ...(isMainFrame ? ["workspaceTerminal", "sideChat"] : [])].sort();
      expect([...harness.exposed.keys()].sort()).toEqual(expected);
      expect(harness.exposedCalls.map(([name]) => name).sort()).toEqual(expected);
      expect(harness.exposed.has("pageTargetKey")).toBe(false);
      if (!isMainFrame) return;
      const terminal = harness.exposed.get("workspaceTerminal")!, side = harness.exposed.get("sideChat")!;
      expect(Object.keys(terminal).sort()).toEqual(["close","listJobs","onChanged","open","read","resize","stopJob","write"]);
      expect(Object.keys(side).sort()).toEqual(["cancel","close","configure","configureTask","onEvent","open","send","status","taskStatus"]);
      const { pageTargetKey } = await import("../preload/index");
      const chat = harness.exposed.get("chatStore")!;
      await (chat.setActiveSession as (id:string,mode:string)=>unknown)("current-chat","work");
      const request = { sessionId:"current-chat", cols:80, rows:24 };
      await (terminal.open as (request:unknown)=>unknown)(request);
      await (side.open as (id:string)=>unknown)("current-chat");
      expect(harness.invoke.mock.calls).toContainEqual(["chats:set-active-session", { sessionId:"current-chat", mode:"work", rendererTargetId:pageTargetKey }]);
      expect(harness.invoke.mock.calls).toContainEqual(["user-terminal:open", pageTargetKey, request]);
      expect(harness.invoke.mock.calls).toContainEqual(["side-chat:open", pageTargetKey, "current-chat"]);
    } finally {
      if (previous) Object.defineProperty(process, "isMainFrame", previous);
      else Reflect.deleteProperty(process, "isMainFrame");
    }
  });

  it.each(Object.entries(EXPECTED_NAMESPACE_KEYS))(
    "freezes exact method keys and function types on window.%s",
    (namespace, expectedKeys) => {
      const api = harness.exposed.get(namespace);
      expect(api).toBeDefined();
      expect(Object.keys(api!).sort()).toEqual([...expectedKeys]);

      const expectedNested = new Set(
        EXPECTED_NESTED_KEYS.filter(([ns]) => ns === namespace).map(([, nestedKey]) => nestedKey),
      );
      for (const key of expectedKeys) {
        if (expectedNested.has(key)) {
          expect(typeof api![key]).toBe("object");
          expect(api![key]).not.toBeNull();
        } else {
          expect(typeof api![key], `${namespace}.${key}`).toBe("function");
        }
      }
    },
  );

  it.each(EXPECTED_NESTED_KEYS)(
    "freezes exact method keys and function types on window.%s.%s",
    (namespace, nestedKey, expectedKeys) => {
      const parent = harness.exposed.get(namespace);
      const nested = parent?.[nestedKey] as Record<string, unknown> | undefined;
      expect(nested).toBeDefined();
      expect(Object.keys(nested!).sort()).toEqual([...expectedKeys]);
      for (const key of expectedKeys) {
        expect(typeof nested![key], `${namespace}.${nestedKey}.${key}`).toBe("function");
      }
    },
  );

  it("excludes retired namespaces and forbidden bypass/constructor properties", () => {
    const retiredGlobals = ["moments", "call", "openCall", "LEGACY_WINDOW_API_NAMES"];
    for (const forbidden of retiredGlobals) {
      expect(harness.exposed.has(forbidden), `unexpected global ${forbidden}`).toBe(false);
    }

    for (const [namespace, api] of harness.exposed.entries()) {
      expect(Object.prototype.hasOwnProperty.call(api, "openCall"), `${namespace}.openCall`).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(api, "grant"), `${namespace}.grant`).toBe(false);
    }

    const memoryPanel = harness.exposed.get("memoryPanel")!;
    for (const forbidden of ["bindActor", "event", "source"]) {
      expect(Object.prototype.hasOwnProperty.call(memoryPanel, forbidden), `memoryPanel.${forbidden}`).toBe(false);
    }
  });
});
