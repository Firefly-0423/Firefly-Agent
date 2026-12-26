import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { findIpcChannelUses } from "../../app/ipc-contract-scanner.test-support";
import type { IpcMainInvokeEvent } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import type { TerminalOwner, TerminalRequester } from "../../platform/user-terminal/terminal-owner";
import type { TerminalJobsOwner } from "./user-terminal-jobs";
import { registerUserTerminalIpc } from "./user-terminal-ipc";

const id = "12345678-1234-4abc-8abc-123456789012";
const sessionId = "fixture-session";
const allowed = { sender: {}, senderFrame: {} } as IpcMainInvokeEvent;
const wrong = { sender: {}, senderFrame: {} } as IpcMainInvokeEvent;
const requester: TerminalRequester = { document: {} };
const key = "host-preload-key";
function fixture() {
  const calls = new Map<string, (...args: unknown[]) => unknown>();
  const scope = { handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
    expect(calls.has(channel)).toBe(false);
    calls.set(channel, listener);
  } };
  const output = Object.freeze({ ok: true, value: undefined });
  const owner = {
    open: vi.fn(async () => output), write: vi.fn(() => output), read: vi.fn(() => output),
    resize: vi.fn(() => output), close: vi.fn(() => output), dispose: vi.fn(),
  };
  const jobs = { list: vi.fn(() => output), stop: vi.fn(() => output), dispose: vi.fn() };
  const captureRequester = vi.fn((e: unknown, k: unknown) => e === allowed && k === key ? requester : null);
  const captureTerminalRequester=vi.fn((e:unknown,k:unknown)=>e===allowed&&k===key?requester:null);
  registerUserTerminalIpc(scope, { captureRequester,captureTerminalRequester, owner: owner as unknown as TerminalOwner, jobs: jobs as unknown as TerminalJobsOwner });
  const invoke = (channel: string, payload: unknown, event: unknown = allowed, pageTargetKey: unknown = key) =>
    calls.get(channel)!(event, pageTargetKey, payload);
  return { calls, owner, jobs, captureRequester,captureTerminalRequester, output, invoke };
}
describe("Main-only user terminal IPC", () => {
  it("exposes all seven exact registrations to the existing production IPC wiring scanner", () => {
    const file="src/main/features/sessions/user-terminal-ipc.ts";
    const source=readFileSync(new URL("./user-terminal-ipc.ts",import.meta.url),"utf8");
    expect(findIpcChannelUses(file,source).filter(use=>use.kind==="handle").map(use=>use.channel).sort()).toEqual([
      "USER_TERMINAL_CLOSE","USER_TERMINAL_LIST_JOBS","USER_TERMINAL_OPEN","USER_TERMINAL_READ",
      "USER_TERMINAL_RESIZE","USER_TERMINAL_STOP_JOB","USER_TERMINAL_WRITE",
    ]);
  });
  it("registers the seven distinct narrow ports, never an inbound changed/raw-process channel", () => {
    const f = fixture();
    expect([...f.calls.keys()].sort()).toEqual([
      IPC.USER_TERMINAL_OPEN, IPC.USER_TERMINAL_WRITE, IPC.USER_TERMINAL_RESIZE,
      IPC.USER_TERMINAL_READ, IPC.USER_TERMINAL_CLOSE, IPC.USER_TERMINAL_LIST_JOBS,
      IPC.USER_TERMINAL_STOP_JOB,
    ].sort());
    expect(f.calls.has(IPC.USER_TERMINAL_CHANGED)).toBe(false);
  });
  it("delegates only exact DTO plus Main-minted requester, with sync final read/close/jobs", async () => {
    const f = fixture();
    const open = {sessionId, cols: 80, rows: 24};
    expect(await f.invoke(IPC.USER_TERMINAL_OPEN, open)).toBe(f.output);
    expect(f.owner.open).toHaveBeenCalledWith(requester, open);
    for (const [channel, payload, handler] of [
      [IPC.USER_TERMINAL_WRITE, {terminalId:id,dataBase64:"YQ=="}, f.owner.write],
      [IPC.USER_TERMINAL_READ, {terminalId:id,afterSeq:0}, f.owner.read],
      [IPC.USER_TERMINAL_RESIZE, {terminalId:id,cols:80,rows:24}, f.owner.resize],
      [IPC.USER_TERMINAL_CLOSE, {terminalId:id,displayClearedToken:id}, f.owner.close],
      [IPC.USER_TERMINAL_LIST_JOBS, {sessionId}, f.jobs.list],
      [IPC.USER_TERMINAL_STOP_JOB, {sessionId,jobToken:id}, f.jobs.stop],
    ] as const) {
      expect(f.invoke(channel,payload)).toBe(f.output);
      expect(handler).toHaveBeenCalledWith(requester,payload);
    }
  });
  it("rejects stale page key, wrong frame, malformed or extra authority fields", async () => {
    const f=fixture();
    const payload={sessionId,cols:80,rows:24};
    expect(await f.invoke(IPC.USER_TERMINAL_OPEN,payload,wrong)).toEqual({ok:false,code:"unauthorized"});
    expect(await f.invoke(IPC.USER_TERMINAL_OPEN,payload,allowed,"stale")).toEqual({ok:false,code:"unauthorized"});
    expect(await f.invoke(IPC.USER_TERMINAL_OPEN,{...payload,cwd:"fake"})).toEqual({ok:false,code:"invalid_request"});
    expect(f.invoke(IPC.USER_TERMINAL_READ,{terminalId:id,afterSeq:0,owner:requester})).toEqual({ok:false,code:"invalid_request"});
    expect(f.invoke(IPC.USER_TERMINAL_STOP_JOB,{sessionId,jobToken:id,rawId:"fake"})).toEqual({ok:false,code:"invalid_request"});
    expect(f.owner.open).not.toHaveBeenCalled();
    expect(f.owner.read).not.toHaveBeenCalled();
    expect(f.jobs.stop).not.toHaveBeenCalled();
  });
  it("does not report synchronous or rejected async internal error details", async () => {
    const f=fixture();
    f.captureTerminalRequester.mockImplementationOnce(()=>{throw Error("private path");});
    expect(f.invoke(IPC.USER_TERMINAL_READ,{terminalId:id,afterSeq:0})).toEqual({ok:false,code:"unauthorized"});
    f.owner.open.mockRejectedValueOnce(Error("private path"));
    expect(await f.invoke(IPC.USER_TERMINAL_OPEN,{sessionId,cols:80,rows:24})).toEqual({ok:false,code:"unavailable"});
    f.owner.read.mockImplementationOnce(()=>{throw Error("private bytes");});
    expect(f.invoke(IPC.USER_TERMINAL_READ,{terminalId:id,afterSeq:0})).toEqual({ok:false,code:"unavailable"});
  });
});

