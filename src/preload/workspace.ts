import type {} from "electron";
import { IPC } from "../shared/ipc-channels";
import type { CodeWritePilotRequest, CodeWritePilotStatus } from "../shared/code-write-pilot";
import type { CodeReviewConfirmResult, CodeReviewLocalModel, CodeReviewPreviewInput, CodeReviewPreviewResult, CodeReviewStatusOnly, CodeReviewTicket } from "../shared/code-review-confirmation";
import type { OpenInAppListResult, OpenInAppOpenResult } from "../shared/open-in-app-types";
import type { ReviewRestoreOutcome, ReviewSnapshot } from "../shared/review-types";
import type { WorkspaceListResult, WorkspacePreviewPageRequest, WorkspaceReadResult, WorkspaceSaveResult } from "../shared/workspace-files-types";

export interface WorkspaceIpcRenderer {
    invoke: (channel: string, ...args: unknown[]) => Promise<any>;
    on: (channel: string, listener: (event: any, ...args: any[]) => void) => unknown;
    removeListener: (channel: string, listener: (event: any, ...args: any[]) => void) => unknown;
}

export function createReviewApi(ipcRenderer: WorkspaceIpcRenderer) {
    return {
        get: (runId: string) => {
            return ipcRenderer.invoke(IPC.REVIEW_GET, runId) as Promise<ReviewSnapshot | null>;
        },
        restore: (runId: string) => {
            return ipcRenderer.invoke(IPC.REVIEW_RESTORE, runId) as Promise<ReviewRestoreOutcome>;
        },
    };
}

export function createWorkspaceFilesApi(ipcRenderer: WorkspaceIpcRenderer) {
    return {
        projectLessonGrant: (sessionId: string, change?: import("../shared/open-in-app-types").ProjectLessonChange) =>
            ipcRenderer.invoke(IPC.PROJECT_LESSON_GRANT, { sessionId, ...change }) as Promise<import("../shared/open-in-app-types").ProjectLessonGrant | null>,
        list: (conversationKey: string, relPath: string) => {
            return ipcRenderer.invoke(IPC.WORKSPACE_FILES_LIST, { sessionId: conversationKey, relPath }) as Promise<WorkspaceListResult>;
        },
        read: (conversationKey: string, relPath: string, page?: WorkspacePreviewPageRequest) => {
            return ipcRenderer.invoke(IPC.WORKSPACE_FILES_READ, { sessionId: conversationKey, relPath, ...(page === undefined ? {} : { page }) }) as Promise<WorkspaceReadResult>;
        },
        save: (conversationKey: string, relPath: string, content: string, editVersion: string) => {
            return ipcRenderer.invoke(IPC.WORKSPACE_FILES_SAVE, {
                sessionId: conversationKey,
                relPath,
                content,
                editVersion,
            }) as Promise<WorkspaceSaveResult>;
        },
    };
}

export function createOpenInAppApi(ipcRenderer: WorkspaceIpcRenderer) {
    return {
        listApps: (conversationKey: string) => {
            return ipcRenderer.invoke(IPC.WORKSPACE_OPEN_IN_LIST_APPS, { sessionId: conversationKey }) as Promise<OpenInAppListResult>;
        },
        open: (conversationKey: string, appId: string) => {
            return ipcRenderer.invoke(IPC.WORKSPACE_OPEN_IN, { sessionId: conversationKey, appId }) as Promise<OpenInAppOpenResult>;
        },
    };
}

export function createCodeGitApi(ipcRenderer: WorkspaceIpcRenderer) {
    return {
        writePilot: (request: CodeWritePilotRequest): Promise<CodeWritePilotStatus> => ipcRenderer.invoke(IPC.CODE_WRITE_PILOT, request),
        listReadOnlyReviewLocalModels: (sessionId: string): Promise<readonly CodeReviewLocalModel[]> =>
            ipcRenderer.invoke(IPC.CODE_REVIEW_PREVIEW, { sessionId, action: "list-local-models" }),
        previewReadOnlyReview: (request: CodeReviewPreviewInput): Promise<CodeReviewPreviewResult> => {
            return ipcRenderer.invoke(IPC.CODE_REVIEW_PREVIEW, request);
        },
        confirmReadOnlyReview: (ticket: CodeReviewTicket): Promise<CodeReviewConfirmResult> => {
            return ipcRenderer.invoke(IPC.CODE_REVIEW_CONFIRM, ticket);
        },
        cancelReadOnlyReview: (ticket: CodeReviewTicket): Promise<CodeReviewStatusOnly> => {
            return ipcRenderer.invoke(IPC.CODE_REVIEW_CANCEL, ticket);
        },
        getStatus: (conversationKey: string) => {
            return ipcRenderer.invoke(IPC.CODE_GIT_STATUS, conversationKey);
        },
        watch: (conversationKey: string) => {
            return ipcRenderer.invoke(IPC.CODE_GIT_WATCH, conversationKey);
        },
        unwatch: (conversationKey: string) => {
            return ipcRenderer.invoke(IPC.CODE_GIT_UNWATCH, conversationKey);
        },
        switchBranch: (conversationKey: string, branch: string, create = false) => {
            return ipcRenderer.invoke(IPC.CODE_GIT_SWITCH_BRANCH, { sessionId: conversationKey, branch, create });
        },
        commit: (conversationKey: string, message: string, paths: string[]) => {
            return ipcRenderer.invoke(IPC.CODE_GIT_COMMIT, { sessionId: conversationKey, message, paths });
        },
        push: (conversationKey: string) => {
            return ipcRenderer.invoke(IPC.CODE_GIT_PUSH, conversationKey);
        },
        onChanged: (receive: (message: {
            sessionId: string;
        }) => void) => {
            const forwardEvent = (_ipcEvent: Electron.IpcRendererEvent, message: {
                sessionId: string;
            }) => {
                return receive(message);
            };
            ipcRenderer.on(IPC.CODE_GIT_CHANGED, forwardEvent);
            return () => {
                return ipcRenderer.removeListener(IPC.CODE_GIT_CHANGED, forwardEvent);
            };
        },
    };
}
