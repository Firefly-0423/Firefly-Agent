// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ChatSession } from "../../../../../shared/chat-types";
import { FeedbackProvider } from "../../../components/feedback/FeedbackProvider";
import { ChatPage } from "./ChatPage";
import type { ChatStoreApi } from "./chat-page-bridge";
import { LAST_MODE_STORAGE_KEY } from "./chat-page-normalizers";

it("keeps the confirmed model and current workspace when an older real model-picker response arrives last", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("Unexpected network in synthetic renderer fixture"); }));
  localStorage.setItem(LAST_MODE_STORAGE_KEY, "work");

  const names = ["model-a", "model-b", "model-c"];
  const project = (name: string) => ({ workspaceRoot: `E:/synthetic/${name}`, displayName: name, boundAt: 1, bindingId: name });
  let current: ChatSession = { id: "work-fixture", mode: "work", title: "Permission fixture", identityId: null, createdAt: 1,
    updatedAt: 1, messageCount: 0, modelProfileId: "model-a", workspaceBinding: project("old-project"), messages: [] };
  let acceptOld!: (session: ChatSession) => void, older: ChatSession | undefined;
  const setModelProfile = vi.fn(async (id: string, modelProfileId?: string) => {
    expect(id).toBe(current.id);
    current = { ...current, modelProfileId };
    if (modelProfileId !== "model-b") return { ...current };
    older = { ...current };
    return await new Promise<ChatSession>(resolve => { acceptOld = resolve; });
  });
  const store = {
    list: async (query?: { mode?: string }) => !query?.mode || query.mode === "work" ? [current] : [],
    get: async () => ({ ...current }), setModelProfile,
    onChanged: () => () => {}, onReactSwitchSession: () => () => {}, notifyReactReady() {},
    setActiveSession: async () => {}, pendingList: async () => [], pendingClaim: async () => ({ok:true,claimed:false}),
    workspaceAuthorityMode: async () => "legacy" as const,
    pickWorkspaceFolder: async () => ({ ok: true, path: project("new-project").workspaceRoot, displayName: "new-project" }),
    setWorkspace: async () => { current = { ...current, workspaceBinding: project("new-project") }; return { ok: true }; },
  } as unknown as ChatStoreApi;
  vi.stubGlobal("chatStore", store);
  const noEvents = () => () => {};
  vi.stubGlobal("settings", { onPermissionApprovalRequest: noEvents, onPermissionApprovalSettled: noEvents, onPopQuizRequest: noEvents, onPopQuizSettled: noEvents, listModelProfiles: async () => ({ profiles: names.map(id => ({ id, model: id, provider: "Offline" })), defaultModelProfileId: names[0] }) });
  const projectLessonGrant = vi.fn(async () => ({
    scopeNonce:"synthetic-main-response",revision:0,write:false,read:false,
    target:{sessionId:current.id,bindingId:current.workspaceBinding?.bindingId,profileId:current.modelProfileId},
  }));
  vi.stubGlobal("workspaceFiles", {projectLessonGrant});
  const host = document.body.appendChild(document.createElement("main")), root = createRoot(host);
  const click = async (selector: string, label?: string) => {
    const element = [...document.querySelectorAll<HTMLButtonElement>(selector)].find(node => !label || node.textContent?.includes(label));
    expect(element, `${selector} ${label ?? ""}`).toBeTruthy();
    await act(async () => element!.click());
  };
  const model = () => host.querySelector(".ff-model-effort__model")?.textContent;
  const choose = async (name: string) => {
    // The unified model-and-effort panel stays open after a selection.
    if (!document.querySelector(".ff-model-effort.is-open")) await click(".ff-model-effort");
    await click(".ff-model-list__item", name);
  };
  try {
    await act(async () => root.render(React.createElement(FeedbackProvider, null, React.createElement(ChatPage))));
    expect(host.querySelector("header h1")?.textContent).toBe(current.title);
    expect(model()).toBe("model-a");
    await choose("model-b");
    expect(older?.workspaceBinding?.bindingId).toBe("old-project");
    await click(".ff-permission-control");
    expect(projectLessonGrant).not.toHaveBeenCalled();
    await click(".ff-permission-control");
    await click(".ff-composer__workspace");
    expect(current.workspaceBinding?.bindingId).toBe("new-project");
    await choose("model-c");
    expect(model()).toBe("model-c");
    await act(async () => acceptOld(older!));
    expect(setModelProfile.mock.calls).toEqual([["work-fixture", "model-b"], ["work-fixture", "model-c"]]);
    expect(model()).toBe("model-c");
    await click(".ff-permission-control");
    const panel = document.querySelector(".ff-permission-panel__project");
    expect(panel?.textContent).toContain("new-project");
    expect(panel?.textContent).toContain("model-c");
    expect(panel?.querySelectorAll('[role="switch"]')).toHaveLength(2);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove(); localStorage.removeItem(LAST_MODE_STORAGE_KEY); vi.unstubAllGlobals();
  }
});
