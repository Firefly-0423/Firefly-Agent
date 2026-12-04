import { describe, expect, it } from "vitest";
import { HelperFrameDecoder, ProtocolError, classifyOutcome, parseHelperFrame, type OutcomeEvidence } from "./protocol";

const v = 2;
const frame = (patch: Record<string, unknown>) => JSON.stringify({ v, executionId: "e1", ...patch });
const protocolCode = (run: () => unknown) => { try { run(); } catch (error) { return (error as ProtocolError).code; } return "no-error"; };

describe("helper frame parsing", () => {
  it.each([
    { name: "started", line: frame({ type: "started", identity: { pid: 7, startTime: "t0" }, denialCoverage: "trusted" }), type: "started" },
    { name: "output", line: frame({ type: "output", stream: "stderr", seq: 0, dataBase64: "eA==" }), type: "output" },
    { name: "output with empty data", line: frame({ type: "output", stream: "stdout", seq: 1, dataBase64: "" }), type: "output" },
    { name: "output-truncated for stdout", line: frame({ type: "output-truncated", stream: "stdout" }), type: "output-truncated" },
    { name: "output-truncated for stderr", line: frame({ type: "output-truncated", stream: "stderr" }), type: "output-truncated" },
    { name: "denial", line: frame({ type: "denial", category: "network" }), type: "denial" },
    { name: "exit with signal", line: frame({ type: "exit", code: null, signal: "SIGTERM" }), type: "exit" },
    { name: "cleanup", line: frame({ type: "cleanup", verified: true }), type: "cleanup" },
    { name: "error", line: frame({ type: "error", code: "launch-failed", phase: "launch", launched: false, message: "m" }), type: "error" },
  ])("accepts a valid $name frame", ({ line, type }) => {
    expect(parseHelperFrame(line).type).toBe(type);
  });

  it.each([
    { name: "not JSON", line: "{nope", code: "frame-malformed" },
    { name: "JSON array", line: "[]", code: "frame-malformed" },
    { name: "wrong protocol version", line: JSON.stringify({ v: 99, executionId: "e1", type: "cleanup", verified: true }), code: "protocol-version-unsupported" },
    { name: "missing version", line: JSON.stringify({ executionId: "e1", type: "cleanup", verified: true }), code: "protocol-version-unsupported" },
    { name: "unknown type", line: frame({ type: "shell" }), code: "frame-type-unknown" },
    { name: "missing execution id", line: JSON.stringify({ v, type: "cleanup", verified: true }), code: "frame-invalid" },
    { name: "non-boolean verified", line: frame({ type: "cleanup", verified: "yes" }), code: "frame-invalid" },
    { name: "negative output seq", line: frame({ type: "output", stream: "stdout", seq: -1, dataBase64: "" }), code: "frame-invalid" },
    { name: "output-truncated without a stream", line: frame({ type: "output-truncated" }), code: "frame-invalid" },
    { name: "output-truncated with an unknown stream", line: frame({ type: "output-truncated", stream: "stdin" }), code: "frame-invalid" },
    { name: "unknown stream", line: frame({ type: "output", stream: "stdin", seq: 0, dataBase64: "" }), code: "frame-invalid" },
    { name: "output with the legacy text data field", line: frame({ type: "output", stream: "stdout", seq: 0, data: "x" }), code: "frame-invalid" },
    { name: "output with non-string dataBase64", line: frame({ type: "output", stream: "stdout", seq: 0, dataBase64: 7 }), code: "frame-invalid" },
    { name: "output with unpadded base64", line: frame({ type: "output", stream: "stdout", seq: 0, dataBase64: "eA" }), code: "frame-invalid" },
    { name: "output with non-alphabet base64", line: frame({ type: "output", stream: "stdout", seq: 0, dataBase64: "e!==" }), code: "frame-invalid" },
    { name: "output with whitespace inside base64", line: frame({ type: "output", stream: "stdout", seq: 0, dataBase64: "eA==\n" }), code: "frame-invalid" },
    { name: "denial with free-text category", line: frame({ type: "denial", category: "access denied" }), code: "frame-invalid" },
    { name: "error code outside the stable table", line: frame({ type: "error", code: "oops", phase: "setup", launched: false, message: "" }), code: "frame-invalid" },
    { name: "non-positive pid", line: frame({ type: "started", identity: { pid: 0, startTime: "t" }, denialCoverage: "trusted" }), code: "frame-invalid" },
    { name: "fractional exit code", line: frame({ type: "exit", code: 1.5, signal: null }), code: "frame-invalid" },
  ])("rejects $name with $code", ({ line, code }) => {
    expect(protocolCode(() => parseHelperFrame(line))).toBe(code);
  });
});

