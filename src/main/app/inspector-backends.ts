import { app, dialog, type BrowserWindow } from "electron";
import { IPC } from "../../shared/ipc-channels";
import type { IpcScope } from "../base/ipc/ipc-scope";
import type { InteractiveExecutionLease } from "../base/lifecycle/interactive-execution-exclusion";
import { onPermissionGenerationChange, readPermissionGeneration } from "../base/status/observed-permission-generation";
import { getStorageContext, installedStorageContext } from "../base/storage/storage-context";
import { getConversationTranscriptStore } from "../conversation/transcript/conversation-transcript-store";
import { subscribeDirectBackgroundJobCreated } from "../agent/tools/builtin-tools/shell-job-origin";
import { findActiveConversationForRun, type SideAguiIngress } from "../features/chat/agui-bridge";
import { registerSideChatIpc } from "../features/chat/side-chat-ipc";
import * as chatsStore from "../features/sessions/chats-store";
import { registerUserTerminalIpc } from "../features/sessions/user-terminal-ipc";
import { createTerminalJobsOwner } from "../features/sessions/user-terminal-jobs";
import { acquireSavedModelProfileLease, getDefaultModelProfile, listCachedSavedModelProfileIds, loadModelSettings, onModelConnectionChanged } from "../model/config/model-settings";
import { activeChatTargetRegistry } from "../platform/interaction/active-chat-target";
import { createInspectorTerminalAuthority } from "../platform/interaction/inspector-terminal-authority";
import { isPrivateSideSession } from "../platform/interaction/side-chat-owner";
import { getCurrentLevel } from "../platform/permission/permission";
import { createWindowsTerminalTransportFactory } from "../platform/user-terminal/terminal-native-launcher";
import { createTerminalOwner } from "../platform/user-terminal/terminal-owner";
import { createInspectorJobOriginCapture } from "./inspector-job-origin";
import { createInspectorParentSelectionReader } from "./inspector-parent-selection";
import { createUserTerminalConfirmation } from "./inspector-terminal-confirmation";

interface InspectorBackendOptions {
  ipc: IpcScope;
  getChatWindow(): BrowserWindow | null;
  isReady(): boolean;
  tryAcquireTerminalExclusion(): InteractiveExecutionLease | null;
  sideIngress: SideAguiIngress;
}

/** Compose the two independent owners on the actual desktop authority and existing Chat ingress. */
export function registerInspectorBackends(options: InspectorBackendOptions) {
  const targets = activeChatTargetRegistry;
  const authority = createInspectorTerminalAuthority({
    getChatContents: () => options.getChatWindow()?.webContents,
    getActiveTarget: () => targets.getActive(),
    captureActiveSignal: () => targets.captureActiveSignal(),
    getSessionKind: id => chatsStore.getSessionKind(id) ?? null,
    getStorageIdentity: installedStorageContext,
    getPermissionGeneration: readPermissionGeneration,
    getPermissionLevel: getCurrentLevel,
    onPermissionGenerationChange,
    captureWorkspace: (id, mode) => {
      const proof = chatsStore.captureWorkspaceBindingForRun(id, mode);
      if (!proof?.binding.bindingId) return null;
      return { root: proof.binding.workspaceRoot, bindingId: proof.binding.bindingId, current: proof.directoryCurrent };
    },
    onWorkspaceBindingChanged: chatsStore.onWorkspaceBindingChanged,
    isReady: options.isReady,
  });
  const parent = createInspectorParentSelectionReader({
    storageIdentity: installedStorageContext,
    sessionKind: id => chatsStore.getSessionKind(id) ?? null,
    selectionRevision: chatsStore.getSessionModelSelectionRevision,
    readSelection: id => {
      const session = chatsStore.getSession(id);
      return session ? { id: session.id, mode: session.mode, modelProfileId: session.modelProfileId } : null;
    },
    defaultProfileId: () => getDefaultModelProfile(loadModelSettings())?.id,
    hasSavedProfile: id => listCachedSavedModelProfileIds().includes(id),
    isPrivateSideSession,
  });
  const terminal = createTerminalOwner({
    captureAccess: authority.captureAccess,
    tryAcquireExclusive: options.tryAcquireTerminalExclusion,
    confirmUser: createUserTerminalConfirmation({
      getWindow: options.getChatWindow, contentsFor: authority.contentsFor,
      showMessage: (window, request) => dialog.showMessageBox(window, request),
    }),
    createTransport: createWindowsTerminalTransportFactory({
      isPackaged: app.isPackaged, appPath: app.getAppPath(), resourcesDirectory: process.resourcesPath,
    }),
    emitChanged(requester, event) {
      // The owner holds display cleanup exclusion if this old frame cannot acknowledge.
      try { authority.contentsFor(requester)?.send(IPC.USER_TERMINAL_CHANGED, event); } catch { /* neutral */ }
    },
  });
  const jobs = createTerminalJobsOwner({
    captureCreationScope: createInspectorJobOriginCapture({
      storageIdentity: installedStorageContext,
      findActiveConversationForRun,
      captureWorkspace: chatsStore.captureWorkspaceBindingForRun,
    }),
    captureJobScope: authority.captureJobScope,
    subscribeCreated: subscribeDirectBackgroundJobCreated,
  });
  let side: ReturnType<typeof registerSideChatIpc>;
  try {
    // Retire the original managed transcript even after authority/path changes. Never re-resolve a root on cleanup.
    const transcript = getConversationTranscriptStore(getStorageContext().dataRoot);
    registerUserTerminalIpc(options.ipc, { captureRequester: authority.captureRequester, owner: terminal, jobs });
    side = registerSideChatIpc({
      targets,
      getChatWindow: options.getChatWindow,
      getDocumentSignal(caller, pageKey) {
        // Revocation notification also needs the original still-visible document after parent/model/account loss.
        const requester = authority.captureRequester(caller, pageKey);
        return requester ? authority.documentSignal(requester) : undefined;
      },
      readParent: id => options.isReady() ? parent.read(id) : null,
      acquireModelLease: acquireSavedModelProfileLease,
      onParentAuthorityChanged(listener) {
        const offSelection = chatsStore.onSessionModelSelectionChanged(listener);
        try {
          const offModel = onModelConnectionChanged(listener);
          return () => { offSelection(); offModel(); };
        } catch (error) { offSelection(); throw error; }
      },
      clearObservedParent: parent.clear,
      ingress: options.sideIngress,
      deleteTemporaryTranscript: id => transcript.deleteConversation(id),
    }, options.ipc);
  } catch (error) {
    // Any partially registered terminal handlers now fail the document admission.
    jobs.dispose(); authority.dispose(); parent.clear(); void terminal.dispose();
    throw error;
  }
  let stopping: Promise<void> | undefined;
  return Object.freeze({
    dispose(): Promise<void> {
      return stopping ??= (async () => {
        let cleanupFailed = false;
        try { jobs.dispose(); } catch { cleanupFailed = true; }
        // Keep the document authority until the live owners have completed cleanup;
        // old-display clear acknowledgements are not a new execution grant.
        const [native, sideResult] = await Promise.allSettled([terminal.dispose(), side.dispose()]);
        try { authority.dispose(); } catch { cleanupFailed = true; }
        parent.clear();
        if (cleanupFailed || native.status !== "fulfilled" || native.value !== true || sideResult.status !== "fulfilled") {
          throw new Error("INSPECTOR_BACKENDS_CLEANUP_UNKNOWN");
        }
      })();
    },
  });
}
