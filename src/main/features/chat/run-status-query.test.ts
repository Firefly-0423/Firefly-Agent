import { describe, expect, it, vi } from "vitest";
import { queryRunStatus } from "./run-status-query";
const status = { sessionId: "session", assistantTurnId: "assistant", runId: "run", seq: 1, phase: "running" } as const;
function fixture() {
  const sender = { id: 7, mainFrame: {}, isDestroyed: () => false };
  return { event: { sender, senderFrame: sender.mainFrame }, context: {
    window: { webContents: sender, isDestroyed: () => false }, target: { webContentsId: 7, sessionId: "session", mode: "chat" },
    getSession: vi.fn(() => ({ id: "session", mode: "chat" })), getStatus: vi.fn((_session: string, _assistant: string): typeof status | undefined => status),
  } };
}
const request = { sessionId: "session", candidates: [{ assistantTurnId: "assistant" }, { assistantTurnId: "missing" }] };
describe("trusted batch run status query", () => {
  it("returns ordered exact identities and unavailable for absent or mismatched mappings", () => {
    const f = fixture(); f.context.getStatus.mockImplementation((_s, id) => id === "assistant" ? status : undefined);
    expect(queryRunStatus(f.event as any, request, f.context as any)).toEqual([status, { assistantTurnId: "missing", phase: "unavailable" }]);
    expect(queryRunStatus(f.event as any, { sessionId: "session", candidates: [{ assistantTurnId: "assistant", runId: "wrong" }] }, f.context as any)).toEqual([{ assistantTurnId: "assistant", phase: "unavailable" }]);
  });
  it.each(["frame", "window", "target", "session", "destroyed"])("conceals all identities for invalid %s without reading run status", failure => {
    const f = fixture();
    if (failure === "frame") f.event.senderFrame = {};
    if (failure === "window") f.context.window.webContents = {} as any;
    if (failure === "target") f.context.target.sessionId = "other";
    if (failure === "session") f.context.getSession.mockReturnValue({ id: "session", mode: "work" });
    if (failure === "destroyed") f.event.sender.isDestroyed = () => true;
    expect(queryRunStatus(f.event as any, request, f.context as any)).toEqual(request.candidates.map(c => ({ ...c, phase: "unavailable" })));
    expect(f.context.getStatus).not.toHaveBeenCalled();
  });
  it("reads the session once and shares that immutable batch snapshot with every candidate", () => {
    const f = fixture();
    queryRunStatus(f.event as any, request, f.context as any);
    expect(f.context.getSession).toHaveBeenCalledExactlyOnceWith("session");
    const snapshot = f.context.getSession.mock.results[0].value;
    expect(f.context.getStatus.mock.calls).toEqual([["session", "assistant", snapshot], ["session", "missing", snapshot]]);
  });
  it("rejects malformed and oversized batches before accessing sessions", () => {
    const f = fixture();
    for (const invalid of [null, {}, { ...request, sessionId: "../escape" }, { ...request, candidates: Array(513).fill(request.candidates[0]) }]) expect(queryRunStatus(f.event as any, invalid, f.context as any)).toEqual([]);
    expect(f.context.getSession).not.toHaveBeenCalled();
  });
});

it("a known private side ID is unavailable to ordinary run-status even if supplied as active target", async () => {
  const f = fixture();
  const { EventEmitter } = await import("node:events");
  const { createActiveChatTargetRegistry } = await import("../../platform/interaction/active-chat-target");
  const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
  const sender = Object.assign(new EventEmitter(), f.event.sender);
  f.event.sender = sender;
  f.context.window.webContents = sender;
  const targets = createActiveChatTargetRegistry();
  targets.setActive({ sender: sender as never, sessionId: "parent", mode: "chat", rendererTargetId: "trusted" });
  const scope = {}, document = new AbortController();
  const owner = createSideChatOwner({
    getDocumentSignal: (_caller, key) => key === "test-page-key" ? document.signal : undefined,
    targets, getChatWindow: () => ({ webContents: sender as never, isDestroyed: () => false }),
    readParent: () => ({ id: "parent", mode: "chat", modelProfileId: "saved", scope, selectionRevision: 0 }),
    createTemporary: modelProfileId => ({ id: "private-side-status-fixture", mode: "chat", temporary: true, modelProfileId }),
    acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
    onRevoked() {}, onParentAuthorityChanged: () => () => {},
  });
  try {
    const side = owner.open(f.event as never, "parent", "test-page-key");
    f.context.target.sessionId = side.sessionId;
    f.context.getSession.mockReturnValue({ id: side.sessionId, mode: "chat" });
    f.context.getStatus.mockReturnValue({ ...status, sessionId: side.sessionId } as typeof status);
    expect(queryRunStatus(f.event as never, { ...request, sessionId: side.sessionId }, f.context as never)).toEqual(
      request.candidates.map(c => ({ assistantTurnId: c.assistantTurnId, phase: "unavailable" })),
    );
    expect(f.context.getSession).not.toHaveBeenCalled();
    expect(f.context.getStatus).not.toHaveBeenCalled();
  } finally { owner.dispose(); targets.dispose(); }
});

it("projects a recovered finished message without changing the original saved history", () => {
  const f=fixture();
  const stored={id:"assistant",role:"model",content:"Visible answer",at:1,reasoning:"PRIVATE_RECOVERY_FIXTURE",reasoningBlocks:[{id:"t",content:"PRIVATE_RECOVERY_BLOCK",afterToolCount:0}],runActivity:{startedAt:1,reasoningMs:3,completedAt:5}};
  f.context.getStatus.mockReturnValue({...status,phase:"finished",message:stored} as any);
  const [result]=queryRunStatus(f.event as any,request,f.context as any);
  expect(result).toMatchObject({...status,phase:"finished",message:{content:"Visible answer",runActivity:stored.runActivity}});
  expect(JSON.stringify(result)).not.toContain("PRIVATE_RECOVERY");
  expect(stored.reasoning).toBe("PRIVATE_RECOVERY_FIXTURE");
  expect(stored.reasoningBlocks[0].content).toBe("PRIVATE_RECOVERY_BLOCK");
});
