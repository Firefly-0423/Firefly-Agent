import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from "electron";
import type { ConversationMode } from "../../../shared/chat-types";
import type { ActiveChatTarget } from "./active-chat-target";

type Caller = Pick<IpcMainInvokeEvent, "sender" | "senderFrame">;
type TerminalMode = Extract<ConversationMode, "work" | "code">;
interface Requester { readonly document: object }
interface CapturedWorkspace {
  readonly root: string;
  readonly bindingId: string;
  current(): boolean;
}
interface TerminalWorkspace extends CapturedWorkspace {
  directoryCurrent(): boolean;
}
interface Options {
  getChatContents(): WebContents | undefined;
  getActiveTarget(): ActiveChatTarget | null;
  captureActiveSignal(): AbortSignal | undefined;
  getSessionKind(id: string): {mode: ConversationMode; temporary: boolean} | null;
  getStorageIdentity(): object | undefined;
  getPermissionGeneration(): object | undefined;
  getPermissionLevel(): unknown;
  onPermissionGenerationChange(listener: (next: object | undefined) => void): () => void;
  captureWorkspace(id: string, mode: TerminalMode): CapturedWorkspace | null;
  captureTerminalWorkspace(id: string, mode: TerminalMode): TerminalWorkspace | null;
  isTerminalPage(url: unknown): boolean;
  onWorkspaceBindingChanged(listener: (id: string) => void): () => void;
  isReady(): boolean;
}
interface Document {
  readonly requester: Requester;
  readonly sender: WebContents;
  readonly frame: WebFrameMain;
  readonly pageTargetKey: string;
  readonly navigation: AbortController;
  /** A wrong observed Main URL retires only manual terminal authority. */
  readonly terminalNavigation: AbortController;
  readonly gone: AbortController;
  replacementCommitted: boolean;
  detach(): void;
}

function sameTarget(left: ActiveChatTarget, right: ActiveChatTarget | null): boolean {
  return !!right && left.sessionId === right.sessionId && left.mode === right.mode &&
    left.webContentsId === right.webContentsId && left.rendererTargetId === right.rendererTargetId;
}