it("uses terminal-only requester for five PTY channels, old requester only for both existing job channels",async()=>{
  const f=fixture();
  f.captureTerminalRequester.mockReturnValue(null);
  for(const [channel,payload,handler] of [
    [IPC.USER_TERMINAL_OPEN,{sessionId,cols:80,rows:24},f.owner.open],
    [IPC.USER_TERMINAL_WRITE,{terminalId:id,dataBase64:"YQ=="},f.owner.write],
    [IPC.USER_TERMINAL_RESIZE,{terminalId:id,cols:80,rows:24},f.owner.resize],
    [IPC.USER_TERMINAL_READ,{terminalId:id,afterSeq:0},f.owner.read],
    [IPC.USER_TERMINAL_CLOSE,{terminalId:id},f.owner.close],
  ] as const) {
    expect(await f.invoke(channel,payload)).toEqual({ok:false,code:"unauthorized"});
    expect(handler).not.toHaveBeenCalled();
  }
  expect(f.captureTerminalRequester).toHaveBeenCalledTimes(5);
  expect(f.captureRequester).not.toHaveBeenCalled();
  expect(f.invoke(IPC.USER_TERMINAL_LIST_JOBS,{sessionId})).toBe(f.output);
  expect(f.invoke(IPC.USER_TERMINAL_STOP_JOB,{sessionId,jobToken:id})).toBe(f.output);
  expect(f.captureRequester).toHaveBeenCalledTimes(2);
  expect(f.captureTerminalRequester).toHaveBeenCalledTimes(5);
});
