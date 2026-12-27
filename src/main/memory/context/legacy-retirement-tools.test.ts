import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ searchMemory: vi.fn(), ready: vi.fn(), searchHistory: vi.fn(), addMemory: vi.fn() }));
vi.mock("../../knowledge/rag", () => ({ searchMemory: mocks.searchMemory, isUserMemoryVectorStoreReady: mocks.ready, searchHistoryEntries: mocks.searchHistory, addMemory: mocks.addMemory }));
vi.mock("../../agent/tools/built-in-tools", () => ({ currentUserTimezone: () => "UTC" }));
vi.mock("../../base/identity/locale-context", () => ({ getDateLocale: () => "en-US" }));
import { ToolRegistry, toolRegistry } from "../../tooling/registry/tool-registry";
import "../../agent/tools/legacy-memory-tools"; // 早期记忆工具在这里登记到全局注册表
import { indexConversationTurn, registerRecallHistoryTool } from "../../agent/tools/history-tools";
import {fixtureAttachments} from "../../features/sessions/retrieval-fixture-grants.test-support";
import { createRunLocalRetrieval } from "../../agent/runtime/run-local-retrieval";
import type { PendingChatAttachment } from "../../../shared/chat-types";

beforeEach(() => { vi.clearAllMocks(); toolRegistry.setPersonalMemoryMode?.("legacy"); mocks.searchMemory.mockResolvedValue(["knowledge"]); mocks.ready.mockReturnValue(true); mocks.searchHistory.mockResolvedValue([]); });
describe("Main SMH tool execution retirement", () => {
  it("rejects all legacy tools even through captured execution functions and enabled overrides", async () => {
    registerRecallHistoryTool();
    const ids = ["user_memory", "read_memory", "write_memory", "recall_history"];
    const captured = ids.map((id) => toolRegistry.getById(id)!);
    toolRegistry.setPersonalMemoryMode("smh");
    for (const tool of captured) {
      toolRegistry.setEnabled(tool.id, true);
      expect(await tool.execute({ query: "private", layer: "L0", content: "should not write" })).toBe("MEMORY_LEGACY_RETIRED");
    }
    expect(toolRegistry.getEnabledTools().some((tool) => ids.includes(tool.id))).toBe(false);
    expect(toolRegistry.getEnabledToolsForMode("work", Object.fromEntries(ids.map((id) => [id, { work: true }]))).some((tool) => ids.includes(tool.id))).toBe(false);
    expect(mocks.searchMemory).not.toHaveBeenCalled(); expect(mocks.searchHistory).not.toHaveBeenCalled(); expect(mocks.ready).not.toHaveBeenCalled();
  });
  it("leaves the current Chat attachment readable in SMH without querying the global legacy store", async () => {
    toolRegistry.setPersonalMemoryMode("smh");
    const imported = toolRegistry.getById("imported_docs")!;
    const args = { query: "book" }, chat = { mode: "chat" as const, userQuery: "find the book" };
    const root = await mkdtemp(path.join(os.tmpdir(), "p31-smh-document-"));
    try {
      const filePath = path.join(root, "book.md");
      await writeFile(filePath, "knowledge");
      const document = { kind: "document" as const, filePath, name: "book.md" };
      const materialize = vi.fn((attachment: PendingChatAttachment) => readFile(attachment.filePath, "utf8"));
      const localRetrieval = createRunLocalRetrieval({
        session: "smh-chat", mode: "chat", currentMode: () => "chat",
        available: id => id === "imported_docs", attachmentGrant:fixtureAttachments("smh-chat",()=>[document]), materialize,
      });
      await expect(imported.execute(args, chat)).rejects.toThrow("RETRIEVAL_SCOPE_UNAVAILABLE");
      expect(materialize).not.toHaveBeenCalled();
      expect(await imported.execute(args, { ...chat, localRetrieval })).toBe("knowledge");
      expect(materialize).toHaveBeenCalledExactlyOnceWith(document, "book");
      expect(mocks.searchMemory).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("guards replacements registered after retirement while leaving unrelated tools usable", async () => {
    const registry = new ToolRegistry({ personalMemoryMode: "smh" });
    let oldCalls = 0;
    const base = { name: "test", description: "test", enabled: true, inputSchema: { type: "object" as const, properties: {} }, execute: async () => { oldCalls++; return "executed"; } };
    const knowledge = { ...base, id: "knowledge_search" };
    registry.register({ ...base, id: "read_memory" }); registry.register(knowledge);
    expect(registry.getById("knowledge_search")).toBe(knowledge);
    expect(await registry.getById("read_memory")!.execute({})).toBe("MEMORY_LEGACY_RETIRED");
    expect(oldCalls).toBe(0);
    expect(await registry.getById("knowledge_search")!.execute({})).toBe("executed");
    expect(oldCalls).toBe(1);
  });
  it("retired history helper and recall registration refuse before readiness, embedding or search", async () => {
    registerRecallHistoryTool({ personalMemoryMode: "smh" });
    expect(await toolRegistry.getById("recall_history")!.execute({ query: "private" })).toBe("MEMORY_LEGACY_RETIRED");
    expect(await indexConversationTurn("session", "user", "assistant", { personalMemoryMode: "smh" })).toEqual({ status: "retired", indexed: 0, code: "MEMORY_LEGACY_RETIRED" });
    for (const fn of Object.values(mocks)) expect(fn).not.toHaveBeenCalled();
  });
});
