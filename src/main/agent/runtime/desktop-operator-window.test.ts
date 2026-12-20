import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../model/providers/types";
import { createDesktopOperatorWindow, DESKTOP_OPERATOR_MAX_WINDOW } from "./desktop-operator-window";
const request = (messages: readonly ChatMessage[], maxOutputTokens: number) => JSON.stringify({ messages, max_output_tokens: maxOutputTokens });
function accepted(open = true, contextWindow = 128_000, output = 2_048) {
  let authorized = open;
  const controller = new AbortController();
  const lane = createDesktopOperatorWindow({
    objective: "Check the displayed totals in the isolated document window", doneWhen: "Report the two labels and total",
    modelContextWindow: contextWindow, maxOutputTokens: output, signal: controller.signal, stillAuthorized: () => authorized,
  });
  const photo = (mark: number, valid: () => boolean = () => true, bytes = 16) => {
    const png = Buffer.alloc(bytes, mark);
    const present = lane.observe({ snapshotId: "fixture-" + mark, png, valid });
    return { present, expected: png.toString("base64"), png };
  };
  return { lane, photo, cancel: () => controller.abort(), revoke: () => { authorized = false; } };
}
describe("Desktop Operator private request window", () => {
  it("does not admit any observation or serialize a request before the current user approval", () => {
    const { lane, photo } = accepted(false);
    expect(photo(18).present).toBe(false);
    const serialize = vi.fn(request);
    expect(() => lane.prepare(serialize)).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    expect(serialize).not.toHaveBeenCalled();
  });
  it("keeps the original pixels of only the latest three still-valid frames in a minimal private request", () => {
    const { lane, photo } = accepted();
    const a = photo(18), b = photo(43), c = photo(88), d = photo(121);
    expect([a,b,c,d].every(p => p.present)).toBe(true);
    b.png.fill(99);
    const prepared = lane.prepare(request);
    expect(prepared).toMatchObject({ effectiveWindow: DESKTOP_OPERATOR_MAX_WINDOW, frameCount: 3, latestSnapshotId: "fixture-121" });
    const body = JSON.parse(prepared.body);
    expect(body.messages).toHaveLength(2);
    expect(body.messages.map((row: ChatMessage) => row.role)).toEqual(["system","user"]);
    expect(prepared.body).toContain("displayed totals in the isolated document window");
    expect(prepared.body).not.toContain(a.expected);
    for (const item of [b,c,d]) expect(prepared.body).toContain(item.expected);
    expect(prepared.body).not.toMatch(/fileTargets|chat_history|cachedContent|tool_calls|parentHistory/);
  });
  it("uses the smaller known model window, counts the actual serialized body with output, and keeps only the latest original when more frames overflow", () => {
    const one = accepted(true, 128_000, 128);
    one.photo(59, undefined, 510);
    const exactWindow = one.lane.prepare(request).conservativeTokens;
    const { lane, photo } = accepted(true, exactWindow, 128);
    photo(37, undefined, 510);
    const b = photo(59, undefined, 510);
    const result = lane.prepare(request);
    expect(result.effectiveWindow).toBe(exactWindow);
    expect(result.frameCount).toBe(1);
    expect(result.body).toContain(b.expected);
    expect(result.conservativeTokens).toBe(Buffer.byteLength(result.body, "utf8") + 256 + 128);
    expect(result.conservativeTokens).toBe(exactWindow);
  });
  it("stops if the newest raw frame plus output cannot fit, without relaying through the parent", () => {
    const { lane, photo } = accepted(true, 1_000, 128);
    photo(41, undefined, 4_096);
    expect(() => lane.prepare(request)).toThrow("DESKTOP_OPERATOR_WINDOW_EXCEEDED");
  });
  it("will not substitute an older observation if the latest expires before preparing or sending", () => {
    let current = true;
    const { lane, photo } = accepted();
    photo(23); photo(45, () => current);
    const prepared = lane.prepare(request);
    current = false;
    expect(() => prepared.assertCurrent()).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    expect(() => lane.prepare(request)).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
  });
  it("invalidates already prepared work on revocation, a replacement frame, or cancellation", () => {
    const { lane, photo, cancel, revoke } = accepted();
    photo(23); const oldEvidence = lane.prepare(request); photo(24);
    expect(() => oldEvidence.assertCurrent()).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    const newEvidence = lane.prepare(request);
    revoke(); expect(() => newEvidence.assertCurrent()).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    cancel(); expect(photo(25).present).toBe(false);
    expect(() => lane.prepare(request)).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
  });
  it("cannot reuse a prepared envelope or borrow a frame when authority changes during real serialization", () => {
    const { lane, photo } = accepted();
    let serialized = 0;
    photo(18);
    expect(() => lane.prepare((messages, output) => {
      if (!serialized++) photo(28);
      return request(messages, output);
    })).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    expect(lane.prepare(request).latestSnapshotId).toBe("fixture-28");
  });
  it.each([NaN, -1, Infinity, 0, 128])("fails closed for unknown or unsupported model capacity %s", context => {
    expect(() => accepted(true, context)).toThrow("DESKTOP_OPERATOR_WINDOW_UNAVAILABLE");
  });

  it("never serializes a second crop if the approval is revoked during an over-budget first serialization", () => {
    const { lane, photo, revoke } = accepted();
    photo(18);photo(21);photo(23);
    const serialize = vi.fn(() => { revoke(); return "x".repeat(DESKTOP_OPERATOR_MAX_WINDOW + 1); });
    expect(() => lane.prepare(serialize)).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    expect(serialize).toHaveBeenCalledTimes(1);
  });
  it("never retries a smaller request from old frames when a newer observation arrives during serialization", () => {
    const { lane, photo } = accepted();
    let previousFrameCurrent = true;
    photo(18);photo(21, () => previousFrameCurrent);
    const serialize = vi.fn(() => {
      photo(24); previousFrameCurrent = false;
      return "x".repeat(DESKTOP_OPERATOR_MAX_WINDOW + 1);
    });
    expect(() => lane.prepare(serialize)).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(lane.prepare(request).latestSnapshotId).toBe("fixture-24");
  });

});
