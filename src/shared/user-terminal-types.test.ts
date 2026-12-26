import { describe, expect, it } from "vitest";
import {
  parseTerminalOpen,
  parseTerminalWrite,
  parseTerminalResize,
  parseTerminalRead,
  parseTerminalClose,
  parseTerminalListJobs,
  parseTerminalStopJob,
  TERMINAL_LIMITS,
} from "./user-terminal-types";

const id = "feaf27f1-57cf-4ca8-a281-b4b477b7d34a";
const token = "a0a787f6-db1e-4d2e-872b-923a450aad49";
const sessionId = "1f887fed-1f1e-4ca3-8b67-51b013e4ab95";

describe("user terminal request boundary", () => {
  it("permits only the initial session and bounded viewport; never trusts cwd or permission", () => {
    const args = { sessionId, cols: 80, rows: 24 };
    expect(parseTerminalOpen(args)).toEqual(args);
    for (const extra of ["cwd", "root", "env", "shell", "permission", "bindingId", "command"]) {
      expect(parseTerminalOpen({ ...args, [extra]: "caller-controlled" })).toBeNull();
    }
    for (const invalid of [
      { ...args, sessionId: "" }, { ...args, sessionId: "a".repeat(257) },
      { ...args, sessionId: "a\n" }, { ...args, cols: 301 },
      { ...args, cols: 1 }, { ...args, cols: 80.5 }, { ...args, rows: Infinity },
      { ...args, rows: 201 }, { ...args, rows: 1 }, { ...args, rows: "24" },
      null, [args], { cols: 80, rows: 24 },
    ]) expect(parseTerminalOpen(invalid)).toBeNull();
  });

  it("rejects inherited properties, accessors, symbols and surprising shapes without invoking getters", () => {
    let getterCalled = false;
    const object = Object.defineProperty({ sessionId, cols: 80 }, "rows", {
      enumerable: true, get() { getterCalled = true; return 24; },
    });
    expect(parseTerminalOpen(object)).toBeNull();
    expect(getterCalled).toBe(false);
    expect(parseTerminalOpen(Object.create({ sessionId, cols: 80, rows: 24 }))).toBeNull();
    expect(parseTerminalOpen({ sessionId, cols: 80, rows: 24, [Symbol()]: true })).toBeNull();
    expect(parseTerminalOpen(new Proxy({}, { ownKeys() { throw new Error("opaque"); } }))).toBeNull();
  });

  it("accepts exact canonical terminal bytes, not a text command or unbounded/noncanonical encoding", () => {
    const accepted = Buffer.alloc(TERMINAL_LIMITS.writeBytes, 0x61).toString("base64");
    expect(parseTerminalWrite({ terminalId: id, dataBase64: accepted })).toEqual({ terminalId: id, dataBase64: accepted });
    expect(parseTerminalWrite({ terminalId: id, dataBase64: "Aw==" })).toEqual({ terminalId: id, dataBase64: "Aw==" });
    for (const dataBase64 of [
      "", "a", "A===", "AB==", "AAF=", "AA\r\n==", "abcd-", "你好", Buffer.alloc(TERMINAL_LIMITS.writeBytes + 1).toString("base64"),
    ]) expect(parseTerminalWrite({ terminalId: id, dataBase64 })).toBeNull();
    expect(parseTerminalWrite({ terminalId: id, data: "Get-Date" })).toBeNull();
    expect(parseTerminalWrite({ terminalId: "someone-elses", dataBase64: "YQ==" })).toBeNull();
    expect(parseTerminalWrite({ terminalId: id, dataBase64: "YQ==", command: "run" })).toBeNull();
  });

  it("requires bounded integer dimensions and safe monotonically-addressable cursor fields", () => {
    expect(parseTerminalResize({ terminalId: id, cols: 300, rows: 200 })).toEqual({ terminalId: id, cols: 300, rows: 200 });
    expect(parseTerminalResize({ terminalId: id, cols: 0, rows: 2 })).toBeNull();
    expect(parseTerminalResize({ terminalId: id, cols: 300, rows: 201 })).toBeNull();
    expect(parseTerminalRead({ terminalId: id, afterSeq: 0 })).toEqual({ terminalId: id, afterSeq: 0 });
    for (const afterSeq of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "0"]) {
      expect(parseTerminalRead({ terminalId: id, afterSeq })).toBeNull();
    }
    expect(parseTerminalRead({ terminalId: id, afterSeq: 0, limit: 9_000_000 })).toBeNull();
  });

  it("requires an opaque host token for optional display-clear acknowledgement; never takes a PID or raw job ID", () => {
    expect(parseTerminalClose({ terminalId: id })).toEqual({ terminalId: id });
    expect(parseTerminalClose({ terminalId: id, displayClearedToken: token })).toEqual({ terminalId: id, displayClearedToken: token });
    expect(parseTerminalClose({ terminalId: id, displayClearedToken: "true" })).toBeNull();
    expect(parseTerminalClose({ terminalId: id, displayClearedToken: token, settled: true })).toBeNull();
    expect(parseTerminalListJobs({ sessionId })).toEqual({ sessionId });
    expect(parseTerminalListJobs({ sessionId, workspaceRoot: "D:\\outside" })).toBeNull();
    expect(parseTerminalStopJob({ sessionId, jobToken: token })).toEqual({ sessionId, jobToken: token });
    expect(parseTerminalStopJob({ sessionId, jobId: "job", pid: 42 })).toBeNull();
  });
});

it("strictly validates the optional open correlation and cancellation-only union", () => {
  const opening = {sessionId,cols:80,rows:24,openRequestToken:token};
  expect(parseTerminalOpen(opening)).toEqual(opening);
  expect(parseTerminalOpen({...opening,openRequestToken:"not-uuid"})).toBeNull();
  expect(parseTerminalClose({openRequestToken:token})).toEqual({openRequestToken:token});
  expect(parseTerminalClose({openRequestToken:token,terminalId:id})).toBeNull();
  expect(parseTerminalClose({openRequestToken:token,displayClearedToken:id})).toBeNull();
  expect(parseTerminalClose({openRequestToken:token,permission:"full"})).toBeNull();
});
