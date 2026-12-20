import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAdapterForConfig } from "../../model/providers";
import type { PreparedModelCallInput } from "../../model/providers/prepared-model-call";
import type { VendorConfig } from "../../model/providers/types";
import { getCustomEndpointProvider } from "../../../shared/custom-endpoint-state";
import { createIndependentDesktopModel } from "./desktop-operator-model-port";

const dispatch = vi.hoisted(() => vi.fn<(input: PreparedModelCallInput) => Promise<{ text: string }>>());
vi.mock("../../model/providers/prepared-model-call", async actual => ({
  ...await actual<typeof import("../../model/providers/prepared-model-call")>(),
  dispatchPreparedModelCall: dispatch,
}));

const config: VendorConfig = {
  provider: getCustomEndpointProvider("local"), baseUrl: "http://127.0.0.1:32143/v1",
  explicitTransport: "openai", model: "isolated-fixture-vision", apiKey: "",
};
function testOperator(overrides: Partial<Parameters<typeof createIndependentDesktopModel>[0]> = {}) {
  const binding = new AbortController();
  const instance = createIndependentDesktopModel({
    objective: "在空白测试文档输入就绪，核对文字", contextWindowTokens: 96_000,
    config, signal: binding.signal, validateCurrent: () => binding.signal.throwIfAborted(), ...overrides,
  });
  const wire = {
    adapter: getAdapterForConfig(config), config, signal: binding.signal, timeoutMs: 1_000,
    request: { model: config.model, stream: true,
      messages: [{ role: "user" as const, content: "在空白测试文档输入就绪，核对文字" }] },
  };
  const frame = (id: string, png = Buffer.from("synthetic-frame-" + id)) =>
    ({ snapshotId: id, png, width: 800, height: 600, valid: () => !binding.signal.aborted });
  return { instance, wire, frame, binding };
}

beforeEach(() => {
  dispatch.mockReset();
  dispatch.mockImplementation(async input => {
    await input.guardSend!(() => Promise.resolve(new Response()), 0);
    return { text: "fixture" };
  });
});

describe("March 7 independent visual context", () => {
  it("serializes its own task and at most the three latest approved frames with no general observation", async () => {
    const { instance, wire, frame } = testOperator();
    await instance.model.call(wire);
    expect(dispatch.mock.calls[0]![0].prepared.request.inputTypes).not.toContain("image");
    for (const key of ["one", "two", "three", "four"]) expect(instance.receive(frame(key))).toBe(true);
    await instance.model.call(wire);
    const sent = dispatch.mock.calls[1]![0];
    expect(sent.allowRetries).toBe(false);
    expect(sent.prepared.request.inputTypes).toContain("image");
    const body = sent.prepared.serializedBody;
    expect((body.match(/data:image\/png;base64,/g) ?? [])).toHaveLength(3);
    expect(body).not.toContain(frame("one").png.toString("base64"));
    for (const key of ["two", "three", "four"]) expect(body).toContain(frame(key).png.toString("base64"));
    expect(Buffer.byteLength(body, "utf8") + 256 + 2_048).toBeLessThanOrEqual(65_536);
    expect(instance.action("three", { kind: "key", key: "enter" })).toBeUndefined();
    expect(instance.action("four", { kind: "type", text: "fixture" })).toEqual({ kind: "type", text: "fixture" });
    expect(instance.action("four", { kind: "key", key: "enter" })).toBeUndefined();
    instance.end(true);
    await instance.model.call(wire);
    expect(dispatch.mock.calls[2]![0].prepared.request.inputTypes).not.toContain("image");
    await instance.model.close();
  });

  it("uses only the approved newest preview for drag coordinates and never enlarges the 64K wire", async () => {
    const { instance, wire, frame } = testOperator({
      preview: () => [{ png: Buffer.alloc(256, 3), width: 400, height: 300 }],
    });
    expect(instance.receive(frame("large", Buffer.alloc(88_000, 2)))).toBe(true);
    await instance.model.call(wire);
    const body = dispatch.mock.calls[0]![0].prepared.serializedBody;
    expect(body).toContain("400×300");
    expect(Buffer.byteLength(body, "utf8") + 256 + 2_048).toBeLessThanOrEqual(65_536);
    expect(instance.action("large", { kind: "drag", x: 0, y: 0, toX: 399, toY: 299 }))
      .toEqual({ kind: "drag", x: 0, y: 0, toX: 799, toY: 599 });
    await instance.model.close();
  });

  it("sends nothing for a too-large view or a revoked grant, and never offers old coordinates", async () => {
    const { instance, wire, frame, binding } = testOperator({ contextWindowTokens: 8_192 });
    expect(instance.receive(frame("large", Buffer.alloc(9_000, 1)))).toBe(true);
    await expect(instance.model.call(wire)).rejects.toThrow("DESKTOP_OPERATOR_WINDOW_EXCEEDED");
    expect(dispatch).not.toHaveBeenCalled();
    expect(instance.action("large", { kind: "click", x: 5, y: 5 })).toBeUndefined();
    binding.abort();
    await expect(instance.model.call(wire)).rejects.toThrow();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("rechecks the image immediately before transport, with zero requests after a newer capture", async () => {
    const { instance, wire, frame } = testOperator();
    expect(instance.receive(frame("before"))).toBe(true);
    const send = vi.fn(async () => new Response());
    dispatch.mockImplementationOnce(async input => {
      expect(instance.receive(frame("after"))).toBe(true);
      await input.guardSend!(send, 0);
      return { text: "unexpected" };
    });
    await expect(instance.model.call(wire)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(instance.action("before", { kind: "key", key: "enter" })).toBeUndefined();
    await instance.model.close();
  });
});