/** Opt-in Main document and terminal access authority; never accepts a renderer-projected workspace grant. */
export function createInspectorTerminalAuthority(options: Options) {
  const records = new Map<WebContents, Document>();
  const retiredPages = new WeakMap<WebContents, Set<string>>();
  // Retired page keys live only with their WebContents; exhausting the bound denies fresh admission.
  const retiredPageLimit = 4096;
  const byToken = new WeakMap<object, Document>();
  let permissionEpoch = new AbortController();
  let workspaceEpoch = new AbortController();
  let disposed = false;
  const unsubscribePermission = options.onPermissionGenerationChange(() => {
    const previous = permissionEpoch;
    permissionEpoch = new AbortController();
    previous.abort();
  });
  const unsubscribeWorkspace = options.onWorkspaceBindingChanged(id => {
    let changed = true;
    try { changed = options.getActiveTarget()?.sessionId === id; } catch {/* Fail closed if the actual target cannot be read. */}
    if (!changed) return;
    const previous = workspaceEpoch;
    workspaceEpoch = new AbortController();
    previous.abort();
  });

  function trusted(caller: Caller): caller is Caller & {senderFrame: WebFrameMain} {
    try {
      const contents = options.getChatContents();
      return !disposed && !!contents && !contents.isDestroyed() && caller.sender === contents &&
        !!caller.senderFrame && caller.senderFrame === contents.mainFrame;
    } catch { return false; }
  }

  function allowedTerminalPage(frame: WebFrameMain): boolean {
    try { return options.isTerminalPage(frame.url) === true; } catch { return false; }
  }
  function terminalPageCurrent(document: Document): boolean {
    if (document.terminalNavigation.signal.aborted) return false;
    if (allowedTerminalPage(document.frame)) return true;
    document.terminalNavigation.abort();
    return false;
  }

  function newDocument(sender: WebContents, frame: WebFrameMain, pageTargetKey: string): Document {
    const navigation = new AbortController(), gone = new AbortController(), terminalNavigation = new AbortController();
    const requester = Object.freeze({document:Object.freeze({})});
    const record: Document = {
      requester, sender, frame, pageTargetKey, navigation, terminalNavigation, gone, replacementCommitted:false,
      detach(){
        sender.removeListener("did-start-navigation", start);
        sender.removeListener("did-frame-navigate", commit);
        sender.removeListener("did-finish-load", finish);
        sender.removeListener("render-process-gone", crash);
        sender.removeListener("destroyed", destroy);
      },
    };
    function retireDocument() {
      navigation.abort();
      gone.abort();
      const keys = retiredPages.get(sender) ?? new Set<string>();
      keys.add(pageTargetKey);
      retiredPages.set(sender,keys);
      if (records.get(sender) === record) records.delete(sender);
      record.detach();
    }
    function start(details: {isMainFrame:boolean;isSameDocument:boolean}) {
      if (details.isMainFrame && !details.isSameDocument) navigation.abort();
    }
    function commit(_event: unknown, _url: string, _status: number, _text: string, isMainFrame: boolean) {
      if (!isMainFrame) return;
      record.replacementCommitted = true;
      navigation.abort();
    }
    function finish() {
      // A navigation start alone never proves that the old terminal pixels disappeared.
      if (record.replacementCommitted) retireDocument();
    }
    function crash() { navigation.abort(); }
    function destroy() { retireDocument(); }
    try {
      sender.on("did-start-navigation",start);
      sender.on("did-frame-navigate",commit);
      sender.on("did-finish-load",finish);
      sender.on("render-process-gone",crash);
      sender.on("destroyed",destroy);
      if (navigation.signal.aborted || gone.signal.aborted || !trusted({sender,senderFrame:frame})) {
        throw new Error("INSPECTOR_DOCUMENT_UNAVAILABLE");
      }
    } catch (cause) {
      navigation.abort();
      record.detach();
      throw cause;
    }
    // A document first observed at another entry cannot grant a terminal by
    // using same-document URL mutation. Side/Jobs keep their own old policy.
    terminalPageCurrent(record);
    records.set(sender,record);
    byToken.set(requester.document,record);
    return record;
  }

  function documentFor(requester: Requester): Document | null {
    if (!requester || typeof requester.document !== "object" || !requester.document) return null;
    const record = byToken.get(requester.document);
    return record && !record.gone.signal.aborted && !record.replacementCommitted &&
      records.get(record.sender) === record && trusted({sender:record.sender,senderFrame:record.frame}) ? record : null;
  }

  function captureRequester(caller: Caller, pageTargetKey: unknown): Requester | null {
    if (!trusted(caller) || typeof pageTargetKey !== "string" || !pageTargetKey || pageTargetKey.length > 128) return null;
    const record = records.get(caller.sender);
    if (record) {
      // Same document may acknowledge display disposal after active-session/permission revocation.
      // A replacement frame cannot obtain its predecessor's identity or start a second capture.
      return !record.replacementCommitted && record.frame === caller.senderFrame &&
        record.pageTargetKey === pageTargetKey && !record.gone.signal.aborted ? record.requester : null;
    }
    try {
      const target = options.getActiveTarget();
      const retired = retiredPages.get(caller.sender);
      if (!target || target.webContentsId !== caller.sender.id || target.rendererTargetId !== pageTargetKey ||
          retired?.has(pageTargetKey) || (retired?.size ?? 0) >= retiredPageLimit) return null;
      return newDocument(caller.sender,caller.senderFrame,pageTargetKey).requester;
    } catch { return null; }
  }

  function terminalDocumentFor(requester: Requester): Document | null {
    const document = documentFor(requester);
    return document && terminalPageCurrent(document) ? document : null;
  }
  function captureTerminalRequester(caller: Caller, pageTargetKey: unknown): Requester | null {
    if (!trusted(caller)) return null;
    const existing = records.get(caller.sender);
    if (existing?.frame === caller.senderFrame) {
      if (!terminalPageCurrent(existing)) return null;
    } else if (!allowedTerminalPage(caller.senderFrame)) return null;
    const requester = captureRequester(caller,pageTargetKey);
    return requester && terminalDocumentFor(requester) ? requester : null;
  }

  function captureExistingJobScope(requester: Requester, sessionId: string) {
    const allowedLevel = (level:unknown) => level === "full" || level === "per-action" || level === "read-only";
    const document = documentFor(requester);
    if (!document || document.navigation.signal.aborted) return null;
    try {
      const target = options.getActiveTarget(), foreground = options.captureActiveSignal();
      if (!target || !foreground || foreground.aborted || target.sessionId !== sessionId ||
          target.webContentsId !== document.sender.id || target.rendererTargetId !== document.pageTargetKey ||
          (target.mode !== "work" && target.mode !== "code") || !allowedLevel(options.getPermissionLevel()) ||
          !options.isReady()) return null;
      const selected = Object.freeze({...target,mode:target.mode});
      const generation = options.getPermissionGeneration(), identity = options.getStorageIdentity();
      const kind = options.getSessionKind(sessionId);
      if (!generation || !identity || !kind || kind.mode !== target.mode || kind.temporary) return null;

      const invalidate = new AbortController();
      const signal = AbortSignal.any([invalidate.signal, document.navigation.signal, foreground,
        permissionEpoch.signal, workspaceEpoch.signal]);
      const workspace = options.captureWorkspace(sessionId,selected.mode);
      if (!workspace?.bindingId || !workspace.root) return null;
      const { root, bindingId } = workspace;
      const current = ():boolean => {
        if (signal.aborted) return false;
        try {
          const liveKind = options.getSessionKind(sessionId);
          if (documentFor(requester) === document && options.isReady() && allowedLevel(options.getPermissionLevel()) &&
              options.getPermissionGeneration() === generation && options.getStorageIdentity() === identity &&
              sameTarget(selected,options.getActiveTarget()) && options.captureActiveSignal() === foreground &&
              liveKind?.mode === selected.mode && !liveKind?.temporary && workspace.current() && !signal.aborted) return true;
        } catch {/* Unknown or failed authority never renews an old capture. */}
        invalidate.abort();
        return false;
      };
      if (!current()) return null;
      return {sessionId,mode:selected.mode,root,bindingId,storageIdentity:identity,signal,documentGone:document.gone.signal,current};
    } catch { return null; }
  }

  function captureAccess(requester: Requester, sessionId: string) {
    const document = terminalDocumentFor(requester);
    if (!document || document.navigation.signal.aborted) return null;
    try {
      const target = options.getActiveTarget(), foreground = options.captureActiveSignal();
      if (!target || !foreground || foreground.aborted || target.sessionId !== sessionId ||
          target.webContentsId !== document.sender.id || target.rendererTargetId !== document.pageTargetKey ||
          (target.mode !== "work" && target.mode !== "code") || !options.isReady()) return null;
      const selected=Object.freeze({...target,mode:target.mode});
      const identity=options.getStorageIdentity(),kind=options.getSessionKind(sessionId);
      if (!identity || !kind || kind.mode!==selected.mode || kind.temporary) return null;
      const invalidate=new AbortController();
      const signal=AbortSignal.any([invalidate.signal,document.navigation.signal,document.terminalNavigation.signal,foreground,workspaceEpoch.signal]);
      const workspace=options.captureTerminalWorkspace(sessionId,selected.mode);
      if (!workspace?.bindingId || !workspace.root) return null;
      const capturedWorkspace=workspace;
      const root=capturedWorkspace.root;
      function logicalCurrent():boolean {
        if (signal.aborted) return false;
        try {
          const liveKind=options.getSessionKind(sessionId);
          if (terminalDocumentFor(requester)===document && options.isReady() &&
              options.getStorageIdentity()===identity && sameTarget(selected,options.getActiveTarget()) &&
              options.captureActiveSignal()===foreground && liveKind?.mode===selected.mode && !liveKind?.temporary &&
              capturedWorkspace.current() && !signal.aborted) return true;
        } catch { /* An observed loss is irreversible. */ }
        invalidate.abort();return false;
      }
      function startupDirectoryCurrent():boolean {
        if (!logicalCurrent()) return false;
        try { if (capturedWorkspace.directoryCurrent() && logicalCurrent()) return true; } catch { /* Fail closed. */ }
        invalidate.abort();return false;
      }
      if (!startupDirectoryCurrent()) return null;
      // Interim: retain the old physical gate until the owner gains explicit
      // startup-only checks in the next independently tested commit.
      return Object.freeze({sessionId,root,signal,documentGone:document.gone.signal,current:startupDirectoryCurrent,startupDirectoryCurrent});
    } catch { return null; }
  }

  return Object.freeze({
    captureRequester,captureTerminalRequester,captureAccess,
    terminalContentsFor(requester:Requester): WebContents|undefined { return terminalDocumentFor(requester)?.sender; },
    /** Only metadata/cancellation of an already proven Agent job, still AI-generation bound. */
    captureJobScope(requester:Requester, sessionId:string) {
      const scope=captureExistingJobScope(requester,sessionId);
      if (!scope) return null;
      const {mode,root,bindingId,storageIdentity,signal,current}=scope;
      return Object.freeze({sessionId,mode,root,bindingId,storageIdentity,signal,current});
    },
    isCurrentRequester(requester: Requester): boolean { return !!documentFor(requester); },
    contentsFor(requester: Requester): WebContents | undefined { return documentFor(requester)?.sender; },
    documentSignal(requester: Requester): AbortSignal | undefined {
      const signal = documentFor(requester)?.navigation.signal;
      return signal?.aborted ? undefined : signal;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      permissionEpoch.abort();
      workspaceEpoch.abort();
      unsubscribePermission();
      unsubscribeWorkspace();
      for (const record of records.values()) {
        record.navigation.abort();
        record.detach();
      }
      // Disposal revokes access, but cannot itself prove that the old screen is gone.
      records.clear();
    },
  });
}
