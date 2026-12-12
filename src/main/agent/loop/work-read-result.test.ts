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
