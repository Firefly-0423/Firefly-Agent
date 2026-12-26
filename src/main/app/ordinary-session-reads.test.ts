import { EventEmitter } from "node:events";
import type { WebContents, WebFrameMain } from "electron";
import { expect, it, vi } from "vitest";
import { createActiveChatTargetRegistry } from "../platform/interaction/active-chat-target";
import { createSideChatOwner, isPrivateSideSession } from "../platform/interaction/side-chat-owner";
import { readOrdinarySession, readOrdinaryWorkspaceSession, listOrdinarySessions } from "./ordinary-session-reads";

const mockStore = vi.hoisted(() => ({ getSession: vi.fn(), getSessionForWorkspaceAccess: vi.fn(), listSessions: vi.fn() }));
vi.mock("../features/sessions/chats-store", () => mockStore);

it("rejects a genuine private Side lease ID before reading ordinary session, workspace or list projections, even after close", async () => {
  const targets = createActiveChatTargetRegistry();
  const sender = Object.assign(new EventEmitter(), {id:91, mainFrame:{} as WebFrameMain, isDestroyed:()=>false}) as unknown as WebContents;
  const pageKey = "page-with-real-active-target";
  const caller = {sender,senderFrame:sender.mainFrame};
  targets.setActive({sender,sessionId:"parent",mode:"code",rendererTargetId:pageKey});
  const document = new AbortController(), profile = new AbortController(), account = {};
  const owner = createSideChatOwner({
    targets, getChatWindow:()=>({isDestroyed:()=>false,webContents:sender}),
    getDocumentSignal:()=>document.signal,
    readParent: id=>id==="parent"?{id,mode:"code",scope:account,selectionRevision:1,modelProfileId:"profile"}:null,
    acquireModelLease:()=>({signal:profile.signal,release:()=>{}}),
    createTemporary: modelProfileId=>({id:"known-private-side-test",mode:"chat",temporary:true,modelProfileId}),
    onRevoked:()=>{}, onParentAuthorityChanged:()=>()=>{},
  });
  const lease=owner.open(caller,"parent",pageKey);
  expect(isPrivateSideSession(lease.sessionId)).toBe(true);
  const ordinary={id:"parent",title:"ordinary",messages:[]}, privateBody={id:lease.sessionId,title:"SIDE_PRIVATE",messages:[{content:"SIDE_PRIVATE"}]};
  mockStore.getSession.mockImplementation(id=>id===lease.sessionId?privateBody:ordinary);
  mockStore.getSessionForWorkspaceAccess.mockImplementation(id=>id===lease.sessionId?privateBody:ordinary);
  mockStore.listSessions.mockReturnValue([ordinary,privateBody]);
  try {
    expect(readOrdinarySession(lease.sessionId)).toBeNull();
    expect(readOrdinaryWorkspaceSession(lease.sessionId)).toBeNull();
    expect(readOrdinarySession(` \t${lease.sessionId}\r\n `)).toBeNull();
    expect(readOrdinaryWorkspaceSession(` \t${lease.sessionId}\r\n `)).toBeNull();
    expect(mockStore.getSession).not.toHaveBeenCalled(); expect(mockStore.getSessionForWorkspaceAccess).not.toHaveBeenCalled();
    expect(listOrdinarySessions()).toEqual([ordinary]);
    expect(readOrdinarySession("parent")).toBe(ordinary); expect(readOrdinaryWorkspaceSession("parent")).toBe(ordinary);
    expect(readOrdinarySession(" parent ")).toBe(ordinary); expect(readOrdinaryWorkspaceSession(" parent ")).toBe(ordinary);
    await owner.close(caller,lease.key,pageKey);
    expect(isPrivateSideSession(lease.sessionId)).toBe(true);
    expect(readOrdinarySession(lease.sessionId)).toBeNull(); expect(readOrdinaryWorkspaceSession(lease.sessionId)).toBeNull();
    expect(mockStore.getSession.mock.calls).toEqual([["parent"],[" parent "]]);
    expect(mockStore.getSessionForWorkspaceAccess.mock.calls).toEqual([["parent"],[" parent "]]);
  } finally { await owner.dispose(); }
});
