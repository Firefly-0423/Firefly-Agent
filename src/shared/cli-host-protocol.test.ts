import { describe, expect, it } from "vitest";
import {
  CLI_HOST_PROTOCOL_VERSION,
  createCliHostErrorResponse,
  createCliHostEvent,
  createCliHostOkResponse,
  encodeCliHostFrame,
  parseCliHostRequestLine,
} from "./cli-host-protocol";

describe("cli-host stdio JSONL protocol", () => {
  it.each([
    {
      name: "host.hello",
      line: JSON.stringify({ kind: "request", id: "req-1", method: "host.hello", params: { clientName: "firefly-cli", clientVersion: "0.1.0" } }),
      method: "host.hello",
    },
    {
      name: "permission.set valid level",
      line: JSON.stringify({ kind: "request", id: "req-2", method: "permission.set", params: { level: "per-action" } }),
      method: "permission.set",
    },
    {
      name: "session.create",
      line: JSON.stringify({ kind: "request", id: "req-3", method: "session.create", params: { mode: "code", workspaceRoot: "D:\\proj" } }),
      method: "session.create",
    },
    {
      name: "run.start",
      line: JSON.stringify({ kind: "request", id: "req-4", method: "run.start", params: { sessionId: "sess-1", text: "你好流萤", reasoningEffort: "medium" } }),
      method: "run.start",
    },
    {
      name: "approval.resolve",
      line: JSON.stringify({ kind: "request", id: "req-5", method: "approval.resolve", params: { requestId: "approve-1-123", allowed: false } }),
      method: "approval.resolve",
    },
  ])("accepts valid $name frame", ({ line, method }) => {
    const parsed = parseCliHostRequestLine(line);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.request.method).toBe(method);
    }
  });

  it("rejects invalid JSON, prototype pollution keys, unknown methods, and non-boolean approval answers", () => {
    expect(parseCliHostRequestLine("{bad")).toMatchObject({ ok: false, error: { code: "CLI_HOST_PROTOCOL_INVALID" } });
    expect(parseCliHostRequestLine('{"kind":"request","id":"p1","method":"host.hello","params":{"__proto__":{"polluted":true}}}')).toMatchObject({
      ok: false,
      error: { code: "CLI_HOST_PROTOCOL_INVALID" },
    });
    expect(parseCliHostRequestLine(JSON.stringify({ kind: "request", id: "u1", method: "shell.exec", params: {} }))).toMatchObject({
      ok: false,
      id: "u1",
      error: { code: "CLI_HOST_PROTOCOL_INVALID" },
    });
    expect(parseCliHostRequestLine(JSON.stringify({ kind: "request", id: "a1", method: "approval.resolve", params: { requestId: "approve-1", allowed: "yes" } }))).toMatchObject({
      ok: false,
      id: "a1",
      error: { code: "CLI_HOST_PROTOCOL_INVALID" },
    });
    expect(parseCliHostRequestLine(JSON.stringify({ kind: "request", id: "l1", method: "permission.set", params: { level: "admin" } }))).toMatchObject({
      ok: false,
      id: "l1",
      error: { code: "CLI_HOST_PERMISSION_INVALID" },
    });
  });

  it("encodes outbound responses and events as single-line newline-terminated JSONL", () => {
    const ready = encodeCliHostFrame(createCliHostEvent("host.ready", {
      protocolVersion: CLI_HOST_PROTOCOL_VERSION,
      hostVersion: "1.2.2",
      profileKind: "test",
      accessLevel: "read-only",
      memoryMode: "f1-read-only-recall",
    }));
    expect(ready.endsWith("\n")).toBe(true);
    expect(ready.trimEnd().includes("\n")).toBe(false);
    expect(JSON.parse(ready)).toMatchObject({ kind: "event", event: "host.ready", payload: { accessLevel: "read-only" } });

    const ok = encodeCliHostFrame(createCliHostOkResponse("req-1", { level: "read-only" }));
    expect(JSON.parse(ok)).toEqual({ kind: "response", id: "req-1", ok: true, result: { level: "read-only" } });

    const err = encodeCliHostFrame(createCliHostErrorResponse("req-2", "CLI_HOST_PROFILE_BUSY", "桌面版正在占用同一数据目录"));
    expect(JSON.parse(err)).toEqual({
      kind: "response",
      id: "req-2",
      ok: false,
      error: { code: "CLI_HOST_PROFILE_BUSY", message: "桌面版正在占用同一数据目录" },
    });
  });
});
