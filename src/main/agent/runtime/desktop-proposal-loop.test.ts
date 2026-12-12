import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { TaskSessionStore } from "../tasks/task-session-store";
import { runDesktopProposalChild } from "./desktop-proposal-child";

const stream = vi.hoisted(() => vi.fn());
vi.mock("../../model/providers", () => ({
  getAdapterForConfig: () => ({ id: "fixture", buildRequest: (request: unknown) =>
    ({ url: "https://fixture.invalid/chat", method: "POST", headers: {}, body: JSON.stringify(request) }) }),
  streamChatWithSdk: stream, resolveTransport: () => "openai",
}));
vi.mock("../../base/storage/token-usage-store", () => ({
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordRequest: vi.fn(),
}));

it.each(["ok", "unexpected-tool"])("runs isolated child through real Harness and only a synthetic model: %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-operator-harness-"));
  const store = new TaskSessionStore(root);
  const text = '["clear","left","multiply","right","equals"]';
  const toolCalls = scenario === "ok" ? [] : [{ id: "injected", name: "computer_use_direct", arguments: "{}" }];
  stream.mockClear();
  stream.mockResolvedValueOnce({ text, toolCalls, assistantMessage: { role:"assistant", content:text, toolCalls },
    finishReason: toolCalls.length ? "tool_calls" : "stop", raw: {} });
  try {
    const result = await runDesktopProposalChild({
      conversationId: "fixture", runId: "parent", store, signal: new AbortController().signal,
      operator: "multiply", onLifecycle: () => {},
      modelSettings: { defaultModelProfileId:"test", modelProfiles: [{
        id:"test", provider:"custom", apiKey:"synthetic", model:"test", baseUrl:"https://fixture.invalid",
      } as never] },
    });
    expect(stream).toHaveBeenCalledOnce();
    expect(result).toBe(scenario === "ok" ? text : null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
