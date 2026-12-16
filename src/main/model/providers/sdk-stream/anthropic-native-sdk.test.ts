import { afterEach, expect, it, vi } from "vitest";
import { getAdapterForConfig } from "../index";
import { dispatchPreparedModelCall, prepareModelCall } from "../prepared-model-call";
import type { VendorConfig } from "../types";

afterEach(() => vi.unstubAllGlobals());

it("replays streamed compaction in the real Anthropic beta SDK with opaque content hidden and host-proxy bytes checked", async () => {
  const config: VendorConfig = { provider: "Claude（Anthropic）", model: "claude-sonnet-4-6",
    baseUrl: "https://api.anthropic.com/v1", apiKey: "synthetic-only",
    anthropicNative: { contextEdit: "compact", cacheSystemTtl: "1h" } };
  const adapter = getAdapterForConfig(config);
  const messages = [{ role: "user" as const, content: "fixture input" }];
  const prepare = () => prepareModelCall(adapter, { model: config.model, messages, stream: true }, config,
    { providerId: adapter.id, model: config.model, transport: adapter.transport, framingVersion: "fixture" });
  const prepared = prepare();
  const trace = [
    { type: "message_start", message: { type: "message", id: "msg-fixture", role: "assistant", model: config.model, content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "compaction", content: null } },
    { type: "content_block_delta", index: 0, delta: { type: "compaction_delta", content: "opaque-fixture-compressed" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "done" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ];
  const onDelta = vi.fn();
  const send = vi.fn(async (outgoing: Request) => {
    expect(outgoing.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(outgoing.headers.get("anthropic-beta")).toBe("compact-2026-01-12");
    expect(outgoing.headers.get("x-api-key")).toBe("synthetic-only");
    expect(await outgoing.text()).toBe(prepared.serializedBody);
    return new Response(trace.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", send);
  const response = await dispatchPreparedModelCall({ prepared, config, onDelta, timeoutMs: 3000 });
  expect(response.text).toBe("done");
  expect(JSON.stringify(onDelta.mock.calls)).not.toContain("opaque-fixture-compressed");
  expect(response.assistantMessage.rawAssistant).toEqual([
    { type: "compaction", content: "opaque-fixture-compressed" }, { type: "text", text: "done" },
  ]);
  expect(send).toHaveBeenCalledTimes(1);
});