describe("frame decoder", () => {
  const cleanup = `${frame({ type: "cleanup", verified: true })}\n`;

  it("reassembles frames split across chunks and returns them in order", () => {
    const decoder = new HelperFrameDecoder();
    const joined = cleanup + cleanup;
    expect(decoder.push(joined.slice(0, 10))).toEqual([]);
    expect(decoder.hasPartialFrame).toBe(true);
    const frames = decoder.push(joined.slice(10));
    expect(frames.map((entry) => entry.type)).toEqual(["cleanup", "cleanup"]);
    expect(decoder.hasPartialFrame).toBe(false);
  });

  it("decodes the raw bytes of an output frame without altering non-UTF-8 content", () => {
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xff, 0x00]);
    const parsed = parseHelperFrame(frame({ type: "output", stream: "stdout", seq: 0, dataBase64: gbk.toString("base64") }));
    expect(parsed).toMatchObject({ type: "output", data: gbk });
  });

  it("decodes a multi-byte character split across byte chunks", () => {
    const decoder = new HelperFrameDecoder();
    const bytes = Buffer.from(`${frame({ type: "error", code: "internal", phase: "runtime", launched: true, message: "你好" })}\n`);
    const cut = bytes.indexOf(Buffer.from("你")) + 1;
    expect(decoder.push(bytes.subarray(0, cut))).toEqual([]);
    expect(decoder.push(bytes.subarray(cut))).toEqual([expect.objectContaining({ type: "error", message: "你好" })]);
  });

  it("rejects an unterminated frame that grows past the bound", () => {
    const decoder = new HelperFrameDecoder(32);
    expect(protocolCode(() => decoder.push("x".repeat(33)))).toBe("frame-too-large");
  });

  it("rejects a complete line that exceeds the bound", () => {
    const decoder = new HelperFrameDecoder(32);
    expect(protocolCode(() => decoder.push(`${"x".repeat(40)}\n`))).toBe("frame-too-large");
  });

  it("rejects an empty line as malformed", () => {
    expect(protocolCode(() => new HelperFrameDecoder().push("\n"))).toBe("frame-malformed");
  });
});

describe("outcome classification", () => {
  const exited: OutcomeEvidence = {
    requestSent: true, started: true, exit: { code: 0, signal: null }, cleanupVerified: true,
    denialCoverage: "trusted", stopReason: "exited",
  };
  it.each([
    { name: "zero exit with verified cleanup is completed", evidence: exited, expected: { kind: "completed", effect: "applied" } },
    { name: "nonzero exit is a command failure", evidence: { ...exited, exit: { code: 2, signal: null } }, expected: { kind: "command-failure", effect: "applied", exitCode: 2 } },
    { name: "timeout stop is a command failure with the stop reason", evidence: { ...exited, exit: { code: null, signal: "SIGKILL" }, stopReason: "timeout" as const }, expected: { kind: "command-failure", stopReason: "timeout" } },
    { name: "a trusted denial wins over a zero exit", evidence: { ...exited, denialCategory: "filesystem" as const }, expected: { kind: "policy-denial", effect: "applied", denialCategory: "filesystem" } },
    { name: "a trusted pre-launch refusal is a denial with no effect", evidence: { requestSent: true, started: false, denialCategory: "network" as const, denialCoverage: "trusted" as const, stopReason: "exited" as const, helperError: { code: "invalid-request" as const, phase: "setup" as const, launched: false } }, expected: { kind: "policy-denial", effect: "not_applied" } },
    { name: "a pre-launch helper error is an infrastructure failure with no effect", evidence: { requestSent: true, started: false, denialCoverage: "unavailable" as const, stopReason: "exited" as const, helperError: { code: "backend-unavailable" as const, phase: "setup" as const, launched: false } }, expected: { kind: "infrastructure-failure", effect: "not_applied", code: "backend-unavailable", phase: "setup" } },
    { name: "a post-launch helper error leaves the effect unknown", evidence: { ...exited, cleanupVerified: undefined, helperError: { code: "cleanup-failed" as const, phase: "cleanup" as const, launched: true } }, expected: { kind: "infrastructure-failure", effect: "unknown", cleanup: "unverified" } },
    { name: "unverified cleanup is unknown even after exit 0", evidence: { ...exited, cleanupVerified: false }, expected: { kind: "unknown", effect: "unknown", cleanup: "unverified", code: "terminal-evidence-incomplete" } },
    { name: "missing exit is unknown", evidence: { ...exited, exit: undefined, cleanupVerified: undefined }, expected: { kind: "unknown", code: "terminal-evidence-incomplete" } },
    { name: "a host-side failure (helper EOF) is unknown", evidence: { ...exited, exit: undefined, cleanupVerified: undefined, hostFailure: "helper-eof" }, expected: { kind: "unknown", effect: "unknown", code: "helper-eof" } },
  ])("$name", ({ evidence, expected }) => {
    expect(classifyOutcome(evidence)).toMatchObject(expected);
  });
});
