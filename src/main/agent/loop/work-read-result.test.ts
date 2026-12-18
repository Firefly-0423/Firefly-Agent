import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileToolOutputStore } from "./tool-output/file-tool-output-store";
import { estimateMessageTokens } from "./context-manager";
import { executeReadToolResult } from "./tool-output/read-tool-result";
import { expect, it, vi } from "vitest";
import type { ChatRequest } from "../../model/providers/types";
import type { AgentLoopInput } from "./types";
import { runAgentLoop } from "./agent-loop";
import { truncateOutput, DEFAULT_TRUNCATION } from "./tool-dispatcher";

const stream = vi.hoisted(() => vi.fn());
vi.mock("../../model/providers", () => ({
  getAdapterForConfig: () => ({
    id: "contract-provider",
    buildRequest: (request: ChatRequest) => ({ url: "https://fixture.invalid", method: "POST", headers: {}, body: JSON.stringify(request) }),
  }),
  streamChatWithSdk: stream, resolveTransport: () => "openai",
}));
vi.mock("../../base/storage/token-usage-store", () => ({
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordRequest: vi.fn(),
}));

it.each([false, true])("keeps the Work goal, pair and only one read_file body on request two (pruned: %s)", async pruned => {
  const goal = "Review the fixture and summarize the decision in one line.";
  const path = "D:/fixture/decision.md";
  const call = { id: "read-work-1", name: "read_file", arguments: JSON.stringify({ path }) };
  const body = pruned ? "a".repeat(16000) + "PRIVATE_MIDDLE" + "b".repeat(16000) : "decision";
  const raw = JSON.stringify({ success: true, path, content: "START_WORK_" + body + "_END_WORK", truncated: false });
  const resultRef = "tool-result://v1/" + "e".repeat(64);
  const put = vi.fn(async () => ({
    recordId: "e".repeat(64), resultRef, runId: "work", toolCallId: call.id, toolName: call.name,
    bytes: Buffer.byteLength(raw), codePoints: raw.length, truncatedForModel: pruned, createdAt: 100,
  }));
  stream.mockReset().mockResolvedValueOnce({
    text: "", toolCalls: [call], assistantMessage: { role: "assistant", content: "", toolCalls: [call] }, finishReason: "tool_calls", raw: {},
  }).mockResolvedValueOnce({
    text: "Reviewed", toolCalls: [], assistantMessage: { role: "assistant", content: "Reviewed" }, finishReason: "stop", raw: {},
  });
  const result = await runAgentLoop({
    systemPrompt: "Review workspace evidence.", messages: [{ role: "user", content: goal }], runId: "work",
    vendorConfig: { provider: "custom", model: "qwen3.5:4b", apiKey: "", baseUrl: "https://fixture.invalid" } as AgentLoopInput["vendorConfig"],
    config: { contextWindowTokens: 32768 },
    toolContext: { mode: "work", runId: "work", conversationId: "synthetic", userQuery: goal },
    toolOutputStore: { put, read: vi.fn(), find: vi.fn(), deleteConversation: vi.fn() },
    tools: [{ id: call.name, enabled: true, name: "Read fixture", description: "Read file", effectKind: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } } }, execute: async () => raw }],
  });
  expect(result.finalAnswer).toBe("Reviewed");
  expect(put).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ output: raw, truncatedForModel: pruned, toolCallId: call.id }));
  const { messages } = stream.mock.calls[1][0].request as ChatRequest;
  expect(messages).toContainEqual(expect.objectContaining({ role: "user", content: goal }));
  const index = messages.findIndex(m => m.role === "tool" && m.toolCallId === call.id);
  expect(messages[index - 1]).toMatchObject({ role: "assistant", toolCalls: [call] });
  const visible = JSON.parse(String(messages[index].content));
  expect(visible).toMatchObject({ outcome: "success", output: truncateOutput(raw, DEFAULT_TRUNCATION, call.id).preview,
    truncated: pruned, fullOutputRef: resultRef, contentTrust: "untrusted_tool_result" });
  expect(JSON.stringify(messages)).not.toContain("PRIVATE_MIDDLE");
  expect(JSON.stringify(messages).match(/START_WORK_/g)).toHaveLength(1);
  expect(JSON.stringify(messages).match(/_END_WORK/g)).toHaveLength(1);
});

it.each([
  { input: 22_000, output: 64, reads: 2, recoverable: true },
  { input: 22_000, output: 0, reads: 1, recoverable: true, estimateOnly: true },
  { input: 24_000, output: 64, reads: 1, recoverable: true },
  { input: 22_000, output: 64, reads: 1, recoverable: false },
])("shares Work headroom and preserves actual code-point paging (usage $input, reads $reads, recoverable $recoverable)", async ({ input, output, reads, recoverable, estimateOnly }) => {
  const root = await mkdtemp(join(tmpdir(), "work-read-budget-"));
  try {
    const store = new FileToolOutputStore(root);
    const put = vi.spyOn(store, "put");
    const goal = "Compare both fixtures without changing them.";
    const calls = Array.from({ length: reads }, (_, i) => ({ id: "read-" + i, name: "read_file", arguments: JSON.stringify({ path: "note-" + i }) }));
    const raw = JSON.stringify({ content: "流萤🪁𠮷".repeat(2500) + "PRIVATE_END", truncated: false });
    const codePoints = Array.from(raw);
    stream.mockReset().mockResolvedValueOnce({
      text: "", toolCalls: calls, assistantMessage: { role: "assistant", content: "", toolCalls: calls },
      usage: estimateOnly ? undefined : { input, output }, finishReason: "tool_calls", raw: {},
    }).mockResolvedValueOnce({
      text: "Reviewed", toolCalls: [], assistantMessage: { role: "assistant", content: "Reviewed" }, finishReason: "stop", raw: {},
    });
    const result = await runAgentLoop({
      systemPrompt: estimateOnly ? "a".repeat(input * 4) : "Review workspace evidence.", messages: [{ role: "user", content: goal }], runId: "work",
      vendorConfig: { provider: "custom", model: "qwen3.5:4b", apiKey: "", baseUrl: "https://fixture.invalid" } as AgentLoopInput["vendorConfig"],
      config: { contextWindowTokens: 32768 }, toolOutputStore: store, allowedBuiltinToolIds: new Set(recoverable ? ["read_tool_result"] : []),
      toolContext: { mode: "work", runId: "work", conversationId: "synthetic", userQuery: goal },
      tools: [{ id: "read_file", enabled: true, name: "Read fixture", description: "Read file", effectKind: "read",
        isConcurrencySafe: () => true, inputSchema: { type: "object", properties: { path: { type: "string" } } }, execute: async () => raw }],
    });
    expect(result.finalAnswer).toBe("Reviewed");
    const { messages } = stream.mock.calls[1][0].request as ChatRequest;
    expect(messages).toContainEqual(expect.objectContaining({ role: "user", content: goal }));
    const receipts = messages.filter(m => m.role === "tool");
    expect(receipts.map(m => m.toolCallId)).toEqual(calls.map(call => call.id));
    expect(put).toHaveBeenCalledTimes(reads);
    const remaining = 32768 - 8192 - 512 - input - output;
    if (recoverable && remaining > 0) expect(estimateMessageTokens(receipts)).toBeLessThanOrEqual(remaining);
    for (const receipt of receipts) {
      const visible = JSON.parse(String(receipt.content));
      expect(visible).toMatchObject({ outcome: "success", truncated: recoverable, contentTrust: "untrusted_tool_result" });
      expect(put).toHaveBeenCalledWith(expect.objectContaining({ output: raw, truncatedForModel: recoverable, toolCallId: receipt.toolCallId }));
      if (!recoverable) { expect(visible.output).toBe(raw); continue; }
      const offset = Array.from(visible.output).length;
      expect(visible.output).toBe(codePoints.slice(0, offset).join(""));
      if (remaining > 0) expect(offset).toBeGreaterThan(0);
      else {
        expect(offset).toBe(0);
        expect(visible.message).toContain("本轮停止");
      }
      expect(visible.message).toContain("read_tool_result");
      expect(visible.message).toContain("offset=" + offset + " ");
      expect(visible.message).toContain(String(codePoints.length));
      expect(receipt.content).not.toContain("PRIVATE_END");
      const page = await executeReadToolResult({ id: "next", name: "read_tool_result",
        arguments: JSON.stringify({ result_ref: visible.fullOutputRef, offset, length: 1 }) }, store,
        { conversationId: "synthetic", runId: "work", userQuery: goal, mode: "work" });
      expect(page.outcome).toBe("success");
      expect(JSON.parse(page.output!)).toEqual({ resultRef: visible.fullOutputRef, offset, totalCodePoints: codePoints.length, content: codePoints[offset] });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([
  { input: 22_000, length: undefined, query: undefined },
  { input: 22_000, length: 8192, query: undefined },
  { input: 24_000, length: 8192, query: undefined },
  { input: 23_000, length: undefined, query: "流萤" },
  { input: 24_000, length: undefined, query: "流萤" },
  { input: 24_000, length: 8193, query: undefined },
  { input: 10_000, length: 12, query: undefined },
])("bounds only the Work reread sent to the model (usage $input, length $length, query $query)", async ({ input, length, query }) => {
  const root = await mkdtemp(join(tmpdir(), "work-read-page-"));
  try {
    const store = new FileToolOutputStore(root);
    const goal = "Continue from the saved result.";
    const context = { conversationId: "synthetic", runId: "work", mode: "work" as const, userQuery: goal };
    const raw = ("流萤" + '🪁𠮷"\n'.repeat(120)).repeat(20);
    const ref = await store.put({ conversationId: context.conversationId, runId: context.runId, toolCallId: "source",
      // This suite exercises the pre-artifact / non-pageable legacy code-point path.
      toolName: "read_file", output: raw, outcome: "success", truncatedForModel: true, artifactPaging: false });
    expect(ref.artifactRef).toBeUndefined();
    const offset = 17;
    const call = { id: "reread", name: "read_tool_result", arguments: JSON.stringify({ tool_call_id: "source", offset, length, query }) };
    const original = await executeReadToolResult(call, store, context);
    const put = vi.spyOn(store, "put");
    const read = vi.spyOn(store, "read");
    const find = vi.spyOn(store, "find");
    const onEvent = vi.fn();
    stream.mockReset().mockResolvedValueOnce({
      text: "", toolCalls: [call], assistantMessage: { role: "assistant", content: "", toolCalls: [call] },
      usage: { input, output: 64 }, finishReason: "tool_calls", raw: {},
    }).mockResolvedValueOnce({
      text: "Done", toolCalls: [], assistantMessage: { role: "assistant", content: "Done" }, finishReason: "stop", raw: {},
    });
    const result = await runAgentLoop({
      systemPrompt: "Review workspace evidence.", messages: [{ role: "user", content: goal }], runId: context.runId,
      vendorConfig: { provider: "custom", model: "qwen3.5:4b", apiKey: "", baseUrl: "https://fixture.invalid" } as AgentLoopInput["vendorConfig"],
      config: { contextWindowTokens: 32768 }, toolOutputStore: store, toolContext: context, tools: [], onEvent,
      allowedBuiltinToolIds: new Set(["read_tool_result"]),
    });
    expect(result.finalAnswer).toBe("Done");
    expect(put).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(query ? 0 : 1);
    expect(find).toHaveBeenCalledTimes(query ? 1 : 0);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_end", toolCallId: call.id, preview: original.message }));
    const { messages } = stream.mock.calls[1][0].request as ChatRequest;
    const receipts = messages.filter(m => m.role === "tool");
    expect(receipts.map(m => m.toolCallId)).toEqual([call.id]);
    const visible = JSON.parse(String(receipts[0].content));
    if (length === 8193 || length === 12) {
      expect(visible).toEqual({ ...original, contentTrust: "untrusted_tool_result" });
      if (length === 8193) expect(visible).toMatchObject({ outcome: "failure", category: "invalid_arguments" });
      return;
    }
    const remaining = 32768 - 8192 - 512 - input - 64;
    if (remaining > 0) expect(estimateMessageTokens(receipts)).toBeLessThanOrEqual(remaining);
    expect(visible).toMatchObject({ outcome: "success", truncated: true, contentTrust: "untrusted_tool_result" });
    expect(visible).not.toHaveProperty("preview");
    const page = JSON.parse(visible.output);
    expect(page).toMatchObject({ resultRef: ref.resultRef, totalCodePoints: Array.from(raw).length });
    if (query) {
      const { matches } = JSON.parse(original.output!);
      const shown = page.matches.filter((match: { preview: string }) => match.preview).length;
      expect(shown).toBeLessThan(matches.length);
      expect(page.matches).toEqual(matches.map((match: { offset: number; preview: string }, i: number) =>
        i < shown ? match : { offset: match.offset, preview: "" }));
      if (remaining > 0) expect(shown).toBeGreaterThan(0);
      else {
        expect(shown).toBe(0);
        expect(visible.message).toContain("本轮停止");
      }
      return;
    }
    expect(page.offset).toBe(offset);
    const count = Array.from(page.content).length;
    expect(page.content).toBe(Array.from(raw).slice(offset, offset + count).join(""));
    expect(visible.message).toContain("offset=" + (offset + count) + " ");
    if (remaining > 0) expect(count).toBeGreaterThan(0);
    else {
      expect(page.content).toBe("");
      expect(visible.message).toContain("本轮停止");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
